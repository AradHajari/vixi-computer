#!/usr/bin/env node
// Builds the two macOS programs as universal binaries into dist/: the overlay, and the launcher of Vixi Computer Use.app.
import { execFile } from "node:child_process";
import { copyFileSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const root = resolve(import.meta.dirname, "..");
const dist = join(root, "dist");
const PROGRAMS = { "vixi-overlay": "native/overlay", "vixi-computer-use": "native/app" };

async function buildMac([name, directory]) {
  const sources = readdirSync(join(root, directory))
    .filter((file) => file.endsWith(".swift"))
    .map((file) => join(root, directory, file));
  const slices = await Promise.all(
    ["arm64", "x86_64"].map(async (arch) => {
      const out = join(dist, `${name}.${arch}`);
      await run("swiftc", ["-O", "-target", `${arch}-apple-macos13.0`, ...sources, "-o", out]);
      return out;
    }),
  );
  await run("lipo", ["-create", ...slices, "-output", join(dist, name)]);
  for (const slice of slices) rmSync(slice);
}

async function buildWindows() {
  const cargoDir = join(root, "native/platform");
  await run("cargo", ["build", "--release", "-p", "vixi-helper", "-p", "vixi-overlay"], {
    cwd: cargoDir,
  });
  for (const bin of ["vixi-helper.exe", "vixi-overlay.exe"]) {
    copyFileSync(join(cargoDir, "target/release", bin), join(dist, bin));
  }
}

async function copyBridges() {
  for (const [src, name] of [
    ["native/bridges/calc/vixi_calc_bridge.py", "vixi_calc_bridge.py"],
    ["native/linux/vixi_linux_helper.py", "vixi_linux_helper.py"],
    ["native/linux/vixi_linux_overlay.py", "vixi_linux_overlay.py"],
  ]) {
    copyFileSync(join(root, src), join(dist, name));
  }
  mkdirSync(join(dist, "bridges", "krita", "vixi_bridge"), { recursive: true });
  copyFileSync(
    join(root, "native/bridges/krita/kritapykrita_vixi_bridge.desktop"),
    join(dist, "bridges/krita/kritapykrita_vixi_bridge.desktop"),
  );
  copyFileSync(
    join(root, "native/bridges/krita/vixi_bridge/__init__.py"),
    join(dist, "bridges/krita/vixi_bridge/__init__.py"),
  );
}

if (process.platform === "darwin") {
  mkdirSync(dist, { recursive: true });
  await Promise.all(Object.entries(PROGRAMS).map(buildMac));
  await copyBridges();
} else if (process.platform === "win32") {
  mkdirSync(dist, { recursive: true });
  await buildWindows();
  await copyBridges();
} else {
  mkdirSync(dist, { recursive: true });
  await copyBridges();
  console.log("Copied cross-platform bridge helpers.");
}
