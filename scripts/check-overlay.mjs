#!/usr/bin/env node
// Builds and runs test/live/overlay.swift, which draws on this Mac's screen for about twenty seconds. With a folder as its
// argument, it leaves the pictures it took there.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const work = mkdtempSync(join(tmpdir(), "vixi-overlay-check-"));
const sources = (directory, but) =>
  readdirSync(join(root, directory))
    .filter((file) => file.endsWith(".swift") && file !== but)
    .map((file) => join(root, directory, file));
const build = (files, out) =>
  // CGImage's snapshot of windows is not in the SDK for later versions, though macOS still has it.
  execFileSync(
    "swiftc",
    [
      "-target",
      `${process.arch === "x64" ? "x86_64" : "arm64"}-apple-macos13.0`,
      ...files,
      "-o",
      out,
    ],
    { stdio: ["ignore", "ignore", "inherit"] },
  );
try {
  // Only a file of this name may have statements of its own.
  const main = join(work, "main.swift");
  copyFileSync(join(root, "test/live/overlay.swift"), main);
  build([...sources("native/app", "main.swift"), main], join(work, "check"));
  build(sources("native/overlay"), join(work, "overlay"));
  execFileSync(join(work, "check"), [join(work, "overlay"), ...process.argv.slice(2)], {
    stdio: "inherit",
  });
} catch {
  process.exitCode = 1;
} finally {
  rmSync(work, { recursive: true, force: true });
}
