import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { IDLE_MS, RELEASE_MS, STOP_MS, TAKEOVER_MS, WindowControl } from "../src/control.ts";
import { noOverlay } from "../src/overlay.ts";
import { answer, result, settle, world } from "./helpers.ts";

type Call = Parameters<WindowControl["leave"]>[1];
const notes = { windowId: 11, pid: 1, appId: "com.apple.Notes", name: "Notes" };
const save = { app: "Notes", steps: [{ tool: "click", name: "Save" }] };
const two = { app: "Notes", steps: [...save.steps, ...save.steps] };
const button = (action: "stop" | "takeover" | "handback" | "dismiss" | "handoff_continue") =>
  ({ event: "button", windowId: 11, action }) as const;

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("the bar's buttons", () => {
  it("Stop ends the call before its next step and refuses the next ones for two minutes", async () => {
    const { call, of, press, log } = world({ glideMs: 300 });
    const acting = call("computer_act", two);
    await vi.advanceTimersByTimeAsync(400);
    press(button("stop"));
    await settle();
    expect(await acting).toMatchObject({ status: "error", code: "user_stopped" });
    expect(of("run_steps")).toHaveLength(1);
    expect(log.at(-1)).toBe("set 11 stopped");
    expect(await call("computer_observe", { app: "Notes" })).toMatchObject({
      code: "user_stopped",
    });
    expect((await call("computer_observe", { app: "Calculator" })).status).toBe("ok");
    await vi.advanceTimersByTimeAsync(STOP_MS);
    expect((await call("computer_observe", { app: "Notes" })).status).toBe("ok");
  });

  it("Stop reaches a call that is waiting on the driver", async () => {
    const { call, press } = world({
      tools: {
        run_steps: (_, options) =>
          new Promise((_resolve, reject) =>
            options!.signal!.addEventListener("abort", () => reject(new Error("aborted"))),
          ),
      },
    });
    const acting = call("computer_act", save);
    await settle();
    press(button("stop"));
    await settle();
    expect(await acting).toMatchObject({ code: "user_stopped" });
  });

  it("Take over brings the window to the user and holds the agent off until Hand back", async () => {
    const { call, press, of, log } = world();
    await call("computer_act", save);
    press(button("takeover"));
    await settle();
    expect(of("bring_to_front")).toMatchObject([{ pid: 100, window_id: 11 }]);
    await vi.advanceTimersByTimeAsync(TAKEOVER_MS - 1000);
    expect(await call("computer_act", save)).toMatchObject({ code: "user_took_over" });
    press(button("handback"));
    expect(log.at(-1)).toBe("set 11 active");
    expect((await call("computer_act", save)).status).toBe("ok");
  });

  it("Stop also keeps the agent from quitting or killing the app", async () => {
    const { call, press, of } = world();
    await call("computer_act", save);
    press(button("stop"));
    for (const action of ["focus", "quit", "kill"]) {
      expect(await call("computer_app", { app: "Notes", action })).toMatchObject({
        code: "user_stopped",
      });
    }
    expect(of("hotkey")).toEqual([]);
  });

  it("Stop outlasts the agent letting go of its session", async () => {
    const { call, press } = world();
    await call("computer_act", save);
    press(button("stop"));
    await call("computer_session", { action: "release" });
    expect(await call("computer_act", save)).toMatchObject({ code: "user_stopped" });
    press(button("dismiss"));
    expect((await call("computer_act", save)).status).toBe("ok");
  });
});

describe("the outline", () => {
  it("rests after 15 s, goes after 90, and wakes with the next call", async () => {
    const { call, log } = world();
    await call("computer_act", save);
    const states = () => log.filter((entry) => /^(set|remove)/.test(entry));
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(states()).toEqual(["set 11 active", "set 11 idle"]);
    await call("computer_act", save);
    await vi.advanceTimersByTimeAsync(RELEASE_MS);
    expect(states().slice(2)).toEqual(["set 11 active", "set 11 idle", "remove 11"]);
  });

  it("stays while another agent works in the window", async () => {
    let finish = () => {};
    const slow = new Promise<void>((resolve) => (finish = resolve));
    const { call, log } = world({
      tools: {
        get_window_state: async ({ session }) => {
          if (session === "a") await slow;
          return answer({ snapshot_id: "s1" });
        },
      },
    });
    const reading = call("computer_observe", { app: "Notes" }, { threadId: "a" });
    await settle();
    await call("computer_observe", { app: "Notes" }, { threadId: "b" });
    await call("computer_session", { action: "release" }, { threadId: "b" });
    expect(log).not.toContain("remove 11");
    finish();
    await reading;
    await call("computer_session", { action: "release" }, { threadId: "a" });
    expect(log.at(-1)).toBe("remove 11");
  });

  it("stays for a call that began after the agent let go during another one", async () => {
    const control = new WindowControl({ ...noOverlay, remove: () => log.push("remove") });
    const log: string[] = [];
    const call = (): Call => ({ caller: { threadId: "a" }, startedAt: 0 });
    const [one, two] = [call(), call()];
    control.enter(notes, one);
    control.releaseThread("a");
    control.enter(notes, two);
    control.leave(11, one);
    await vi.advanceTimersByTimeAsync(RELEASE_MS);
    expect(log).toEqual(["remove"]);
    control.leave(11, two);
    await vi.advanceTimersByTimeAsync(RELEASE_MS);
    expect(log).toEqual(["remove", "remove"]);
  });

  it("is another one when macOS gives its number to another app", () => {
    const log: string[] = [];
    const control = new WindowControl({ ...noOverlay, remove: () => log.push("remove") });
    const call: Call = { caller: { threadId: "a" }, startedAt: 0 };
    control.enter(notes, call);
    control.take(11, "takeover");
    control.enter({ ...notes, pid: 7 }, call);
    expect(log).toEqual(["remove"]);
    expect(control.refusal(11)).toBeUndefined();
    expect(control.usedBy("a")).toMatchObject([{ windowId: 11, pid: 7 }]);
  });

  it("is no longer that of an agent that has long left it to another", async () => {
    const control = new WindowControl(noOverlay);
    const [a, b] = ["a", "b"].map((threadId): Call => ({ caller: { threadId }, startedAt: 5 })) as [
      Call,
      Call,
    ];
    control.enter(notes, a);
    control.enter(notes, b);
    control.leave(11, a);
    expect(control.usedBy("a")).toEqual([{ windowId: 11, pid: 1, at: 5 }]);
    await vi.advanceTimersByTimeAsync(RELEASE_MS + 1);
    expect(control.usedBy("a")).toEqual([]);
    expect(control.usedBy("b")).toHaveLength(1);
  });

  it("goes to rest when the agent at work lets go and another one was there before", async () => {
    const states: string[] = [];
    const control = new WindowControl({ ...noOverlay, set: (_, state) => states.push(state) });
    const [a, b] = ["a", "b"].map((threadId): Call => ({ caller: { threadId }, startedAt: 0 })) as [
      Call,
      Call,
    ];
    control.enter(notes, b);
    control.leave(11, b);
    control.enter(notes, a);
    control.releaseThread("a");
    control.leave(11, a);
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(states.at(-1)).toBe("idle");
  });

  it("ends what waits to be done to an app when the user presses Stop on a window of it", async () => {
    const { call, press, of } = world();
    await call("computer_act", save);
    const focusing = call("computer_app", { app: "Notes", action: "focus" });
    await settle();
    press(button("stop"));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await focusing).toMatchObject({ code: "user_stopped" });
    expect(of("bring_to_front")).toEqual([]);
  });

  it("comes back in the state it had when the overlay dies", async () => {
    const { call, log, press } = world();
    await call("computer_act", save);
    press(button("stop"));
    press({ event: "disconnected" });
    expect(log.at(-1)).toBe("set 11 stopped");
  });

  it("forgets a window that closed", async () => {
    const { call, press } = world();
    await call("computer_observe", { app: "Notes" });
    press(button("stop"));
    press({ event: "window_closed", windowId: 11 });
    const byPixel = { app: "Notes", steps: [{ tool: "click", x: 1, y: 1 }] };
    expect(await call("computer_act", byPixel)).toMatchObject({ code: "stale_observation" });
  });
});

describe("handoff", () => {
  const message = "Sign in, then press Continue.";

  it("waits for Continue, on the window the agent last used", async () => {
    const { call, press, log } = world();
    await call("computer_act", save);
    const waiting = call("computer_handoff", { message });
    await settle();
    expect(log.at(-1)).toBe(`banner ${message}`);
    press(button("handoff_continue"));
    expect(result(await waiting)).toEqual({ continued: true });
    expect(log.at(-1)).toBe("banner off");
  });

  it("has its banner again when the overlay dies", async () => {
    const { call, press, log } = world();
    await call("computer_act", save);
    const waiting = call("computer_handoff", { message });
    await settle();
    log.length = 0;
    press({ event: "disconnected" });
    expect(log.map((line) => line.split(" ")[0])).toEqual(["set", "banner"]);
    expect(log.at(-1)).toBe(`banner ${message}`);
    press(button("handoff_continue"));
    await waiting;
    log.length = 0;
    press({ event: "disconnected" });
    expect(log.join()).not.toContain("banner");
  });

  it("gives up after its time, and is refused twice on one window", async () => {
    const { call } = world();
    const waiting = call("computer_handoff", { app: "Notes", message, timeout_ms: 5000 });
    await settle();
    expect((await call("computer_handoff", { app: "Notes", message })).status).toBe("error");
    await vi.advanceTimersByTimeAsync(5000);
    expect(result(await waiting)).toEqual({ continued: false, timed_out: true });
  });

  it.each([500, 3001, 60_000])("keeps focus during a handoff after %i ms idle", async (idle) => {
    const { call, of, press, log } = world({
      engine: {
        foreground: {
          idleMs: async () => idle,
          frontmost: async () => ({ pid: 100, windowId: 12 }),
        },
      },
    });
    const waiting = call("computer_handoff", { window_id: 11, message });
    await settle();
    expect(log.at(-1)).toBe(`banner ${message}`);
    expect(of("bring_to_front")).toEqual([]);
    press(button("handoff_continue"));
    expect(result(await waiting)).toEqual({ continued: true });
  });

  it("ends when the window closes", async () => {
    const { call, press } = world();
    const waiting = call("computer_handoff", { app: "Notes", message });
    await settle();
    press({ event: "window_closed", windowId: 11 });
    expect(result(await waiting)).toEqual({ continued: false, window_closed: true });
  });

  it("tells the agent to ask in the chat when there is no window or overlay to show it on", async () => {
    const asked = { status: "handoff", message };
    expect(await world().call("computer_handoff", { message })).toEqual(asked);
    const { call } = world({ engine: { overlay: noOverlay } });
    expect(await call("computer_handoff", { app: "Notes", message })).toEqual(asked);
  });

  it("needs the same permission as any other use of a window", async () => {
    const { call } = world();
    expect(await call("computer_handoff", { app: "Terminal", message })).toMatchObject({
      reason: "protected_app",
    });
  });
});
