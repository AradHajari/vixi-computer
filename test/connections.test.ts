import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { hostname } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";

import { ConsentStore } from "../src/consent.ts";
import type { DaemonRequest } from "../src/protocol.ts";
import { VERSION } from "../src/version.ts";
import { tempDir } from "./helpers.ts";

async function bundle() {
  const home = tempDir();
  const cli = join(home, "cli.mjs");
  await build({
    entryPoints: ["src/cli.ts"],
    outfile: cli,
    bundle: true,
    platform: "node",
    format: "esm",
  });
  return {
    cli,
    home,
    env: { ...process.env, VIXI_COMPUTER_HOME: home, VIXI_THREAD_ID: "same-label" },
  };
}

describe("connections", () => {
  it("rejects a missing or mismatched host before opening the daemon", async () => {
    const { cli, env } = await bundle();
    for (const args of [["--device"], ["--device", ""], ["--device", hostname() + ".other"]]) {
      const child = spawnSync(process.execPath, [cli, "mcp", ...args], {
        env,
        encoding: "utf8",
        timeout: 3000,
      });
      expect(child.status).toBe(1);
      expect(child.stderr).toMatch(/usage:|expected computer/);
      expect(child.stdout).toBe("");
    }
  });

  it.skipIf(process.platform === "win32")(
    "isolates two real MCP processes, numeric and string ids, and cancellation",
    async () => {
      const { cli, env, home } = await bundle();
      const calls: DaemonRequest[] = [];
      const server = createServer((socket) => {
        createInterface({ input: socket }).on("line", (line) => {
          const req = JSON.parse(line) as DaemonRequest;
          calls.push(req);
          if (req.method === "tool.call" && req.params.name === "computer_list") return;
          const result =
            req.method === "version"
              ? { version: VERSION }
              : { status: "ok", result: { computer: hostname() } };
          socket.write(JSON.stringify({ id: req.id, ok: true, result }) + "\n");
        });
      });
      server.listen(join(home, "daemon.sock"));
      await once(server, "listening");
      const connect = () => {
        const child = spawn(process.execPath, [cli, "mcp", "--device", hostname()], { env });
        const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
        const send = (method: string, id?: number | string, params?: object) =>
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, id, params }) + "\n");
        const read = async () => JSON.parse((await lines.next()).value);
        return { child, send, read };
      };
      const a = connect(),
        b = connect();
      try {
        for (const client of [a, b]) {
          client.send("initialize", 0, { protocolVersion: "2025-11-25", capabilities: {} });
          expect((await client.read()).result.serverInfo.title).toContain(hostname());
          client.send("notifications/initialized");
          client.send("tools/call", 1, { name: "computer_list" });
          client.send("tools/call", "1", { name: "computer_list" });
          client.send("tools/call", 2, {
            name: "computer_session",
            arguments: { action: "status" },
          });
          expect((await client.read()).id).toBe(2);
        }
        const started = calls.flatMap((req) =>
          req.method === "tool.call" && req.params.name === "computer_list" ? [req.params] : [],
        );
        expect(started).toHaveLength(4);
        expect(started[0]!.caller.threadId).not.toBe(started[2]!.caller.threadId);
        expect(started[0]!.callId).not.toBe(started[1]!.callId);
        a.send("notifications/cancelled", undefined, { requestId: "1" });
        a.send("tools/call", 3, { name: "computer_session", arguments: { action: "status" } });
        expect((await a.read()).id).toBe(3);
        expect(calls.filter((req) => req.method === "tool.cancel")).toMatchObject([
          { params: { threadId: started[1]!.caller.threadId, callId: started[1]!.callId } },
        ]);
      } finally {
        for (const { child } of [a, b]) {
          const closed = once(child, "close");
          child.stdin.end();
          await closed;
        }
        server.close();
      }
    },
  );

  it("does not turn a stale prompt into a new permission", () => {
    let now = 0;
    const store = new ConsentStore({ home: tempDir(), device: "test", now: () => now });
    const request = {
      appId: "clipboard",
      threadId: "a",
      reason: "clipboard" as const,
      operation: "clipboard:read",
    };
    const pending = store.check(request);
    if (pending?.status !== "consent_required") throw new Error("missing question");
    now += 300000;
    expect(store.respond(pending.requestId, "once")).toBe(false);
    expect(store.check(request)).toMatchObject({
      status: "consent_required",
      requestId: expect.not.stringMatching(pending.requestId),
    });
    now += 300000;
    expect(store.list()).toHaveLength(0);
  });
});
