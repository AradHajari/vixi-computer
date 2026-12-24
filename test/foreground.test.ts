import { describe, expect, it, vi } from "vitest";

import { HOLD_MS, type Front } from "../src/leases.ts";
import { answer, world, type WorldOptions } from "./helpers.ts";

const click = (name: string) => ({ tool: "click", name });
const refused = (args: Record<string, unknown>) =>
  args.foreground_fallback
    ? answer({ steps: [] })
    : answer({ failed_step: 0, steps: [{ ok: false, code: "background_unavailable" }] });

/** A user in front of `front`, last seen `idle` ms ago. */
function user(front: Front, idle: number, more: WorldOptions = {}) {
  const at = { front, idle, waited: 0, restored: [] as Front[] };
  const made = world({
    ...more,
    tools: {
      bring_to_front: ({ pid, window_id }) => {
        at.front = { pid: Number(pid), windowId: Number(window_id) };
        return answer({});
      },
      ...more.tools,
    },
    engine: {
      ...more.engine,
      foreground: {
        idleMs: async () => at.idle,
        frontmost: async () => at.front,
        restore: async (to) => {
          at.restored.push(to);
          at.front = to;
        },
        wait: async (ms) => {
          at.waited += ms;
        },
        ...more.engine?.foreground,
      },
    },
  });
  return { ...made, at };
}

const safari = { pid: 500, windowId: 51 };

describe("an app that only takes input in front", () => {
  it("gets it once, in a pause, and the user's window comes back", async () => {
    const { call, of, at, log } = user(safari, 5000, {
      tools: {
        run_steps: (args) => {
          if (args.foreground_fallback) at.front = { pid: 100, windowId: 11 };
          return refused(args);
        },
      },
    });
    const outcome = await call("computer_act", { app: "Notes", steps: [click("Save")] });
    expect(outcome).toMatchObject({ status: "ok", result: { foreground: true } });
    expect(of("run_steps")).toHaveLength(2);
    expect(at.restored).toEqual([safari]);
    expect(log.filter((entry) => entry.startsWith("interactive"))).toEqual([
      "interactive false",
      "interactive true",
    ]);
  });

  it("does not get it while another app's window stays where the click would go", async () => {
    const { call, of } = user(safari, 5000, {
      tools: { run_steps: refused, bring_to_front: () => answer({}) },
    });
    const outcome = await call("computer_act", { app: "Notes", steps: [click("Save")] });
    expect(outcome).toMatchObject({
      status: "error",
      message: expect.stringContaining("the window did not come to the front"),
    });
    // Only the try behind the user's window.
    expect(of("run_steps")).toHaveLength(1);
  });

  it("waits for the next pause when the user comes back at the last moment", async () => {
    let looks = 0;
    const { call, at } = user(safari, 5000, {
      tools: { run_steps: refused },
      engine: {
        foreground: {
          frontmost: async () => {
            if (looks++ === 0) at.idle = 100;
            return at.front;
          },
          wait: async (ms) => {
            at.waited += ms;
            at.idle += ms;
          },
        },
      },
    });
    const outcome = await call("computer_act", { app: "Notes", steps: [click("Save")] });
    expect(outcome).toMatchObject({ status: "ok", result: { foreground: true } });
    expect(at.waited).toBe(1400);
  });

  it("does not take its own clicks for the user's", async () => {
    let lastInput = Date.now() - 5000;
    const { call, of } = user(safari, 0, {
      tools: {
        run_steps: (args) => {
          if (args.foreground_fallback) lastInput = Date.now();
          return refused(args);
        },
      },
      engine: {
        foreground: {
          idleMs: async () => {
            const idle = Date.now() - lastInput;
            await new Promise((answer) => setTimeout(answer, 5));
            return idle;
          },
        },
      },
    });
    const steps = [click("Save"), { ...click("Save"), window_id: 21 }];
    expect(await call("computer_act", { app: "Notes", steps })).toMatchObject({ status: "ok" });
    expect(of("run_steps")).toHaveLength(4);
  });

  it("stays with a user who takes over in the middle of it", async () => {
    const { call, at, press } = user(safari, 5000, {
      tools: {
        run_steps: (args) => {
          if (args.foreground_fallback) {
            at.front = { pid: 100, windowId: 11 };
            press({ event: "button", windowId: 11, action: "takeover" });
          }
          return refused(args);
        },
      },
    });
    expect(await call("computer_act", { app: "Notes", steps: [click("Save")] })).toMatchObject({
      code: "user_took_over",
    });
    expect(at.restored).toEqual([]);
  });

  it("raises the user's window also when their app is in front again by itself", async () => {
    const { call, at } = user(safari, 5000, { tools: { run_steps: (args) => refused(args) } });
    await call("computer_act", { app: "Notes", steps: [click("Save")] });
    expect(at.restored).toEqual([safari]);
  });

  it("is left alone while the user is typing", async () => {
    const { call, of } = user(safari, 100, { tools: { run_steps: (args) => refused(args) } });
    expect(await call("computer_act", { app: "Notes", steps: [click("Save")] })).toMatchObject({
      status: "error",
      code: "user_active",
    });
    expect(of("run_steps")).toHaveLength(1);
  });

  it("does not pull back a user who went to another window meanwhile", async () => {
    const { call, at } = user(safari, 5000, {
      tools: {
        run_steps: (args) => {
          if (args.foreground_fallback) at.front = { pid: 200, windowId: 21 };
          return refused(args);
        },
      },
    });
    await call("computer_act", { app: "Notes", steps: [click("Save")] });
    expect(at.restored).toEqual([]);
  });
});

describe("an app that an agent works in", () => {
  /** The native app keeps apps back, and notes when. Its holds can be broken off. */
  function guarded(more: WorldOptions = {}) {
    const holds: Array<{ isOver: boolean }> = [];
    const made = user(safari, 5000, {
      ...more,
      engine: {
        ...more.engine,
        holds: {
          keepBack: async ({ appId, pid }) => {
            made.log.push(`keep back ${appId} ${pid}`);
            const hold = {
              isOver: false,
              end: async () => {
                hold.isOver = true;
                made.log.push(`let go ${pid}`);
              },
            };
            holds.push(hold);
            return hold;
          },
          letForward: async (holdsKeys) => {
            made.log.push(`let forward${holdsKeys ? " and hold keys" : ""}`);
            return { isOver: false, end: async () => void made.log.push("keep behind") };
          },
        },
      },
    });
    const happened = () => made.log.filter((entry) => /^(keep|keys|let|run_steps)/.test(entry));
    return { ...made, holds, happened };
  }
  const save = { app: "Notes", steps: [click("Save")] };
  const KEPT = "keep back com.apple.Notes 100";

  it("is kept behind the user's from before the first step until a while after the last", async () => {
    vi.useFakeTimers();
    const { call, happened } = guarded();
    await call("computer_act", save);
    await vi.advanceTimersByTimeAsync(HOLD_MS - 1000);
    await call("computer_act", save);
    await vi.advanceTimersByTimeAsync(HOLD_MS - 1000);
    expect(happened()).toEqual([KEPT, "run_steps", "run_steps"]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(happened()).toEqual([KEPT, "run_steps", "run_steps", "let go 100"]);
    vi.useRealTimers();
  });

  it("may come to the front until the user's window is back there", async () => {
    const { call, happened, log, at } = guarded({
      tools: {
        run_steps: (args) => {
          if (args.foreground_fallback) at.front = { pid: 100, windowId: 11 };
          return refused(args);
        },
      },
      engine: {
        foreground: {
          restore: async (front) => {
            at.front = front;
            log.push("keys for the user's window are still held");
          },
        },
      },
    });
    await call("computer_act", save);
    expect(happened()).toEqual([
      ...[KEPT, "run_steps", "let forward and hold keys", "run_steps"],
      ...["keys for the user's window are still held", "keep behind"],
    ]);
    // Where the front stays with the agent's window, what the user types is for that.
    log.length = 0;
    await call("computer_app", { app: "Notes", action: "focus" });
    expect(happened()).toEqual(["let forward", "keep behind"]);
  });

  it("waits for the next pause if a key came just before the user's keys were held back", async () => {
    let isFirst = true;
    const { call, happened, at } = guarded({
      tools: {
        run_steps: (args) => {
          if (args.foreground_fallback) at.front = { pid: 100, windowId: 11 };
          return refused(args);
        },
      },
      engine: {
        foreground: {
          // While Vixi asks which window they are in, they press a key.
          frontmost: async () => {
            if (isFirst && happened().includes("run_steps")) [at.idle, isFirst] = [5, false];
            return at.front;
          },
          wait: async () => {
            at.idle = 5000;
          },
        },
      },
    });
    await call("computer_act", save);
    expect(happened()).toEqual([
      ...[KEPT, "run_steps", "let forward and hold keys", "keep behind"],
      ...["let forward and hold keys", "run_steps", "keep behind"],
    ]);
  });

  it("is kept back again when the native app was started again", async () => {
    const { call, happened, holds } = guarded();
    await call("computer_act", save);
    holds[0]!.isOver = true;
    await call("computer_act", save);
    expect(happened()).toEqual([KEPT, "run_steps", KEPT, "run_steps"]);
  });

  it("is not kept back by a look at it", async () => {
    const { call, happened } = guarded();
    await call("computer_observe", { app: "Notes", screenshot: true });
    expect(happened()).toEqual([]);
  });
});

describe("another window of the app the user is in", () => {
  it("asks for a pause again for an app that has to come to the front on the way", async () => {
    const front = { pid: 100, windowId: 11 };
    const steps = [52, 11].map((window_id) => ({ ...click("Save"), window_id }));
    const act = async (comesBack: boolean) => {
      const made = user(safari, 2000, {
        tools: {
          run_steps: (args) => {
            if (args.window_id === 52) {
              if (comesBack) made.at.idle = 100;
              return answer({ steps: [] });
            }
            if (args.foreground_fallback) made.at.front = front;
            return refused(args);
          },
        },
      });
      return { ...made, outcome: await made.call("computer_act", { steps }) };
    };
    const typing = await act(true);
    expect(typing.outcome).toMatchObject({ code: "user_active" });
    expect(typing.at.front).toEqual(safari);
    const away = await act(false);
    expect(away.outcome.status).toBe("ok");
    expect(away.at.restored).toEqual([safari]);
  });

  const downloads = { app: "Safari", window_id: 52, steps: [click("Save")] };

  it("waits for a pause, because the user's keys would follow", async () => {
    const { call, of, at } = user(safari, 100);
    expect(await call("computer_act", downloads)).toMatchObject({ code: "user_active" });
    expect(of("run_steps")).toEqual([]);
    expect(at.waited).toBeGreaterThan(5000);
  });

  it("gives the user's window back afterwards", async () => {
    const { call, at } = user(safari, 2000, {
      tools: {
        run_steps: () => {
          at.front = { pid: 500, windowId: 52 };
          return answer({ steps: [] });
        },
      },
    });
    expect((await call("computer_act", downloads)).status).toBe("ok");
    expect(at.restored).toEqual([safari]);
  });

  it("is left as soon as the user is back, and the rest waits for their next pause", async () => {
    const steps = [click("Save"), { tool: "wait", ms: 1 }, click("Save"), click("Save")];
    const act = async (stays: boolean) => {
      const made = user(safari, 2000, {
        tools: {
          run_steps: () => {
            made.at.front = { pid: 500, windowId: 52 };
            // During the second click.
            if (made.of("run_steps").length === 2) made.at.idle = 100;
            return answer({ steps: [] });
          },
        },
        engine: {
          foreground: {
            wait: async (ms) => {
              made.log.push(`wait with ${made.at.front.windowId} in front`);
              if (!stays) made.at.idle += ms;
            },
          },
        },
      });
      return { ...made, outcome: await made.call("computer_act", { ...downloads, steps }) };
    };
    const paused = await act(false);
    expect(paused.outcome.status).toBe("ok");
    // Before the wait, when the user is back, and at the end.
    expect(paused.at.restored).toEqual([safari, safari, safari]);
    expect(paused.log).toContain("wait with 51 in front");
    expect(paused.log).not.toContain("wait with 52 in front");
    // One who goes on typing keeps the front, and the agent hears how far it got.
    const typing = await act(true);
    expect(typing.outcome).toMatchObject({
      code: "user_active",
      message: expect.stringMatching(/^step 3 \(click\) failed, 3 before it ran/),
    });
    expect(typing.at.front).toEqual(safari);
    expect(typing.of("run_steps")).toHaveLength(2);
  });

  it("is like any other window when nobody is there, or when it is the user's own", async () => {
    const away = user(safari, 60_000);
    expect((await away.call("computer_act", downloads)).status).toBe("ok");
    const own = user(safari, 100);
    expect((await own.call("computer_act", { ...downloads, window_id: 51 })).status).toBe("ok");
    expect([away.at.waited, own.at.waited]).toEqual([0, 0]);
  });
});
