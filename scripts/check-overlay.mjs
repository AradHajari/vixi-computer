#!/usr/bin/env node
// Builds and runs test/live, which draws on the screen: for about two minutes on a Mac, for a few seconds on Windows. With a
// folder as its argument, it leaves the pictures it took there. On a Mac a number after that says how often to run.
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const root = resolve(import.meta.dirname, "..");
const work = mkdtempSync(join(tmpdir(), "vixi-overlay-check-"));
const sources = (directory, but) =>
  readdirSync(join(root, directory))
    .filter((file) => file.endsWith(".swift") && file !== but)
    .map((file) => join(root, directory, file));
const build = (files, out) =>
  // CGImage's snapshot of windows is not in the SDK for later versions, though macOS still has it.
  promisify(execFile)("swiftc", [
    "-O",
    "-target",
    `${process.arch === "x64" ? "x86_64" : "arm64"}-apple-macos13.0`,
    ...files,
    "-o",
    out,
  ]);
function windows() {
  const check = join(work, "check.exe");
  const options = { stdio: "inherit", windowsHide: true };
  execFileSync(process.execPath, [join(root, "scripts/build-native.mjs")], options);
  execFileSync(
    join(process.env.WINDIR, "Microsoft.NET/Framework64/v4.0.30319/csc.exe"),
    [
      "/nologo",
      "/r:System.Drawing.dll",
      "/r:System.Windows.Forms.dll",
      "/r:System.Web.Extensions.dll",
      `/out:${check}`,
      join(root, "test/live/overlay.cs"),
    ],
    options,
  );
  execFileSync(check, [join(root, "dist"), ...process.argv.slice(2)], options);
}

async function mac() {
  const [folder, times = "1"] = process.argv.slice(2);
  // Only a file of this name may have statements of its own.
  const main = join(work, "main.swift");
  copyFileSync(join(root, "test/live/overlay.swift"), main);
  const parts = [...sources("native/app", "main.swift"), ...sources("test/live", "overlay.swift")];
  await Promise.all([
    build([...parts, main], join(work, "check")),
    build(sources("native/overlay"), join(work, "overlay")),
  ]);
  if (folder) mkdirSync(folder, { recursive: true });
  for (let run = 1; run <= Number(times) && !process.exitCode; run++) {
    if (times !== "1") console.log(`run ${run}`);
    const args = [join(work, "overlay"), ...(folder ? [resolve(folder)] : [])];
    process.exitCode = spawnSync(join(work, "check"), args, { stdio: "inherit" }).status ?? 1;
  }
}

try {
  if (process.platform === "win32") windows();
  else await mac();
} catch (error) {
  if (error.stderr) console.error(error.stderr);
  process.exitCode = 1;
} finally {
  rmSync(work, { recursive: true, force: true });
}
