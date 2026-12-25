#!/usr/bin/env node
// Builds the two macOS programs as universal binaries into dist/: the overlay, and the launcher of Vixi Computer Use.app.
import { execFile } from "node:child_process";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const root = resolve(import.meta.dirname, "..");
const dist = join(root, "dist");
const PROGRAMS = { "vixi-overlay": "native/overlay", "vixi-computer-use": "native/app" };

async function build([name, directory]) {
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

if (process.platform === "darwin") {
  mkdirSync(dist, { recursive: true });
  await Promise.all(Object.entries(PROGRAMS).map(build));
} else {
  console.log("The overlay and the app are for macOS: nothing to build here.");
}
