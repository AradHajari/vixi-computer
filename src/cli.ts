#!/usr/bin/env node
import { connectDaemon, type DaemonCall } from "./client.ts";
import { serve } from "./daemon.ts";
import { fetchDriver } from "./driver/fetch.ts";
import { askForPermissions, installMacApp } from "./driver/macApp.ts";
import { CUA_DRIVER_VERSION } from "./driver/pin.ts";
import { install } from "./install.ts";
import { connectOrStartDaemon, runMcpServer } from "./mcpServer.ts";
import type { HealthReport } from "./protocol.ts";
import { VERSION } from "./version.ts";

const USAGE = `vixi-computer ${VERSION}
  setup           get cua-driver ${CUA_DRIVER_VERSION} ready and answer the macOS permission prompts, once
  install         show how to add the MCP server to your agent (--write adds it to T3 Code / Vixi)
  mcp [--device <hostname>]  serve MCP on stdio, optionally only on this computer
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

async function main(command: string | undefined, args: ReadonlyArray<string>): Promise<void> {
  switch (command) {
    case "setup":
      return setup();
    case "install":
      return say(install({ write: args.includes("--write") }));
    case "mcp":
      if (args.length && (args.length !== 2 || args[0] !== "--device" || !args[1]?.trim())) {
        throw new Error("usage: vixi-computer mcp [--device <hostname>]");
      }
      return runMcpServer(args[1]);
    case "serve":
      await serve();
      return;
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
    default:
      return say(USAGE);
  }
}

main(process.argv[2], process.argv.slice(3)).catch((error: unknown) => {
  process.stderr.write(
    `vixi-computer: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
