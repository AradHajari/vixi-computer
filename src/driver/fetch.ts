// Downloads the pinned cua-driver release, checks it, and unpacks it under ~/.vixi-computer/driver/<version>/.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { computerHome, ensurePrivateDir } from "../paths.ts";
import { CUA_DRIVER_ASSETS, CUA_DRIVER_URL, CUA_DRIVER_VERSION } from "./pin.ts";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

/** The unpacked release, or undefined before the first download. */
export function driverRoot(): string | undefined {
  const dir = NodePath.join(computerHome(), "driver", CUA_DRIVER_VERSION);
  if (!NodeFS.existsSync(dir)) return undefined;
  const root = NodeFS.readdirSync(dir).find((name) => name.startsWith("cua-driver-rs-"));
  return root === undefined ? undefined : NodePath.join(dir, root);
}

export async function fetchDriver(): Promise<string> {
  const present = driverRoot();
  if (present) return present;
  const platform = `${process.platform}-${process.arch}`;
  const asset = CUA_DRIVER_ASSETS[platform];
  if (!asset) throw new Error(`cua-driver has no build for ${platform}`);
  const response = await fetch(`${CUA_DRIVER_URL}/${asset.file}`);
  if (!response.ok) throw new Error(`${asset.file}: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const sum = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
  if (sum !== asset.sha256) throw new Error(`${asset.file}: sha256 ${sum} does not match the pin`);

  const parent = ensurePrivateDir(NodePath.join(ensurePrivateDir(computerHome()), "driver"));
  const staging = NodeFS.mkdtempSync(NodePath.join(parent, ".unpacking-"));
  try {
    const archive = NodePath.join(staging, asset.file);
    NodeFS.writeFileSync(archive, bytes);
    await execFile("tar", ["-xf", archive, "-C", staging], { windowsHide: true });
    NodeFS.rmSync(archive);
    NodeFS.renameSync(staging, NodePath.join(parent, CUA_DRIVER_VERSION));
  } finally {
    NodeFS.rmSync(staging, { recursive: true, force: true });
  }
  return driverRoot()!;
}
