// Real macOS window observation & action benchmark on this machine.
// Measures text tokens (o200k_base), image payload bytes, latency (median of 3 runs),
// and verifies zero frontmost-window focus steals.
//   node bench/windows.mjs [--json]
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { connect } from "./mcp-client.mjs";
import { resultImageBytes, resultTokens } from "./tokens.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const cli = join(root, "dist/cli.mjs");
const cuaDriverBin =
  process.env.VIXI_CUA_DRIVER ??
  join(homedir(), ".vixi-computer/driver/0.77.1/Vixi Computer Use.app/Contents/MacOS/cua-driver");

if (process.platform !== "darwin" || !existsSync(cuaDriverBin)) {
  console.error("bench/windows.mjs requires macOS with cua-driver installed");
  process.exit(1);
}

const frontApp = () => execFileSync("lsappinfo", ["front"], { encoding: "utf8" }).trim();
const median = (nums) => {
  const s = [...nums].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const home = mkdtempSync(join(tmpdir(), "vixi-computer-winbench-"));
const vixi = await connect(process.execPath, [cli, "mcp"], {
  env: { VIXI_COMPUTER_HOME: home, VIXI_CUA_DRIVER: cuaDriverBin },
});
const rawCua = await connect(cuaDriverBin, ["mcp", "--legacy-mcp"]);

const frontBefore = frontApp();
let focusSteals = 0;
const checkFocus = () => {
  if (frontApp() !== frontBefore) focusSteals++;
};

// Launch native macOS apps 100% in the background through Vixi (zero focus steal).
await vixi.callTool("computer_app", { app: "com.apple.calculator", action: "launch" });
await vixi.callTool("computer_app", { app: "com.apple.clock", action: "launch" });
await vixi.callTool("computer_app", { app: "com.apple.Chess", action: "launch" });
await sleep(1400);
checkFocus();

const activeApps = [
  { name: "Calculator", query: "7|8|9|multiply|equals" },
  { name: "Clock", query: "World Clock|Alarm|Stopwatch|Timer" },
  { name: "Chess", query: "Pawn|Knight|Bishop|Rook|Queen|King" },
];

const observations = [];
for (const target of activeApps) {
  const wins = await rawCua.callTool("list_windows", { app: target.name });
  const w = (wins.structuredContent?.windows ?? []).find(
    (x) =>
      x.kind !== "window_sharing_indicator" &&
      x.layer === 0 &&
      (x.bounds?.width ?? 0) >= 200 &&
      (x.bounds?.height ?? 0) >= 200,
  );
  if (!w) continue;

  const t0 = performance.now();
  const vixiDefault = await vixi.callTool("computer_observe", {
    app: target.name,
    window_id: w.window_id,
  });
  const vixiDefaultMs = Math.round(performance.now() - t0);

  const t1 = performance.now();
  const vixiAxOnly = await vixi.callTool("computer_observe", {
    app: target.name,
    window_id: w.window_id,
    screenshot: false,
  });
  const vixiAxOnlyMs = Math.round(performance.now() - t1);

  const t2 = performance.now();
  const vixiQuery = await vixi.callTool("computer_observe", {
    app: target.name,
    window_id: w.window_id,
    screenshot: false,
    query: target.query,
  });
  const vixiQueryMs = Math.round(performance.now() - t2);

  const t3 = performance.now();
  const vixiDiff = await vixi.callTool("computer_observe", {
    app: target.name,
    window_id: w.window_id,
    screenshot: false,
    since: "latest",
  });
  const vixiDiffMs = Math.round(performance.now() - t3);

  const t4 = performance.now();
  const rawDefault = await rawCua.callTool("get_window_state", {
    pid: w.pid,
    window_id: w.window_id,
    include_screenshot: true,
    screenshot_format: "png",
  });
  const rawDefaultMs = Math.round(performance.now() - t4);

  const t5 = performance.now();
  const rawFull = await rawCua.callTool("get_window_state", {
    pid: w.pid,
    window_id: w.window_id,
    include_screenshot: true,
    screenshot_format: "png",
    full_output: true,
  });
  const rawFullMs = Math.round(performance.now() - t5);

  checkFocus();

  observations.push({
    app: target.name,
    vixi_default: {
      tokens: resultTokens(vixiDefault),
      image_kb: Math.round(resultImageBytes(vixiDefault) / 1024),
      ms: vixiDefaultMs,
    },
    vixi_ax_only: {
      tokens: resultTokens(vixiAxOnly),
      image_kb: 0,
      ms: vixiAxOnlyMs,
    },
    vixi_query: {
      tokens: resultTokens(vixiQuery),
      image_kb: 0,
      ms: vixiQueryMs,
    },
    vixi_diff: {
      tokens: resultTokens(vixiDiff),
      image_kb: 0,
      ms: vixiDiffMs,
    },
    raw_cua_png: {
      tokens: resultTokens(rawDefault),
      image_kb: Math.round(resultImageBytes(rawDefault) / 1024),
      ms: rawDefaultMs,
    },
    raw_cua_full_png: {
      tokens: resultTokens(rawFull),
      image_kb: Math.round(resultImageBytes(rawFull) / 1024),
      ms: rawFullMs,
    },
  });
}

// Multi-step workflow benchmark on Calculator: compute 12 × 34 = 408 (median of 3 runs)
const calcSteps = [
  { tool: "click", args: { role: "button", name: "1" } },
  { tool: "click", args: { role: "button", name: "2" } },
  { tool: "click", args: { role: "button", name: "multiply" } },
  { tool: "click", args: { role: "button", name: "3" } },
  { tool: "click", args: { role: "button", name: "4" } },
  { tool: "click", args: { role: "button", name: "equals" } },
];

const batchedMs = [];
const batchedTokens = [];
for (let i = 0; i < 3; i++) {
  const t = performance.now();
  const res = await vixi.callTool("computer_act", {
    app: "Calculator",
    steps: calcSteps,
    look_after: true,
    screenshot: false,
  });
  batchedMs.push(Math.round(performance.now() - t));
  batchedTokens.push(resultTokens(res));
  checkFocus();
}

const unbatchedMs = [];
const unbatchedTokens = [];
for (let i = 0; i < 3; i++) {
  const t = performance.now();
  let toks = 0;
  for (const step of calcSteps) {
    const r = await vixi.callTool("computer_act", { app: "Calculator", action: step });
    toks += resultTokens(r);
  }
  const obs = await vixi.callTool("computer_observe", { app: "Calculator", screenshot: false });
  toks += resultTokens(obs);
  unbatchedMs.push(Math.round(performance.now() - t));
  unbatchedTokens.push(toks);
  checkFocus();
}

// Clean up launched apps
await vixi.callTool("computer_session", { action: "release" });
await vixi.callTool("computer_app", { app: "Calculator", action: "quit" }).catch(() => undefined);
await vixi.callTool("computer_app", { app: "Clock", action: "quit" }).catch(() => undefined);
await vixi.callTool("computer_app", { app: "Chess", action: "quit" }).catch(() => undefined);
execFileSync(process.execPath, [cli, "stop"], {
  env: { ...process.env, VIXI_COMPUTER_HOME: home },
  stdio: "ignore",
});
vixi.close();
rawCua.close();
rmSync(home, { recursive: true, force: true });

const results = {
  measuredAt: new Date().toISOString(),
  host: `${process.platform}-${process.arch}`,
  focusSteals,
  observations,
  workflow_calc_12x34: {
    vixi_batched: {
      roundTrips: 1,
      medianMs: median(batchedMs),
      tokens: median(batchedTokens),
    },
    vixi_unbatched: {
      roundTrips: calcSteps.length + 1,
      medianMs: median(unbatchedMs),
      tokens: median(unbatchedTokens),
    },
  },
};

mkdirSync(join(root, "bench/results"), { recursive: true });
writeFileSync(join(root, "bench/results/windows.json"), `${JSON.stringify(results, null, 2)}\n`);

if (process.argv.includes("--json")) {
  console.log(JSON.stringify(results, null, 2));
} else {
  console.log("Observations:");
  console.table(
    observations.map((o) => ({
      app: o.app,
      "vixi jpeg (KB)": o.vixi_default.image_kb,
      "raw png (KB)": o.raw_cua_png.image_kb,
      "vixi ax (tok)": o.vixi_ax_only.tokens,
      "vixi query (tok)": o.vixi_query.tokens,
      "vixi diff (tok)": o.vixi_diff.tokens,
      "raw full (tok)": o.raw_cua_full_png.tokens,
    })),
  );
  console.log("Workflow (Calculator 12 × 34, median of 3 runs):", results.workflow_calc_12x34);
  console.log("Focus steals:", focusSteals);
}
process.exit(0);
