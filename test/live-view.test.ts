import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { answer, png, settle, world } from "./helpers.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

function finder(closeOnScroll = false) {
  let pid = 201;
  let locked = false;
  let selection = "plan.txt";
  let unreadable = false;
  let sequence = 0;
  const frame = vi.fn();
  const ended = vi.fn();
  const desktop = world({
    engine: {
      isLocked: async () => locked,
      foreground: { frontmost: async () => ({ pid: 600, windowId: 21 }) },
    },
    tools: {
      list_apps: () => answer({ apps: [{ pid, name: "Finder", bundle_id: "com.apple.finder" }] }),
      list_windows: () => answer({ windows: [{ window_id: 7, pid, title: "Project" }] }),
      get_window_state: ({ include_screenshot }) => {
        if (closeOnScroll && selection !== "plan.txt")
          return answer({}, "window_id_not_found", { isError: true });
        return answer(
          {
            window_title: "Project",
            elements: [],
            observations: [{ role: "AXStaticText", value: selection }],
            ...(unreadable ? { degraded: true, degraded_reason: "ax_window_unresolved" } : {}),
          },
          "",
          include_screenshot
            ? { image: { mime: "image/png", data: png(100, 100, sequence++) } }
            : {},
        );
      },
      run_steps: () => {
        selection = "credentials.json";
        return answer({ steps: [] });
      },
    },
  });
  return {
    ...desktop,
    frame,
    ended,
    watch: () => desktop.engine.stream.subscribe(7, { frame, ended }),
    change: {
      preview: () => (selection = "credentials.json"),
      owner: () => pid++,
      lock: () => (locked = true),
      unreadable: () => (unreadable = true),
      reopened: () => {
        desktop.press({ event: "window_closed", windowId: 7 });
      },
      stop: () => desktop.press({ event: "button", windowId: 7, action: "stop" }),
      takeover: () => desktop.press({ event: "button", windowId: 7, action: "takeover" }),
    },
  };
}

describe("live view of a folder whose title never changes", () => {
  it.each(["preview", "owner", "lock", "unreadable", "stop", "takeover", "reopened"] as const)(
    "ends the stream before sending another frame after %s",
    async (event) => {
      const { call, watch, change, frame, ended, engine } = finder();
      expect((await call("computer_observe", { window_id: 7 })).status).toBe("ok");
      watch();
      await settle();
      expect(frame).toHaveBeenCalledOnce();
      change[event]();
      await vi.advanceTimersByTimeAsync(500);
      expect(ended).toHaveBeenCalledOnce();
      expect(frame).toHaveBeenCalledOnce();
      expect(engine.stream.activeWindows).toEqual([]);
    },
  );

  it("does not show the window while the user completes a handoff", async () => {
    const { call, watch, frame, ended, press } = finder();
    const pending = call("computer_handoff", { window_id: 7, message: "Continue when ready" });
    await settle();
    watch();
    await settle();
    expect(frame).not.toHaveBeenCalled();
    expect(ended).toHaveBeenCalledOnce();
    press({ event: "button", windowId: 7, action: "handoff_continue" });
    expect(await pending).toMatchObject({ status: "ok", result: { continued: true } });
  });

  it.each(["private", "closed"])(
    "reports progress if the window becomes %s between steps",
    async (state) => {
      vi.setTimerTickMode("nextTimerAsync");
      const { call, of, consent } = finder(state === "closed");
      const audit = vi.spyOn(consent, "audit");
      const steps = [
        { tool: "scroll", direction: "down", amount: 1 },
        { tool: "press", key: "cmd+i" },
      ];
      expect(await call("computer_act", { window_id: 7, steps })).toMatchObject({
        status: state === "closed" ? "not_found" : "blocked",
        message: expect.stringContaining("Step 0 (scroll) ran"),
      });
      expect(audit).toHaveBeenCalledWith(
        expect.objectContaining({ type: "act", lastAction: 0, ok: false }),
      );
      expect(of("run_steps")).toHaveLength(1);
    },
  );

  it.each(["list_apps", "list_windows"])(
    "does not use a malformed %s reply as an empty desktop",
    async (method) => {
      const { call, consent, of } = world({ tools: { [method]: () => answer({}) } });
      const args = { full_screen: true };
      const ask = await call("computer_observe", args);
      if (ask.status !== "consent_required") throw new Error("expected a question");
      consent.respond(ask.requestId, "once");
      expect(await call("computer_observe", args)).toMatchObject({ code: "driver_error" });
      expect(of("get_desktop_state")).toHaveLength(0);
    },
  );

  it("refuses a full screen capture or action when a file preview cannot be checked", async () => {
    const { call, of, change, consent } = finder();
    const args = { full_screen: true };
    const ask = await call("computer_observe", args);
    if (ask.status !== "consent_required") throw new Error("expected a question");
    consent.respond(ask.requestId, "once");
    change.unreadable();
    expect(await call("computer_observe", args)).toMatchObject({ code: "driver_error" });
    expect(
      await call("computer_act", { window_id: 7, steps: [{ tool: "press", key: "cmd+i" }] }),
    ).toMatchObject({ code: "driver_error" });
    expect(of("get_desktop_state")).toHaveLength(0);
    expect(of("run_steps")).toHaveLength(0);
  });

  it("checks the document in the automatic picture even if the initial outline was blank", async () => {
    const { call } = world({
      tools: {
        get_window_state: ({ include_screenshot }) =>
          include_screenshot
            ? answer({ document: "file:///sample/credentials.json" }, "", {
                image: { mime: "image/png", data: png(10, 10) },
              })
            : answer({ elements: [] }),
      },
    });
    const reply = await call("computer_observe", { window_id: 11 });
    expect(reply.status).toBe("blocked");
    expect(JSON.stringify(reply)).not.toContain(png(10, 10));
  });
});
