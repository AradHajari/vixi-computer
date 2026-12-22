#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = join(root, "native/VixiOverlay.swift");
const assetsOut = join(root, "assets/vixi-overlay");
const distDir = join(root, "dist");
const distOut = join(distDir, "vixi-overlay");

if (process.platform !== "darwin") {
  process.stdout.write("vixi-overlay: skipping native Swift build on non-darwin platform\n");
  process.exit(0);
}

try {
  execFileSync("swiftc", ["--version"], { stdio: "ignore" });
} catch {
  process.stdout.write("vixi-overlay: swiftc not found, skipping native overlay build\n");
  process.exit(0);
}

mkdirSync(dirname(assetsOut), { recursive: true });
const commonFlags = [
  "-O",
  "-framework",
  "AppKit",
  "-framework",
  "QuartzCore",
  "-framework",
  "CoreGraphics",
];
const armOut = `${assetsOut}.arm64`;
const x64Out = `${assetsOut}.x86_64`;

// Build a universal (arm64 + x86_64) macOS binary when both targets compile; fall back to host arch.
let builtUniversal = false;
try {
  execFileSync(
    "swiftc",
    [...commonFlags, "-target", "arm64-apple-macos13.0", source, "-o", armOut],
    {
      stdio: "ignore",
    },
  );
  execFileSync(
    "swiftc",
    [...commonFlags, "-target", "x86_64-apple-macos13.0", source, "-o", x64Out],
    {
      stdio: "ignore",
    },
  );
  execFileSync("lipo", ["-create", armOut, x64Out, "-output", assetsOut], { stdio: "ignore" });
  builtUniversal = true;
} catch {
  // Fall back to native host architecture.
} finally {
  for (const tmp of [armOut, x64Out]) {
    if (existsSync(tmp)) execFileSync("rm", ["-f", tmp], { stdio: "ignore" });
  }
}

if (!builtUniversal) {
  execFileSync("swiftc", [...commonFlags, source, "-o", assetsOut], { stdio: "inherit" });
}
chmodSync(assetsOut, 0o755);

if (existsSync(distDir)) {
  copyFileSync(assetsOut, distOut);
  chmodSync(distOut, 0o755);
}
