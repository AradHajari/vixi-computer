import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { hostname } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";

import { ConsentStore } from "../src/consent.ts";
import {
  connectOrStartDaemon,
  isCompatibleDaemon,
  isOlder,
  parseSemver,
  supportsFormElicitation,
} from "../src/mcpServer.ts";
import type { DaemonRequest } from "../src/protocol.ts";
import { DAEMON_PROTOCOL, VERSION } from "../src/version.ts";
import { tempDir } from "./helpers.ts";

/** Vixi for Chrome with one tab, once `chrome_open` has run. */
const CHROME = `export function startChrome({ preview }) {
  const views = [];
  const answer = {
    initialize: () => ({ instructions: "Chrome too." }),
    "tools/list": () => ({ tools: [{ name: "chrome_open" }, { name: "chrome_status" }] }),
    "tools/call": () => {
      views.push({ id: "tab-1", kind: "tab", title: "Docs", at: Date.now(), state: "live" });
      return { content: [{ type: "text", text: "preview: " + preview }] };
    },
  };
  return {
    source: {
      views: async () => views,
      look: async () => ({
        state: "live", hash: "t", sharp: true, picture: { mime: "image/png", data: "VEFC" },
      }),
    },
    handle: async ({ id, method }) => ({ jsonrpc: "2.0", id, result: answer[method]() }),
    close: async () => undefined,
  };
}`;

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
  copyFileSync("src/preview/card.html", join(home, "card.html"));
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
              ? { version: VERSION, protocol: DAEMON_PROTOCOL }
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
        const read = async () => JSON.parse((await lines.next()).value ?? "");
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

  // On Linux no pictures are taken of windows, and the daemon has no socket file on Windows.
  it.runIf(process.platform === "darwin")(
    "shows Mac windows and browser tabs in one card",
    async () => {
      const { cli, env, home } = await bundle();
      const chrome = join(home, "chrome.mjs");
      writeFileSync(chrome, CHROME);
      const threads = new Set<string>();
      let at = 0;
      const server = createServer((socket) => {
        createInterface({ input: socket }).on("line", (line) => {
          const req = JSON.parse(line) as DaemonRequest;
          if (req.method === "tool.call") {
            threads.add(req.params.caller.threadId);
            at = Date.now();
          }
          if (req.method === "views.list" || req.method === "views.look") {
            threads.add(req.params.threadId);
          }
          const answers: Record<string, unknown> = {
            version: { version: VERSION, protocol: DAEMON_PROTOCOL },
            "tool.call": { status: "ok", result: {} },
            "views.list": {
              views: [{ id: "win-1", kind: "window", title: "Notes", at, state: "live" }],
              closed: [],
            },
            "views.look": {
              state: "live",
              hash: "w",
              sharp: true,
              picture: { mime: "image/png", data: "V0lO" },
            },
          };
          const result = answers[req.method] ?? {};
          socket.write(JSON.stringify({ id: req.id, ok: true, result }) + "\n");
        });
      });
      server.listen(join(home, "daemon.sock"));
      await once(server, "listening");
      const child = spawn(process.execPath, [cli, "mcp", "--chrome", chrome], {
        env: { ...env, VIXI_PREVIEW_HOST: "t3" },
      });
      const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
      let id = 0;
      const ask = async (method: string, params: object = {}) => {
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
        const reply = JSON.parse((await lines.next()).value ?? "");
        expect(reply).toMatchObject({ id, result: {} });
        return reply.result;
      };
      const read = async (uri: string) =>
        (await ask("resources/read", { uri })).contents[0]?.text as string | undefined;
      const look = async (base: string, params: string) =>
        JSON.parse((await read(`${base}?viewer=v&card=1${params}`))!);
      try {
        expect((await ask("initialize")).instructions).toMatch(/Chrome too\.$/);
        const { tools } = await ask("tools/list");
        const card = (name: string) =>
          tools.find((tool: { name: string }) => tool.name === name)._meta?.ui.resourceUri;
        expect(card("computer_list")).toBeUndefined();
        expect(card("chrome_status")).toBeUndefined();
        expect(card("computer_act")).toBe("ui://vixi-computer/preview.html");
        expect(card("chrome_open")).toBe(card("computer_act"));

        await ask("tools/call", {
          name: "computer_app",
          arguments: { action: "launch", app: "Notes" },
        });
        const page = (await read(card("computer_act")))!;
        const base = /ui:\/\/vixi-preview\/[\w-]{36}\/look/.exec(page)![0];
        const window = await look(base, "");
        expect(window).toMatchObject({ state: "live", view: "win-1", picture: { data: "V0lO" } });

        const opened = await ask("tools/call", { name: "chrome_open", arguments: {} });
        expect(opened.content[0].text).toBe("preview: false");
        // The reply has its card.
        expect(await read(card("computer_act"))).toBeUndefined();
        const both = await look(base, `&version=${window.version}&seen=${window.seen}`);
        expect(both.views.map((view: { id: string }) => view.id)).toEqual(["win-1", "tab-1"]);
        expect(both).toMatchObject({ view: "tab-1", picture: { data: "VEFC" } });
        expect(threads.size).toBe(1);
      } finally {
        const closed = once(child, "close");
        child.stdin.end();
        await closed;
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

  it("validates semver strictly and detects MCP 2025-11-25 form elicitation", () => {
    expect(parseSemver("2.0.6")).toEqual([2, 0, 6]);
    expect(parseSemver("2.0.6-rc.1")).toEqual([2, 0, 6]);
    expect(parseSemver("2.0.6+build.1")).toEqual([2, 0, 6]);
    expect(parseSemver("not-a-version")).toBeUndefined();
    expect(parseSemver("01.0.0")).toBeUndefined();
    expect(parseSemver("2.0.6-")).toBeUndefined();
    expect(parseSemver("2.0.6-01")).toBeUndefined();
    expect(parseSemver("2.0.6-rc..1")).toBeUndefined();
    expect(parseSemver("2.0.6+")).toBeUndefined();
    expect(parseSemver(" 2.0.6")).toBeUndefined();
    expect(parseSemver("2.0.6 ")).toBeUndefined();
    expect(parseSemver("99999999999999999999.0.0")).toBeUndefined();
    expect(isOlder("not-a-version", "2.0.6")).toBe(true);
    expect(isOlder("2.0.5", "2.0.6")).toBe(true);
    expect(isOlder("2.0.6", "2.0.6")).toBe(false);
    expect(isCompatibleDaemon({ version: `${VERSION}-rc.1`, protocol: DAEMON_PROTOCOL - 1 })).toBe(
      false,
    );
    expect(isCompatibleDaemon({ version: `${VERSION}+meta`, protocol: DAEMON_PROTOCOL - 1 })).toBe(
      false,
    );
    expect(isCompatibleDaemon({ version: VERSION, protocol: DAEMON_PROTOCOL })).toBe(true);

    expect(supportsFormElicitation(undefined)).toBe(false);
    expect(supportsFormElicitation({})).toBe(false);
    expect(supportsFormElicitation({ elicitation: null })).toBe(false);
    expect(supportsFormElicitation({ elicitation: [] })).toBe(false);
    expect(supportsFormElicitation({ elicitation: {} })).toBe(true);
    expect(supportsFormElicitation({ elicitation: { form: {} } })).toBe(true);
    expect(supportsFormElicitation({ elicitation: { form: {}, url: {} } })).toBe(true);
    expect(supportsFormElicitation({ elicitation: { url: {} } })).toBe(false);
    expect(supportsFormElicitation({ elicitation: { form: null } })).toBe(false);
    expect(supportsFormElicitation({ elicitation: { form: true } })).toBe(false);
    expect(supportsFormElicitation({ elicitation: { form: [] } })).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "refuses an incompatible older or lower-protocol daemon that ignores shutdown",
    async () => {
      const sock = join(tempDir(), "daemon.sock");
      const sockets = new Set<import("node:net").Socket>();
      const server = createServer((socket) => {
        sockets.add(socket);
        socket.on("close", () => sockets.delete(socket));
        createInterface({ input: socket }).on("line", (line) => {
          const req = JSON.parse(line) as { id: number; method: string };
          // Same package version, older protocol revision (or unversioned 0.1.0), and ignores shutdown.
          const result =
            req.method === "version"
              ? { version: VERSION, protocol: DAEMON_PROTOCOL - 1 }
              : { ok: false };
          socket.write(JSON.stringify({ id: req.id, ok: true, result }) + "\n");
        });
      });
      server.listen(sock);
      await once(server, "listening");
      try {
        await expect(connectOrStartDaemon(sock)).rejects.toThrow(
          /incompatible vixi-computer daemon/,
        );
      } finally {
        for (const s of sockets) s.destroy();
        server.close();
      }
    },
    15_000,
  );
});
