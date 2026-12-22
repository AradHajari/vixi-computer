#!/usr/bin/env node
import * as esbuild from "esbuild";
import { chmodSync, copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "dist");

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

await esbuild.build({
  entryPoints: {
    cli: join(root, "src/cli.ts"),
    index: join(root, "src/index.ts"),
  },
  outdir: dist,
  outExtension: { ".js": ".mjs" },
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  sourcemap: false,
  minify: false,
  logLevel: "info",
});

chmodSync(join(dist, "cli.mjs"), 0o755);

const iconSrc = join(root, "assets/AppIcon.icns");
if (existsSync(iconSrc)) {
  copyFileSync(iconSrc, join(dist, "AppIcon.icns"));
}

const overlayBin = join(root, "assets/vixi-overlay");
if (existsSync(overlayBin)) {
  copyFileSync(overlayBin, join(dist, "vixi-overlay"));
  chmodSync(join(dist, "vixi-overlay"), 0o755);
}
