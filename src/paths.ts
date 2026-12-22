import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

export function computerHome(): string {
  return process.env.VIXI_COMPUTER_HOME ?? NodePath.join(NodeOS.homedir(), ".vixi-computer");
}

function assertOwnedPrivateDir(dir: string): void {
  const stat = NodeFS.lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`refusing to use non-directory state path: ${dir}`);
  }
  if (process.platform !== "win32" && typeof process.getuid === "function") {
    if (stat.uid !== process.getuid()) {
      throw new Error(`state directory is not owned by current user: ${dir}`);
    }
    if ((stat.mode & 0o077) !== 0) NodeFS.chmodSync(dir, 0o700);
  }
}

/**
 * Create the state directory (mode 0700) and verify it is a real directory owned by the current
 * user, never a symlink planted by another user.
 */
export function ensurePrivateDir(dir: string): string {
  if (!NodeFS.existsSync(dir)) {
    NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  assertOwnedPrivateDir(dir);
  return dir;
}

/** A file built into this package: next to the bundle, or in dist/ and assets/ when running from source. */
export function bundledFile(name: string): string | undefined {
  return [`./${name}`, `../dist/${name}`, `../assets/${name}`]
    .map((path) => NodeURL.fileURLToPath(new URL(path, import.meta.url)))
    .find((path) => NodeFS.existsSync(path));
}
