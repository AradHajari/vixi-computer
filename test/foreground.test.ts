import { describe, expect, it } from "vitest";

import type { Front } from "../src/leases.ts";
import { answer, world, type WorldOptions } from "./helpers.ts";

const click = (name: string) => ({ tool: "click", args: { name } });
const refused = (args: Record<string, unknown>) =>
  args.foreground_fallback
    ? answer({ steps: [] })
    : answer({ failed_step: 0, steps: [{ ok: false, code: "background_unavailable" }] });

/** A user in front of `front`, last seen `idle` ms ago. */
function user(front: Front, idle: number, more: WorldOptions = {}) {
  const at = { front, idle, waited: 0, restored: [] as Front[] };
  const made = world({
    ...more,
    engine: {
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

describe("another window of the app the user is in", () => {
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

  it("is like any other window when nobody is there, or when it is the user's own", async () => {
    const away = user(safari, 60_000);
    expect((await away.call("computer_act", downloads)).status).toBe("ok");
    const own = user(safari, 100);
    expect((await own.call("computer_act", { ...downloads, window_id: 51 })).status).toBe("ok");
    expect([away.at.waited, own.at.waited]).toEqual([0, 0]);
  });
});
