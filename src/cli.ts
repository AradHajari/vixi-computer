#!/usr/bin/env node
import { parseArgs } from "node:util";

import { connectDaemon, type DaemonCall } from "./client.ts";
import { serve } from "./daemon.ts";
import { fetchDriver } from "./driver/fetch.ts";
import { askForPermissions, installMacApp } from "./driver/macApp.ts";
import { CUA_DRIVER_VERSION } from "./driver/pin.ts";
import { setFloat } from "./float.ts";
import { install } from "./install.ts";
import { connectOrStartDaemon, runMcpServer } from "./mcpServer.ts";
import type { HealthReport } from "./protocol.ts";
import { VERSION } from "./version.ts";

const USAGE = `vixi-computer ${VERSION}
  setup           get cua-driver ${CUA_DRIVER_VERSION} ready and answer the macOS permission prompts, once
  install         show how to add the MCP server to your agent
    --write                   add it to T3 Code and Vixi
    --chrome <index.mjs>      with the tools of Vixi for Chrome (its dist-mcp/index.mjs), in one live preview
  mcp             serve MCP on stdio
    --device <hostname>       only on this computer
    --chrome <index.mjs>      as above
  float on|off    the floating window with the live preview
  status          whether the driver and the permissions are ready
  grants          apps that are always allowed
  revoke <app..>  take an always-allow back
  stop            cancel all work and end the daemon
  serve           run the daemon in the foreground`;

const say = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

/** Stops a running daemon, if there is one. */
async function stop(): Promise<void> {
  const daemon = await connectDaemon().catch(() => undefined);
  if (!daemon) return;
  const gone = new Promise<void>((resolve) => daemon.onClose(resolve));
  await daemon.request({ method: "shutdown" }).catch(() => undefined);
  await gone;
}

async function setup(): Promise<void> {
  say(`Getting cua-driver ${CUA_DRIVER_VERSION}…`);
  const root = await fetchDriver();
  // Permissions reach a process when it starts: whatever runs now would not see them.
  await stop();
  if (process.platform === "darwin") {
    const app = await installMacApp(root);
    say(
      "macOS now asks for Accessibility, then Screen Recording: turn both on for Vixi Computer Use.",
    );
    say('If it asks to "bypass the system private window picker", choose Allow.');
    await askForPermissions(app);
  }
  const health = (await ask({ method: "health" })) as HealthReport;
  if (health.ok) return say(health.limitation ? `Limited: ${health.limitation}` : "Ready.");
  for (const action of health.actions ?? []) say(`Still missing: ${action.label}`);
  process.exitCode = 1;
}

async function ask(call: DaemonCall): Promise<unknown> {
  const daemon = await connectOrStartDaemon();
  try {
    return await daemon.request(call);
  } finally {
    daemon.close();
  }
}

const show = async (call: DaemonCall) => say(JSON.stringify(await ask(call), null, 2));

const OPTIONS = {
  mcp: { device: { type: "string" }, chrome: { type: "string" } },
  install: { write: { type: "boolean" }, chrome: { type: "string" } },
} as const;

function optionsOf<C extends keyof typeof OPTIONS>(command: C, args: ReadonlyArray<string>) {
  try {
    const { values } = parseArgs({ args: [...args], options: OPTIONS[command] });
    if (Object.values(values).every((value) => value !== "")) return values;
  } catch {
    // Said below.
  }
  throw new Error(`usage:\n${USAGE}`);
}

async function main(command: string | undefined, args: ReadonlyArray<string>): Promise<void> {
  switch (command) {
    case "setup":
      return setup();
    case "install":
      return say(install(optionsOf("install", args)));
    case "mcp":
      return runMcpServer(optionsOf("mcp", args));
    case "serve":
      await serve();
      return;
    case "float":
      if (args.length !== 1 || !["on", "off"].includes(args[0]!)) break;
      setFloat(args[0] === "on");
      return say(`The floating window is ${args[0]}.`);
    case "status":
      return show({ method: "health" });
    case "grants":
      return show({ method: "grants.list" });
    case "revoke":
      if (args.length === 0) throw new Error("name at least one app: vixi-computer revoke <app..>");
      return show({ method: "grants.revoke", params: { appIds: args } });
    case "stop":
      await stop();
      return say("Stopped.");
  }
  say(USAGE);
}

main(process.argv[2], process.argv.slice(3)).catch((error: unknown) => {
  process.stderr.write(
    `vixi-computer: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
