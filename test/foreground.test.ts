import { describe, expect, it, vi } from "vitest";

import { HOLD_MS, UserActiveError, type Front } from "../src/leases.ts";
import { PenError } from "../src/pen.ts";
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
    expect(at.restored).not.toContainEqual(expect.objectContaining({ pid: safari.pid }));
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
  const save = { tool: "menu", path: ["File", "Save"] };
  const downloads = { app: "Safari", window_id: 52 };
  const act = (step: object) => ({ ...downloads, steps: [step] });

  it("refuses input when the front app cannot be identified", async () => {
    const makeKey = vi.fn();
    const { call, of, byHand } = user(safari, 5000, {
      engine: { makeKey, foreground: { frontmost: async () => undefined } },
    });
    for (const step of [save, click("Save"), { tool: "press", key: "a" }]) {
      expect(await call("computer_act", act(step))).toMatchObject({ code: "user_active" });
    }
    expect(makeKey).not.toHaveBeenCalled();
    expect(of("run_steps")).toEqual([]);
    expect(of("invoke_menu")).toEqual([]);
    expect(byHand).toEqual([]);
  });

  it.each([save, { tool: "press", key: "a" }, { tool: "type", text: "x" }])(
    "rechecks focus before $tool when the user changes windows during a password check",
    async (step) => {
      const focus = vi.fn(async () => {
        at.front = safari;
        return { password: false };
      });
      const { at, call, of, byHand } = user({ pid: 100, windowId: 11 }, 5000, {
        engine: { focus },
      });
      expect(await call("computer_act", act(step))).toMatchObject({ code: "user_active" });
      expect(focus).toHaveBeenCalled();
      expect(of("run_steps")).toEqual([]);
      expect(of("invoke_menu")).toEqual([]);
      expect(byHand).toEqual([]);
    },
  );

  it.each([100, 1500, 2500, 60000])(
    "keeps the keyboard in the user's window after %i ms idle",
    async (idle) => {
      const makeKey = vi.fn();
      const letForward = vi.fn();
      const { call, of, at } = user(safari, idle, {
        engine: { makeKey, foreground: { letForward } },
      });
      for (const step of [
        save,
        click("Save"),
        { tool: "press", key: "cmd+s" },
        { tool: "type", text: "hello" },
      ]) {
        expect(await call("computer_act", act(step))).toMatchObject({ code: "user_active" });
      }
      expect(makeKey).not.toHaveBeenCalled();
      expect(letForward).not.toHaveBeenCalled();
      expect(at.waited).toBe(0);
      expect(at.front).toEqual(safari);
      expect(of("invoke_menu")).toEqual([]);
      expect(of("run_steps")).toEqual([]);
      expect(of("bring_to_front")).toEqual([]);
    },
  );

  it("keeps reads available and resumes when the user switches apps", async () => {
    const { call, of, at } = user(safari, 100);
    expect((await call("computer_observe", downloads)).status).toBe("ok");
    expect((await call("computer_act", { window_id: 51, steps: [click("Save")] })).status).toBe(
      "ok",
    );
    at.front = { pid: 100, windowId: 11 };
    expect((await call("computer_act", act(save))).status).toBe("ok");
    expect(of("invoke_menu")).toMatchObject([{ delivery_mode: "background" }]);
    expect(at.restored).toEqual([]);
  });

  it("reports partial progress when a later step would displace the user's window", async () => {
    const { call, of } = user(safari, 2000);
    const steps = [11, 52].map((window_id) => ({ ...click("Save"), window_id }));
    expect(await call("computer_act", { steps })).toMatchObject({
      code: "user_active",
      message: expect.stringMatching(/^step 1 .*1 before it ran/),
    });
    expect(of("run_steps")).toHaveLength(1);
  });

  it("checks again after a driver starts up for a menu or a key", async () => {
    const notes = { pid: 100, windowId: 11 };
    const { drivers, call, of, at, byHand } = user(notes, 5000);
    const get = drivers.get;
    drivers.get = async (session) => {
      if (session !== "vixi") at.front = safari;
      return get(session);
    };
    expect(await call("computer_act", act(save))).toMatchObject({ code: "user_active" });
    expect(of("invoke_menu")).toEqual([]);

    at.front = notes;
    drivers.get = get;
    drivers.during = (work) => {
      at.front = safari;
      return work();
    };
    expect(await call("computer_act", act({ tool: "press", key: "a" }))).toMatchObject({
      code: "user_active",
    });
    expect(byHand).toEqual([]);
  });

  it("cancels a drawing if the user switches windows while the pen is starting", async () => {
    const { drivers, call, jobs, at } = user({ pid: 100, windowId: 11 }, 5000);
    await call("computer_observe", { ...downloads, screenshot: true });
    drivers.during = (work) => {
      at.front = safari;
      return work();
    };
    const draw = {
      tool: "draw",
      points: [
        [20, 20],
        [250, 300],
      ],
    };
    expect(await call("computer_act", act(draw))).toMatchObject({ code: "user_active" });
    expect(jobs).toEqual([]);
  });

  it("checks again after the cursor moves", async () => {
    const frontmost = vi
      .fn()
      .mockResolvedValueOnce({ pid: 100, windowId: 11 })
      .mockResolvedValue(safari);
    const { call, of } = user(safari, 2000, { engine: { foreground: { frontmost } } });
    expect(await call("computer_act", act(click("Save")))).toMatchObject({ code: "user_active" });
    expect(of("run_steps")).toEqual([]);
  });

  it("does not retry a slow menu in the foreground", async () => {
    const { call, of } = user(safari, 2000, {
      tools: {
        invoke_menu: () =>
          answer({ code: "background_unavailable" }, "background_unavailable", { isError: true }),
      },
    });
    expect((await call("computer_act", { app: "Notes", steps: [save] })).status).toBe("error");
    expect(of("invoke_menu")).toMatchObject([{ delivery_mode: "background" }]);
    expect(of("bring_to_front")).toEqual([]);
  });

  it("reports user_active with partial progress when native makeKey or pen refuses mid-click", async () => {
    let keyCalls = 0;
    const makeKey = vi.fn(async () => {
      if (++keyCalls === 2) throw new UserActiveError("another window of this app is in front");
    });
    const { call, of } = user({ pid: 200, windowId: 21 }, 2000, { engine: { makeKey } });
    const steps = [
      { tool: "type", text: "a", window_id: 11 },
      { tool: "type", text: "b", window_id: 52 },
    ];
    expect(await call("computer_act", { steps })).toMatchObject({
      code: "user_active",
      message: expect.stringMatching(/^step 1 .*1 before it ran/),
    });
    expect(of("run_steps")).toHaveLength(1);

    const { call: callPen } = user({ pid: 200, windowId: 21 }, 2000, {
      press: async () => {
        throw new PenError("user_active", "another window of this app is in front");
      },
    });
    expect(await callPen("computer_act", act({ tool: "press", key: "a" }))).toMatchObject({
      code: "user_active",
    });
  });

  it("disarms the driver's send-back when the user chooses a recently driven app, and cancels if they leave", async () => {
    vi.useFakeTimers();
    try {
      let events: { onChosen?: (front: Front) => void; onLeft?: (pid: number) => void } | undefined;
      let lastSignal: AbortSignal | undefined;
      const { call, of, at } = user(safari, 2000, {
        tools: {
          bring_to_front: (_args, options) => {
            lastSignal = options?.signal;
            return answer({});
          },
        },
        engine: {
          holds: {
            keepBack: async (_app, keepEvents) => {
              events = keepEvents;
              return { isOver: false, end: async () => undefined };
            },
            letForward: async () => ({ isOver: false, end: async () => undefined }),
          },
        },
      });
      await call("computer_act", { app: "Notes", steps: [click("Save")] });
      expect(of("bring_to_front")).toEqual([]);

      // User switched to another app: do not pull Notes forward.
      events?.onChosen?.({ pid: 100, windowId: 11 });
      await vi.advanceTimersByTimeAsync(0);
      expect(of("bring_to_front")).toEqual([]);

      // User chose Notes within the driver's send-back window: disarm it.
      at.front = { pid: 100, windowId: 11 };
      await vi.advanceTimersByTimeAsync(200);
      events?.onChosen?.({ pid: 100, windowId: 11 });
      await vi.advanceTimersByTimeAsync(0);
      expect(of("bring_to_front")).toEqual([{ pid: 100, window_id: 11, session: "vixi" }]);
      expect(lastSignal?.aborted).toBe(false);

      // If the user leaves Notes immediately while a disarm call is in flight, abort it.
      await vi.advanceTimersByTimeAsync(200);
      let releaseSlow!: () => void;
      const slow = new Promise<void>((resolve) => {
        releaseSlow = resolve;
      });
      at.front = { pid: 100, windowId: 11 };
      const { call: callSlow, at: atSlow } = user({ pid: 100, windowId: 11 }, 2000, {
        tools: {
          bring_to_front: async (_args, options) => {
            lastSignal = options?.signal;
            await slow;
            return answer({});
          },
        },
        engine: {
          holds: {
            keepBack: async (_app, keepEvents) => {
              events = keepEvents;
              return { isOver: false, end: async () => undefined };
            },
            letForward: async () => ({ isOver: false, end: async () => undefined }),
          },
        },
      });
      atSlow.front = safari;
      await callSlow("computer_act", { app: "Notes", steps: [click("Save")] });
      atSlow.front = { pid: 100, windowId: 11 };
      events?.onChosen?.({ pid: 100, windowId: 11 });
      await vi.advanceTimersByTimeAsync(0);
      expect(lastSignal?.aborted).toBe(false);
      events?.onLeft?.(100);
      expect(lastSignal?.aborted).toBe(true);
      releaseSlow();

      // User switched to another window of the same app before bring_to_front sent: do not raise W1 over W2.
      at.front = { pid: 100, windowId: 12 };
      await vi.advanceTimersByTimeAsync(200);
      events?.onChosen?.({ pid: 100, windowId: 11 });
      await vi.advanceTimersByTimeAsync(0);
      expect(of("bring_to_front")).toHaveLength(1);

      // After the driver's window has expired, no extra bring_to_front is sent.
      at.front = { pid: 100, windowId: 11 };
      await vi.advanceTimersByTimeAsync(6000);
      events?.onChosen?.({ pid: 100, windowId: 11 });
      await vi.advanceTimersByTimeAsync(0);
      expect(of("bring_to_front")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
