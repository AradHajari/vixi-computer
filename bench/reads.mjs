// What it costs to read a window: every server reads the same five windows as text, the way its own documentation says to.
//
//   node bench/reads.mjs --image vixi-base --share <dir>     in a fresh copy of the VM, as in bench/run.mjs
//
// Counted with one public tokenizer (o200k_base) for all. Pictures are left out: they cost the same for everyone.
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { getEncoding } from "js-tiktoken";

import { connect } from "./lib/mcp.mjs";
import { SHARE, boot, destroy, exec, inside } from "./lib/vm.mjs";
import { SYSTEMS } from "./systems.mjs";

const { values: opt } = parseArgs({
  options: { image: { type: "string" }, share: { type: "string" } },
});
if (!opt.image || !opt.share) {
  console.error("usage: node bench/reads.mjs --image <tart image> --share <folder shared with it>");
  process.exit(2);
}
const WINDOWS = [
  { app: "LibreOffice", title: "orders", what: "A spreadsheet of 11 rows (LibreOffice Calc)" },
  { app: "Preview", title: "Results", what: "A PDF with one page (Preview)" },
  { app: "TextEdit", title: "notes", what: "A short text (TextEdit)" },
  { app: "Finder", title: "Desktop", what: "A folder of 5 files (Finder)" },
  { app: "Krita", title: "trace", what: "A picture in a painting app (Krita)" },
];
const READ = {
  vixi: (server, { window_id }) => server.call("computer_observe", { window_id }),
  cua: async (server, { pid }) => {
    await server.call("apps", { select: pid });
    return server.call("computer");
  },
  "cua-full": (server, { pid, window_id }) =>
    server.call("get_window_state", { pid, window_id, include_screenshot: false }),
  peekaboo: (server, { pid, window_id }) =>
    server.call("inspect_ui", { app_target: `PID:${pid}`, window_id }),
};
const encoding = getEncoding("o200k_base");
const textOf = ({ content = [] }) =>
  content.flatMap(({ type, text }) => (type === "text" ? [text] : [])).join("\n");

const vm = "vixi-reads";
await boot(opt.image, vm, resolve(opt.share));
try {
  const ready = await exec(vm, `'${SHARE}/bench/prepare.sh' reads`, 600);
  if (!ready.endsWith("ready")) throw new Error(`prepare: ${ready}`);
  const servers = {};
  for (const [id, { command }] of Object.entries(SYSTEMS)) {
    servers[id] = await connect(...inside(vm, command));
  }
  const { windows } = (await servers["cua-full"].call("list_windows")).structuredContent;
  const rows = [];
  for (const { app, title, what } of WINDOWS) {
    const window = windows.find(
      (w) => w.app_name.toLowerCase().includes(app.toLowerCase()) && w.title.includes(title),
    );
    if (!window) {
      const found = windows.map((w) => `${w.app_name}: ${w.title}`).join(", ");
      throw new Error(`no window "${title}" of ${app} in: ${found}`);
    }
    for (const id of Object.keys(SYSTEMS)) {
      const text = textOf(await READ[id](servers[id], window));
      rows.push({ window: what, system: id, tokens: encoding.encode(text).length, text });
    }
  }
  console.table(
    WINDOWS.map(({ what }) => ({
      window: what,
      ...Object.fromEntries(
        rows.filter((row) => row.window === what).map(({ system, tokens }) => [system, tokens]),
      ),
    })),
  );
  mkdirSync(new URL("results/", import.meta.url), { recursive: true });
  writeFileSync(
    new URL("results/reads.json", import.meta.url),
    `${JSON.stringify(rows, null, 2)}\n`,
  );
} finally {
  await destroy(vm);
}
process.exit(0);
