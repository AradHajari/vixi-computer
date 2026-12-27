#!/usr/bin/env node
// The live overlay check draws on the screen for a few seconds. Pass a folder to keep the pictures.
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

function mac() {
  // Only a file of this name may have statements of its own.
  const main = join(work, "main.swift");
  copyFileSync(join(root, "test/live/overlay.swift"), main);
  build([...sources("native/app", "main.swift"), main], join(work, "check"));
  build(sources("native/overlay"), join(work, "overlay"));
  execFileSync(join(work, "check"), [join(work, "overlay"), ...process.argv.slice(2)], {
    stdio: "inherit",
  });
}

try {
  if (process.platform === "win32") windows();
  else mac();
} catch {
  process.exitCode = 1;
} finally {
  rmSync(work, { recursive: true, force: true });
}
