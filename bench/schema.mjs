// Fixed per-session cost: tokens every request pays for a computer-use MCP server's tool list (+ instructions).
//   node bench/schema.mjs [--json]
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { connect } from "./mcp-client.mjs";
import { toolListTokens } from "./tokens.mjs";

const cli = fileURLToPath(new URL("../dist/cli.mjs", import.meta.url));
const home = mkdtempSync(join(tmpdir(), "vixi-computer-bench-"));
const cuaDriverBin =
  process.env.VIXI_CUA_DRIVER ??
  join(homedir(), ".vixi-computer/driver/0.77.1/Vixi Computer Use.app/Contents/MacOS/cua-driver");

export const SERVERS = [
  {
    name: "vixi-computer (this repo)",
    command: process.execPath,
    args: [cli, "mcp"],
    env: { VIXI_COMPUTER_HOME: home },
  },
  ...(existsSync(cuaDriverBin)
    ? [
        {
          name: "cua-driver 0.77.1 (mcp)",
          command: cuaDriverBin,
          args: ["mcp"],
        },
        {
          name: "cua-driver 0.77.1 (mcp --legacy-mcp)",
          command: cuaDriverBin,
          args: ["mcp", "--legacy-mcp"],
        },
      ]
    : []),
  {
    name: "mac-use-mcp@1.1.1",
    command: "npx",
    args: ["-y", "mac-use-mcp@1.1.1"],
  },
  {
    name: "computer-use-mcp@2.0.0",
    command: "npx",
    args: ["-y", "computer-use-mcp@2.0.0"],
  },
];

const rows = [];
for (const s of SERVERS) {
  try {
    const c = await connect(s.command, s.args, { env: s.env ?? {}, timeoutMs: 30_000 });
    const tools = await c.listTools();
    rows.push({
      server: s.name,
      tools: tools.length,
      tokens: toolListTokens(tools, c.init.instructions ?? ""),
      annotated: tools.filter((t) => Boolean(t.annotations)).length,
    });
    c.close();
  } catch (e) {
    rows.push({ server: s.name, error: e.message });
  }
}

rmSync(home, { recursive: true, force: true });
if (process.argv.includes("--json")) console.log(JSON.stringify(rows, null, 2));
else console.table(rows);
process.exit(0);
