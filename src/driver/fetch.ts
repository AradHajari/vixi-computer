import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import { computerHome, ensurePrivateDir } from "../paths.ts";
import { CUA_DRIVER_ASSETS, CUA_DRIVER_URL_BASE, CUA_DRIVER_VERSION, platformKey } from "./pin.ts";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

export const BRANDED_MAC_APP_NAME = "Vixi Computer Use.app";
export const BRANDED_MAC_PLIST_PATCHES: ReadonlyArray<readonly [string, string]> = [
  ["CFBundleDisplayName", "Vixi Computer Use"],
  ["CFBundleName", "Vixi Computer Use"],
  ["CFBundleIdentifier", "dev.tavix.vixi.computer-use"],
  [
    "NSAppleEventsUsageDescription",
    "Vixi Computer Use uses Automation only when a requested action needs to communicate with another app.",
  ],
  [
    "NSScreenCaptureUsageDescription",
    "Vixi Computer Use captures the screen so agents can see and interact with the interface you ask them to control.",
  ],
];

const escapeXml = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function insertBeforeRootDictClose(plistXml: string, snippet: string): string {
  const idx = plistXml.lastIndexOf("</dict>");
  if (idx < 0) return plistXml;
  return `${plistXml.slice(0, idx)}${snippet}${plistXml.slice(idx)}`;
}

export function patchMacInfoPlist(plistXml: string): string {
  let patched = plistXml;
  for (const [key, value] of BRANDED_MAC_PLIST_PATCHES) {
    const escapedValue = escapeXml(value);
    const pattern = new RegExp(`(<key>${escapeRegExp(key)}</key>\\s*<string>)[^<]*(</string>)`);
    if (pattern.test(patched)) {
      patched = patched.replace(pattern, `$1${escapedValue}$2`);
    } else {
      patched = insertBeforeRootDictClose(
        patched,
        `\t<key>${key}</key>\n\t<string>${escapedValue}</string>\n`,
      );
    }
  }
  // Ensure LSUIElement is strictly true (replace existing false/true or insert in root dict)
  // so LaunchServices never activates or steals focus when starting the daemon.
  const lsuiPattern = /(<key>LSUIElement<\/key>\s*)<(?:true|false)\s*\/>/;
  if (lsuiPattern.test(patched)) {
    patched = patched.replace(lsuiPattern, "$1<true/>");
  } else {
    patched = insertBeforeRootDictClose(patched, `\t<key>LSUIElement</key>\n\t<true/>\n`);
  }
  return patched;
}

export function bundledMacIconPath(): string | undefined {
  const candidates = [
    new URL("./AppIcon.icns", import.meta.url),
    new URL("../assets/AppIcon.icns", import.meta.url),
    new URL("../../assets/AppIcon.icns", import.meta.url),
  ];
  for (const candidate of candidates) {
    const filePath = NodeURL.fileURLToPath(candidate);
    if (NodeFS.existsSync(filePath)) return filePath;
  }
  return undefined;
}

export function driverInstallDir(version = CUA_DRIVER_VERSION): string {
  return NodePath.join(computerHome(), "driver", version);
}

/** Verify archive entries contain no absolute paths or `..` traversal before unpacking. */
export function assertSafeArchiveEntries(entries: ReadonlyArray<string>): void {
  for (const raw of entries) {
    const entry = raw.trim();
    if (!entry) continue;
    if (entry.startsWith("/") || entry.startsWith("\\") || /^[A-Za-z]:/.test(entry)) {
      throw new Error(`refusing archive with absolute path entry: ${entry}`);
    }
    const parts = entry.split(/[/\\]/);
    if (parts.includes("..")) {
      throw new Error(`refusing archive with path traversal entry: ${entry}`);
    }
  }
}

/**
 * Re-wrap the unpacked macOS CuaDriver.app as `Vixi Computer Use.app` with Vixi's Info.plist,
 * bundle identifier, AppIcon.icns, and an ad-hoc signature so macOS Privacy & Security shows
 * "Vixi Computer Use". Keep `vixi-overlay` outside this bundle so overlay updates never change
 * the ad-hoc CDHash or invalidate macOS Accessibility / Screen Recording TCC.
 */
export function ensureBrandedMacApp(
  rootDir: string,
  options: {
    readonly targetDir?: string;
    readonly iconPath?: string;
    readonly platform?: NodeJS.Platform;
    readonly sign?: (appBundle: string) => void;
  } = {},
): string | undefined {
  const sourceApp = NodePath.join(rootDir, "CuaDriver.app");
  const sourcePlistPath = NodePath.join(sourceApp, "Contents", "Info.plist");
  if (!NodeFS.existsSync(sourcePlistPath)) return undefined;

  const targetDir = options.targetDir ?? NodePath.dirname(rootDir);
  const brandedApp = NodePath.join(targetDir, BRANDED_MAC_APP_NAME);
  const stampPath = NodePath.join(targetDir, ".vixi-brand-stamp");
  const iconPath = options.iconPath ?? bundledMacIconPath();
  const patchedPlist = patchMacInfoPlist(NodeFS.readFileSync(sourcePlistPath, "utf8"));
  const iconBytes = iconPath && NodeFS.existsSync(iconPath) ? NodeFS.readFileSync(iconPath) : null;

  const hash = NodeCrypto.createHash("sha256").update(patchedPlist);
  if (iconBytes) hash.update(iconBytes);
  const sourceExe = NodePath.join(sourceApp, "Contents", "MacOS", "cua-driver");
  try {
    const stat = NodeFS.statSync(sourceExe);
    hash.update(`${stat.size}:${Math.trunc(stat.mtimeMs)}`);
  } catch {
    // Missing executable is handled below by resolveDriverCommand.
  }
  const stamp = hash.digest("hex");

  const brandedExe = NodePath.join(brandedApp, "Contents", "MacOS", "cua-driver");
  if (isExecutable(brandedExe)) {
    try {
      if (NodeFS.readFileSync(stampPath, "utf8").trim() === stamp) return brandedApp;
    } catch {
      // Missing or unreadable stamp: rebuild the branded bundle.
    }
  }

  const staging = NodePath.join(
    targetDir,
    `${BRANDED_MAC_APP_NAME}.partial-${process.pid}-${NodeCrypto.randomBytes(4).toString("hex")}`,
  );
  try {
    NodeFS.mkdirSync(targetDir, { recursive: true });
    NodeFS.cpSync(sourceApp, staging, { recursive: true, verbatimSymlinks: true });

    // Remove upstream provisioning profile and signature before ad-hoc signing under Vixi's bundle id.
    for (const stale of [
      NodePath.join(staging, "Contents", "embedded.provisionprofile"),
      NodePath.join(staging, "Contents", "CodeResources"),
      NodePath.join(staging, "Contents", "_CodeSignature"),
    ]) {
      NodeFS.rmSync(stale, { recursive: true, force: true });
    }

    NodeFS.writeFileSync(NodePath.join(staging, "Contents", "Info.plist"), patchedPlist, "utf8");
    if (iconBytes) {
      const resourcesDir = NodePath.join(staging, "Contents", "Resources");
      NodeFS.mkdirSync(resourcesDir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(resourcesDir, "AppIcon.icns"), iconBytes);
    }

    if ((options.platform ?? process.platform) === "darwin") {
      try {
        NodeChildProcess.execFileSync("xattr", ["-dr", "com.apple.quarantine", staging], {
          stdio: "ignore",
        });
      } catch {
        // Ignore when no quarantine attribute is present.
      }
      if (options.sign) {
        options.sign(staging);
      } else {
        NodeChildProcess.execFileSync("codesign", ["--force", "--deep", "--sign", "-", staging], {
          stdio: "ignore",
        });
      }
    }

    NodeFS.rmSync(brandedApp, { recursive: true, force: true });
    NodeFS.renameSync(staging, brandedApp);
    NodeFS.writeFileSync(stampPath, `${stamp}\n`, "utf8");
    return brandedApp;
  } catch (error) {
    NodeFS.rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

/** Download the pinned archive, verify its sha256, unpack it into ~/.vixi-computer/driver/<version>/. */
export async function fetchDriver(key = platformKey()): Promise<string> {
  const asset = CUA_DRIVER_ASSETS[key];
  if (!asset) throw new Error(`Vixi Computer Use driver has no build for ${key}`);
  ensurePrivateDir(computerHome());
  const target = driverInstallDir();
  if (NodeFS.existsSync(target)) {
    if (process.platform === "darwin") {
      const root = unpackedRoot(target);
      if (root) ensureBrandedMacApp(root);
    }
    return target;
  }
  const response = await fetch(`${CUA_DRIVER_URL_BASE}/${asset.file}`);
  if (!response.ok) throw new Error(`download failed: HTTP ${response.status} for ${asset.file}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const sum = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
  if (sum !== asset.sha256) throw new Error(`${asset.file}: sha256 ${sum} does not match the pin`);

  const staging = `${target}.partial-${process.pid}-${NodeCrypto.randomBytes(4).toString("hex")}`;
  NodeFS.rmSync(staging, { recursive: true, force: true });
  NodeFS.mkdirSync(staging, { recursive: true, mode: 0o700 });
  const archive = NodePath.join(staging, asset.file);
  try {
    NodeFS.writeFileSync(archive, bytes, { mode: 0o600 });
    const listFlag = asset.file.endsWith(".zip") ? "-tf" : "-tzf";
    const { stdout } = await execFile("tar", [listFlag, archive]);
    assertSafeArchiveEntries(stdout.split("\n"));
    const extractFlag = asset.file.endsWith(".zip") ? "-xf" : "-xzf";
    await execFile("tar", [extractFlag, archive, "-C", staging]);
    NodeFS.rmSync(archive);
    if (process.platform === "darwin") {
      await execFile("xattr", ["-dr", "com.apple.quarantine", staging]).catch(() => undefined);
    }
    NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true, mode: 0o700 });
    NodeFS.renameSync(staging, target);
    if (process.platform === "darwin") {
      const root = unpackedRoot(target);
      if (root) ensureBrandedMacApp(root);
    }
    return target;
  } catch (error) {
    NodeFS.rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

export interface DriverCommand {
  readonly command: string;
  /** macOS: the app bundle to start the driver daemon from, so TCC credits Vixi Computer Use. */
  readonly appBundle?: string;
  readonly env: Record<string, string>;
}

function unpackedRoot(dir: string): string | undefined {
  if (!NodeFS.existsSync(dir)) return undefined;
  const sub = NodeFS.readdirSync(dir).find((name) => name.startsWith("cua-driver-rs-"));
  return sub ? NodePath.join(dir, sub) : undefined;
}

function isExecutable(filePath: string): boolean {
  try {
    NodeFS.accessSync(filePath, NodeFS.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Where the driver is: VIXI_CUA_DRIVER, then the fetched pin (branded on macOS), then a system install. */
export function resolveDriverCommand(): DriverCommand | undefined {
  const env: Record<string, string> = {
    CUA_DRIVER_RS_TELEMETRY_ENABLED: "0",
    CUA_DRIVER_RS_UPDATE_CHECK: "0",
  };
  const override = process.env.VIXI_CUA_DRIVER;
  if (override) return { command: override, env };
  const installDir = driverInstallDir();
  const root = unpackedRoot(installDir);
  if (process.platform === "darwin") {
    let branded: string | undefined;
    if (root) {
      try {
        branded = ensureBrandedMacApp(root);
      } catch {
        // Fall back to existing bundles if re-wrapping fails.
      }
    }
    const bundles = [
      ...(branded ? [branded] : []),
      NodePath.join(installDir, BRANDED_MAC_APP_NAME),
      `/Applications/${BRANDED_MAC_APP_NAME}`,
      ...(root ? [NodePath.join(root, "CuaDriver.app")] : []),
      "/Applications/CuaDriver.app",
    ];
    for (const appBundle of bundles) {
      const command = NodePath.join(appBundle, "Contents", "MacOS", "cua-driver");
      if (isExecutable(command)) return { command, appBundle, env };
    }
    return undefined;
  }
  const exe = process.platform === "win32" ? "cua-driver.exe" : "cua-driver";
  if (root && NodeFS.existsSync(NodePath.join(root, exe))) {
    return { command: NodePath.join(root, exe), env };
  }
  return undefined;
}

/**
 * macOS: start the driver daemon through LaunchServices in the background (`open -g -j -a`).
 * Passing `--no-permissions-gate` suppresses the upstream wizard window, and `--no-overlay`
 * disables cua-driver's Space-jumping cursor in favor of Vixi's z-ordered Space-bound overlay.
 */
export async function ensureMacDaemon(
  cmd: DriverCommand,
  options: {
    readonly platform?: NodeJS.Platform;
    readonly exec?: (
      file: string,
      args: ReadonlyArray<string>,
      execOptions?: NodeChildProcess.ExecFileOptions,
    ) => Promise<unknown>;
  } = {},
): Promise<void> {
  if ((options.platform ?? process.platform) !== "darwin" || !cmd.appBundle) return;
  const run = options.exec ?? execFile;
  // If already running, skip `open -a` entirely so LaunchServices is never even invoked.
  const alreadyRunning = await run(cmd.command, ["status"], {
    env: { ...process.env, ...cmd.env },
  })
    .then(() => true)
    .catch(() => false);
  if (alreadyRunning) return;

  await run("open", [
    "-g",
    "-j",
    "-a",
    cmd.appBundle,
    "--args",
    "serve",
    "--no-permissions-gate",
    "--no-overlay",
  ]).catch(() => undefined);
  for (let attempt = 0; attempt < 15; attempt++) {
    const ready = await run(cmd.command, ["status"], { env: { ...process.env, ...cmd.env } })
      .then(() => true)
      .catch(() => false);
    if (ready) return;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}
