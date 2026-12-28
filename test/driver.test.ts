import { EventEmitter } from "node:events";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

import { driverPool } from "../src/daemon.ts";
import { SYSTEM } from "../src/desk.ts";
import { fetchDriver } from "../src/driver/fetch.ts";
import { onEnd } from "../src/driver/macApp.ts";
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
      else calls.push(request);
    }
  });
  const spawn = vi.fn(() => child);
  const driver = await McpStdioDriver.start({ command: "cua-driver", spawn });
  const tools = () => calls.filter((c) => c.method === "tools/call").map((c) => c.params.name);
  return { driver, child, calls, tools, reply, spawn };
}

const later = () => new Promise((resolve) => setImmediate(resolve));

describe("a driver session", () => {
  it("draws no cursor of its own next to Vixi's", async () => {
    const { spawn } = await session();
    expect(spawn).toHaveBeenCalledWith(
      "cua-driver",
      expect.arrayContaining(["--no-overlay"]),
      expect.anything(),
    );
  });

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

  it("checks the target once the queue clears and skips a refused command", async () => {
    const { driver, calls, tools, reply } = await session();
    const first = driver.call("read", {});
    const beforeSend = vi.fn(async () => {
      throw new Error("focus changed");
    });
    const next = driver.call("invoke_menu", {}, { beforeSend });
    await later();
    expect(beforeSend).not.toHaveBeenCalled();
    reply(calls.at(-1)!.id!, {});
    await first;
    await expect(next).rejects.toThrow("focus changed");
    expect(tools()).toEqual(["read"]);
  });

  it("honors Stop during the final target check", async () => {
    const { driver, tools } = await session();
    const stop = new AbortController();
    const beforeSend = async () => stop.abort();
    await expect(
      driver.call("click", {}, { beforeSend, signal: stop.signal }),
    ).rejects.toMatchObject({ code: "aborted" });
    await driver.idle();
    expect(tools()).toEqual([]);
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

  it("goes on with the next call when a cancelled one is never answered", async () => {
    const { driver, calls, tools, reply } = await session();
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const stop = new AbortController();
      const stopped = driver.call("click", {}, { signal: stop.signal });
      const next = driver.call("scroll", {});
      await later();
      stop.abort();
      await expect(stopped).rejects.toMatchObject({ code: "aborted" });
      await vi.advanceTimersByTimeAsync(2000);
      expect(tools()).toEqual(["click", "scroll"]);
      reply(calls.at(-1)!.id!, {});
      expect((await next).isError).toBe(false);
    } finally {
      vi.useRealTimers();
    }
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
    const [a, same] = await Promise.all([pool.get("a"), pool.get("a")]);
    expect(same).toBe(a);
    expect(await pool.get("b")).not.toBe(a);
    started[0]!.child.emit("exit");
    expect(await pool.get("a")).not.toBe(a);
    expect(started).toHaveLength(3);
  });
});

describe("the app behind the sessions", () => {
  it("is noticed when it ends, and the next call starts it again", async () => {
    const path =
      process.platform === "win32"
        ? `\\\\.\\pipe\\vixi-driver-test-${process.pid}-${Date.now()}`
        : join(tempDir(), "app.sock");
    const app = createServer();
    await new Promise<void>((resolve) => app.listen(path, resolve));
    const held = new Promise<Socket>((resolve) => app.once("connection", resolve));
    let starts = 0;
    const pool = driverPool(async () => {
      starts++;
      const { driver } = await session();
      if (starts === 1) driver.onClose(onEnd(path, () => void driver.close()));
      return driver;
    });
    const first = await pool.get("a");
    (await held).destroy();
    await vi.waitFor(() => expect((first as McpStdioDriver).alive).toBe(false));
    expect(await pool.get("a")).not.toBe(first);
    expect(starts).toBe(2);
    app.close();
  });

  it("counts as ended when it isn’t there", async () => {
    await new Promise<void>((resolve) => onEnd(join(tempDir(), "none.sock"), resolve));
  });

  it("is let go of with its session", async () => {
    const { driver } = await session();
    const closed = vi.fn();
    driver.onClose(closed);
    await driver.close(1);
    await driver.close(1);
    expect(closed).toHaveBeenCalledOnce();
  });
});

describe("starting the driver again", () => {
  const pool = () => {
    const log: string[] = [];
    const sessions: Array<Awaited<ReturnType<typeof session>>> = [];
    const drivers = driverPool(
      async () => {
        log.push("start");
        sessions.push(await session());
        return sessions.at(-1)!.driver;
      },
      async () => void log.push("stop"),
    );
    return { drivers, sessions, log };
  };

  it("happens once for two agents who ask for the same reason, and new sessions wait for it", async () => {
    const { drivers, log } = pool();
    await drivers.get("a");
    const { generation } = drivers;
    await Promise.all([drivers.restart(generation), drivers.restart(generation), drivers.get("b")]);
    expect(log).toEqual(["start", "stop", "start"]);
    await drivers.restart(generation);
    expect(log).toHaveLength(3);
  });

  it("does not wait for itself when a session fails to start in between", async () => {
    let fail = (_: Error) => {};
    const failing = new Promise<never>((_, reject) => (fail = reject));
    let starts = 0;
    const drivers = driverPool(
      async () => (starts++ === 0 ? failing : (await session()).driver),
      async () => undefined,
    );
    const both = Promise.all([drivers.get("a"), drivers.get("a")]);
    await later();
    const restarted = drivers.restart(0);
    fail(new Error("no display"));
    await restarted;
    const [one, other] = await both;
    expect(one).toBe(other);
  });

  it("has the app running for a stroke", async () => {
    const { drivers, log } = pool();
    await drivers.get(SYSTEM);
    const restarted = drivers.restart(0);
    await drivers.during(async () => void log.push("stroke"));
    await restarted;
    expect(log).toEqual(["start", "stop", "start", "stroke"]);
  });

  it("waits for calls and strokes under way", async () => {
    const { drivers, sessions, log } = pool();
    const driver = await drivers.get(SYSTEM);
    const call = driver.call("click", {});
    let lift = () => {};
    const stroke = drivers.during(() => new Promise<void>((resolve) => (lift = resolve)));
    await later();
    const restarted = drivers.restart(drivers.generation);
    // Made by somebody who got hold of the session just before.
    const next = driver.call("scroll", {});
    const { calls, reply } = sessions[0]!;
    for (let answered = 0; answered < 2; answered++) {
      await later();
      reply(calls.at(-1)!.id!, {});
    }
    await Promise.all([call, next]);
    await later();
    expect(log).toEqual(["start"]);
    lift();
    await Promise.all([stroke, restarted]);
    expect(log).toEqual(["start", "stop"]);
    await expect(driver.call("click", {})).rejects.toMatchObject({ code: "unsent" });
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
    expect(failureOf(answer({ failed_step: 0, steps: [] }, "why"))).toMatchObject({
      message: "why",
    });
    expect(failureOf(answer({ refusal: { code: "blocked" } }, "no", { isError: true }))).toEqual({
      code: "blocked",
      message: "no",
    });
  });

  it("ask for the foreground by code, never by what is on the screen", () => {
    const failure = { code: "background_unavailable", message: "" };
    expect(needsForeground(failure)).toBe(true);
    expect(needsForeground({ ...failure, code: "no", message: "a page about foreground" })).toBe(
      false,
    );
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

describe("driver responses", () => {
  it.each([{ status: "refused" }, { status: "error" }, { ok: false }])(
    "propagates %j without the optional MCP error flag",
    async (structuredContent) => {
      const { driver, calls, reply } = await session();
      const running = driver.call("run_steps", {});
      await later();
      reply(calls.at(-1)!.id!, { structuredContent });
      expect((await running).isError).toBe(true);
    },
  );
  it("ignores malformed input and still delivers the matching response", async () => {
    const { driver, child, calls, reply } = await session();
    const running = driver.call("list_apps", {});
    await later();
    child.stdout.write("null\n{bad data\n");
    reply(calls.at(-1)!.id!, { content: [null, { type: "text", text: '{"apps":[]}' }] });
    expect(await running).toMatchObject({ isError: false, data: { apps: [] } });
  });
});
