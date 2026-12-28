#!/usr/bin/env node
import { build } from "esbuild";
import { chmodSync, copyFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const dist = join(root, "dist");

await build({
  entryPoints: { cli: join(root, "src/cli.ts"), index: join(root, "src/index.ts") },
  outdir: dist,
  outExtension: { ".js": ".mjs" },
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  logLevel: "info",
});
chmodSync(join(dist, "cli.mjs"), 0o755);
copyFileSync(join(root, "assets/AppIcon.icns"), join(dist, "AppIcon.icns"));
copyFileSync(join(root, "src/preview/card.html"), join(dist, "card.html"));
copyFileSync(join(root, "native/linux/check-window.py"), join(dist, "check-window.py"));
