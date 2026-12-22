import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

import { driverPool } from "../src/daemon.ts";
import { isDriverToolAllowed } from "../src/driver/allowlist.ts";
import { fetchDriver } from "../src/driver/fetch.ts";
import { McpStdioDriver } from "../src/driver/mcpStdio.ts";
import { failureOf, needsForeground } from "../src/driver/results.ts";
import { isOlder } from "../src/mcpServer.ts";
import { answer, tempDir } from "./helpers.ts";

type Request = { id?: number; method: string; params: { name?: string; requestId?: number } };

/** A cua-driver that answers tool calls when the test says so. */
async function session() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    kill: () => true,
  });
  const calls: Request[] = [];
  const reply = (id: number, result: object) =>
    child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
  child.stdin.on("data", (chunk) => {
    for (const line of String(chunk).trim().split("\n")) {
      const request = JSON.parse(line) as Request;
      if (request.method === "initialize") reply(request.id!, {});
      else if (request.method === "tools/list") reply(request.id!, { tools: [{ name: "click" }] });
      else calls.push(request);
    }
  });
  const driver = await McpStdioDriver.start({ command: "cua-driver", spawn: () => child });
  const tools = () => calls.filter((c) => c.method === "tools/call").map((c) => c.params.name);
  return { driver, child, calls, tools, reply };
}

const later = () => new Promise((resolve) => setImmediate(resolve));

describe("a driver session", () => {
  it("sends one call at a time, in order", async () => {
    const { driver, calls, tools, reply } = await session();
    const both = [driver.call("click", {}), driver.call("scroll", {})];
    await later();
    expect(tools()).toEqual(["click"]);
    reply(calls.at(-1)!.id!, { content: [{ type: "text", text: "clicked" }] });
    expect((await both[0]!).text).toBe("clicked");
    await later();
    expect(tools()).toEqual(["click", "scroll"]);
    reply(calls.at(-1)!.id!, { isError: true, structuredContent: { code: "no" } });
    expect(await both[1]).toMatchObject({ isError: true, data: { code: "no" } });
  });

  it("cancels what the driver is doing, and never sends what was stopped before its turn", async () => {
    const { driver, calls, tools } = await session();
    const stop = new AbortController();
    const both = [
      driver.call("click", {}, { signal: stop.signal }),
      driver.call("scroll", {}, { signal: stop.signal }),
    ];
    await later();
    stop.abort();
    for (const call of both) await expect(call).rejects.toMatchObject({ code: "aborted" });
    expect(tools()).toEqual(["click"]);
    expect(calls.at(-1)).toMatchObject({
      method: "notifications/cancelled",
      params: { requestId: calls.at(-2)!.id },
    });
  });

  it("fails its calls when the driver dies", async () => {
    const { driver, child } = await session();
    const call = driver.call("click", {});
    await later();
    child.emit("exit");
    await expect(call).rejects.toMatchObject({ code: "transport_closed" });
    expect(driver.alive).toBe(false);
  });

  it("is one per agent, and new after it died", async () => {
    const started: Array<Awaited<ReturnType<typeof session>>> = [];
    const pool = driverPool(async () => {
      started.push(await session());
      return started.at(-1)!.driver;
    });
    const a = await pool.get("a");
    expect(await pool.get("a")).toBe(a);
    expect(await pool.get("b")).not.toBe(a);
    started[0]!.child.emit("exit");
    expect(await pool.get("a")).not.toBe(a);
    expect(started).toHaveLength(3);
  });
});

describe("the driver's download", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("is refused when it is not the pinned file", async () => {
    vi.stubEnv("VIXI_COMPUTER_HOME", tempDir());
    vi.stubGlobal("fetch", async () => new Response("something else"));
    await expect(fetchDriver()).rejects.toThrow(/does not match the pin/);
  });
});

describe("the driver's answers", () => {
  it("fail when a step did, wherever the driver says so", () => {
    expect(failureOf(answer({ steps: [{ ok: true }] }))).toBeUndefined();
    expect(failureOf(answer({ failed_step: 2, steps: [] }, "why"))).toMatchObject({
      index: 2,
      message: "why",
    });
    expect(failureOf(answer({ refusal: { code: "blocked" } }, "no", { isError: true }))).toEqual({
      index: 0,
      code: "blocked",
      message: "no",
    });
  });

  it("ask for the foreground by code, never by what is on the screen", () => {
    const failure = { index: 0, code: "background_unavailable", message: "" };
    expect(needsForeground(failure)).toBe(true);
    expect(needsForeground({ ...failure, code: "no", message: "a page about foreground" })).toBe(
      false,
    );
  });

  it("come only from tools an agent may use", () => {
    expect(isDriverToolAllowed("run_steps")).toBe(true);
    expect(isDriverToolAllowed("set_config")).toBe(false);
    expect(isDriverToolAllowed("get_desktop_state")).toBe(false);
    expect(isDriverToolAllowed("get_desktop_state", { fullScreenConsented: true })).toBe(true);
  });
});

describe("versions", () => {
  it("compare by number", () => {
    expect(isOlder("1.9.9", "1.10.0")).toBe(true);
    expect(isOlder("2.0.0", "2.0.0")).toBe(false);
    expect(isOlder("0", "1.0.0")).toBe(true);
    expect(isOlder("2.1.0", "2.0.9")).toBe(false);
  });
});
