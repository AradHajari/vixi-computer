// macOS gives Accessibility and Screen Recording to an app, so the driver runs inside one: "Vixi Computer Use.app", made on
// this Mac from the downloaded CuaDriver.app, Vixi's launcher (native/app) and Vixi's name and icon. It stays at one path,
// because macOS remembers its answers by path as well as by signature.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { bundledFile, computerHome, ensurePrivateDir } from "../paths.ts";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

const LAUNCHER = "vixi-computer-use";
const START_TIMEOUT_MS = 10_000;
/** The driver's own commands answer at once, or not at all if it hangs. */
const COMMAND = { env: quietEnv(), timeout: 5000 };

/** What any app has that a person opens. */
const PLAIN = ["HOME", "USER", "LOGNAME", "SHELL", "TMPDIR"];

const PLIST: Readonly<Record<string, string>> = {
  CFBundleDisplayName: "Vixi Computer Use",
  CFBundleName: "Vixi Computer Use",
  CFBundleIdentifier: "dev.tavix.vixi.computer-use",
  CFBundleExecutable: LAUNCHER,
  NSAppleEventsUsageDescription:
    "Vixi Computer Use sends an app a command only when a step you asked for needs it.",
  NSScreenCaptureUsageDescription:
    "Vixi Computer Use shows your agent the windows you ask it to work in.",
};

export const macAppPath = () => NodePath.join(computerHome(), "Vixi Computer Use.app");
export const driverSocket = () => NodePath.join(computerHome(), "driver.sock");
export const appSocket = () => NodePath.join(computerHome(), "app.sock");
export const driverBinary = (app = macAppPath()) =>
  NodePath.join(app, "Contents", "MacOS", "cua-driver");

function quietEnv() {
  return {
    ...process.env,
    CUA_DRIVER_RS_TELEMETRY_ENABLED: "0",
    CUA_DRIVER_RS_UPDATE_CHECK: "0",
  };
}

/**
 * Makes the app, unless the one there is already made of the same parts. A new one is a new app to macOS, which then asks
 * for its permissions again, unless both were signed with the same identity (VIXI_SIGN_IDENTITY, else ad-hoc). One that
 * was signed with an identity stays, also when this process doesn't know it: it may come from another Mac, with its stamp.
 */
export async function installMacApp(driverRoot: string): Promise<string> {
  const app = macAppPath();
  const launcher = bundledFile(LAUNCHER);
  const icon = bundledFile("AppIcon.icns");
  if (!launcher || !icon) throw new Error(`${LAUNCHER} is missing: run npm run build:all`);
  const identity = process.env.VIXI_SIGN_IDENTITY;
  const hash = NodeCrypto.createHash("sha256");
  for (const part of [JSON.stringify(PLIST), NodePath.basename(driverRoot)]) hash.update(part);
  for (const file of [launcher, icon]) hash.update(NodeFS.readFileSync(file));
  const parts = hash.digest("hex");
  const stampPath = `${app}.stamp`;
  if (NodeFS.existsSync(app) && NodeFS.existsSync(stampPath)) {
    const [madeOf, signedBy] = NodeFS.readFileSync(stampPath, "utf8").trim().split("\n");
    if (madeOf === parts && (!identity || signedBy === identity)) return app;
  }

  await stopMacApp();
  const staging = `${app}.new`;
  NodeFS.rmSync(staging, { recursive: true, force: true });
  NodeFS.cpSync(NodePath.join(driverRoot, "CuaDriver.app"), staging, {
    recursive: true,
    verbatimSymlinks: true,
  });
  const contents = NodePath.join(staging, "Contents");
  for (const signed of ["_CodeSignature", "CodeResources", "embedded.provisionprofile"]) {
    NodeFS.rmSync(NodePath.join(contents, signed), { recursive: true, force: true });
  }
  NodeFS.copyFileSync(launcher, NodePath.join(contents, "MacOS", LAUNCHER));
  NodeFS.chmodSync(NodePath.join(contents, "MacOS", LAUNCHER), 0o755);
  NodeFS.copyFileSync(icon, NodePath.join(contents, "Resources", "AppIcon.icns"));
  const plist = NodePath.join(contents, "Info.plist");
  for (const [key, value] of Object.entries(PLIST)) {
    await execFile("plutil", ["-replace", key, "-string", value, plist]);
  }
  // Never in the Dock, never frontmost.
  await execFile("plutil", ["-replace", "LSUIElement", "-bool", "true", plist]);
  await execFile("codesign", ["--force", "--deep", "--sign", identity || "-", staging]);
  NodeFS.rmSync(app, { recursive: true, force: true });
  NodeFS.renameSync(staging, app);
  NodeFS.writeFileSync(stampPath, `${parts}\n${identity || "-"}\n`);
  return app;
}

/** Calls back once when the app at the other end of a socket has ended, or isn't there. */
export function onEnd(socketPath: string, ended: () => void): () => void {
  const socket = NodeNet.createConnection(socketPath);
  socket.unref();
  socket.on("error", () => undefined);
  socket.once("close", ended);
  return () => void socket.off("close", ended).destroy();
}

function answers(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = NodeNet.createConnection(socketPath, () => (resolve(true), socket.destroy()));
    socket.on("error", () => resolve(false));
  });
}

async function driverRuns(): Promise<boolean> {
  if (!NodeFS.existsSync(driverBinary())) return false;
  return execFile(driverBinary(), ["status", "--socket", driverSocket()], COMMAND).then(
    () => true,
    () => false,
  );
}

/** Starts the app through LaunchServices, so that macOS credits it and not this process, and in the background. */
export async function startMacApp(app: string): Promise<void> {
  if (await driverRuns()) {
    if (await answers(appSocket())) return;
    // The app was killed and left its driver behind.
    await stopMacApp();
  }
  const sockets = ensurePrivateDir(computerHome());
  // The driver does not start over a socket file, and a crash or a power cut leaves one behind.
  NodeFS.rmSync(driverSocket(), { force: true });
  // Every app that it starts gets its environment.
  const env = Object.fromEntries(PLAIN.map((name) => [name, process.env[name]]));
  await execFile("open", ["-n", "-g", "-j", "-a", app, "--args", "--sockets", sockets], { env });
  for (const until = Date.now() + START_TIMEOUT_MS; Date.now() < until;) {
    if ((await driverRuns()) && (await answers(appSocket()))) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Vixi Computer Use.app did not start");
}

export async function stopMacApp(): Promise<void> {
  if (!NodeFS.existsSync(driverBinary())) return;
  await execFile(driverBinary(), ["stop", "--socket", driverSocket()], COMMAND).catch(
    () => undefined,
  );
}

/** Lets macOS ask the user for each permission, one after another, and ends when it has every answer. */
export async function askForPermissions(app: string): Promise<void> {
  await execFile("open", ["-n", "-W", "-a", app, "--args", "--setup"]).catch((error: Error) => {
    // With nothing left to ask the app is gone before `open` can wait for it.
    if (!error.message.includes("No such process")) throw error;
  });
}
