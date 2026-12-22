#!/usr/bin/env node
import { connectDaemon } from "./client.ts";
import { serve } from "./daemon.ts";
import { fetchDriver } from "./driver/fetch.ts";
import { CUA_DRIVER_VERSION } from "./driver/pin.ts";
import { install } from "./install.ts";
import { runMcpServer } from "./mcpServer.ts";

const USAGE = `vixi-computer <command>
  mcp             stdio MCP server (starts the daemon lazily on first tool call)
  serve           run the local daemon
  install         show MCP setup for Claude Code, Codex, Cursor, T3 Code / Vixi (--write to edit settings.json)
  fetch-driver    download and verify the pinned cua-driver (${CUA_DRIVER_VERSION})
  status          driver and OS permission health
  grants          list standing always-allow app grants
  revoke <app..>  revoke standing always-allow grants
  stop            cancel active work and stop the daemon`;

async function main(command: string | undefined, args: ReadonlyArray<string>): Promise<void> {
  switch (command) {
    case "mcp":
      return runMcpServer();
    case "serve":
      await serve();
      return;
    case "install":
      process.stdout.write(`${install({ write: args.includes("--write") })}\n`);
      return;
    case "fetch-driver":
      process.stdout.write(
        `Vixi Computer Use driver ${CUA_DRIVER_VERSION} in ${await fetchDriver()}\n`,
      );
      return;
    case "status": {
      const daemon = await connectDaemon();
      process.stdout.write(
        `${JSON.stringify(await daemon.request({ method: "health" }), null, 2)}\n`,
      );
      daemon.close();
      return;
    }
    case "grants": {
      const daemon = await connectDaemon();
      process.stdout.write(
        `${JSON.stringify(await daemon.request({ method: "grants.list" }), null, 2)}\n`,
      );
      daemon.close();
      return;
    }
    case "revoke": {
      if (args.length === 0) {
        process.stderr.write("usage: vixi-computer revoke <appId> [appId...]\n");
        process.exitCode = 2;
        return;
      }
      const daemon = await connectDaemon();
      process.stdout.write(
        `${JSON.stringify(await daemon.request({ method: "grants.revoke", params: { appIds: args } }), null, 2)}\n`,
      );
      daemon.close();
      return;
    }
    case "stop": {
      const daemon = await connectDaemon();
      await daemon.request({ method: "shutdown" }).catch(() => undefined);
      daemon.close();
      process.stdout.write("stopped\n");
      return;
    }
    default:
      process.stdout.write(`${USAGE}\n`);
  }
}

main(process.argv[2], process.argv.slice(3)).catch((error: unknown) => {
  process.stderr.write(
    `vixi-computer: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
