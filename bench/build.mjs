// Puts what the VM needs into <dir>/bench: the scripts, the stand-in for the person at the Mac, and the tasks' files.
//
//   node bench/build.mjs <dir shared with the VM>
//
// Needs swiftc and Google Chrome (CHROME: the path of another Chromium).
import { execFile, execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { ORDERS_CSV } from "./tasks.mjs";

const run = promisify(execFile);
if (!process.argv[2]) {
  console.error("usage: node bench/build.mjs <dir>");
  process.exit(2);
}
const here = fileURLToPath(new URL(".", import.meta.url));
const out = join(resolve(process.argv[2]), "bench");
const chrome = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const work = mkdtempSync(join(tmpdir(), "vixi-bench-"));
mkdirSync(out, { recursive: true });

const render = (page, ...args) =>
  run(
    chrome,
    [
      "--headless=new",
      `--user-data-dir=${join(work, page)}`,
      "--no-first-run",
      "--force-device-scale-factor=1",
      "--hide-scrollbars",
      "--no-pdf-header-footer",
      ...args,
      pathToFileURL(join(here, "tasks", `${page}.html`)).href,
    ],
    { timeout: 30_000 },
  );
const picture = async (page, size, file) => {
  const png = join(work, `${page}.png`);
  await render(page, `--window-size=${size}`, `--screenshot=${png}`);
  if (file.endsWith(".png")) copyFileSync(png, join(out, file));
  else execFileSync("sips", ["-s", "format", "jpeg", png, "--out", join(out, file)]);
};

for (const script of ["install.sh", "prepare.sh"])
  copyFileSync(join(here, "vm", script), join(out, script));
writeFileSync(join(out, "orders.csv"), ORDERS_CSV);
await Promise.all([
  run("swiftc", ["-O", join(here, "vm/user.swift"), "-o", join(out, "user")]),
  render("results", `--print-to-pdf=${join(out, "Results.pdf")}`),
  picture("clubs", "1200,900", "Clubs.jpg"),
  picture("poster", "900,600", "poster.jpg"),
  picture("trace", "1200,800", "trace.png"),
]);
rmSync(work, { recursive: true, force: true });
console.log(out);
