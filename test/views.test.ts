// Which windows the live preview may show, and when a picture of one has to be thrown away.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Camera } from "../src/views.ts";
import { answer, settle, world, type WorldOptions } from "./helpers.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const press = (action: "takeover" | "handback" | "handoff_continue") =>
  ({ event: "button", windowId: 11, action }) as const;

function desktop(options: WorldOptions = {}) {
  let title = "Groceries";
  let picture = "one";
  let during = async () => {};
  const camera = vi.fn<Camera>(async ({ hash }) => {
    const shot = { title, hash: picture, sharp: false };
    await during();
    return hash === shot.hash ? shot : { ...shot, mime: "image/jpeg", data: picture };
  });
  const made = world({ ...options, engine: { ...options.engine, camera } });
  const { views } = made.engine;
  const list = (threadId = "t1") => views.list(threadId);
  return {
    ...made,
    camera,
    list,
    look: (id = list()[0]!.id, threadId = "t1") => views.look(threadId, id, undefined, 0),
    set: (next: { title?: string; picture?: string; during?: () => Promise<void> }) => {
      title = next.title ?? title;
      picture = next.picture ?? picture;
      during = next.during ?? during;
    },
  };
}

describe("the windows of an agent's live preview", () => {
  it("are those it works in, the latest known by its time, and nobody else's", async () => {
    const { call, list, look } = desktop();
    expect(list()).toEqual([]);
    await call("computer_observe", { app: "Notes" });
    await vi.advanceTimersByTimeAsync(10);
    await call("computer_observe", { app: "Calculator" });
    const [notes, calculator] = list();
    expect([notes, calculator]).toMatchObject([
      { title: "Groceries", kind: "window", state: "live" },
      { title: "Calculator", state: "live" },
    ]);
    expect(calculator!.at).toBeGreaterThan(notes!.at);
    expect(await look(notes!.id)).toEqual({
      state: "live",
      hash: "one",
      sharp: false,
      picture: { mime: "image/jpeg", data: "one" },
    });
    expect(list("t2")).toEqual([]);
    expect(await look(notes!.id, "t2")).toEqual({ state: "gone" });
    await call("computer_session", { action: "stop" });
    expect(list()).toEqual([]);
    expect(await look(notes!.id)).toEqual({ state: "gone" });
  });

  it("have no picture and keep their name while the user has them", async () => {
    const { call, list, look, set, camera, press: event } = desktop();
    await call("computer_observe", { app: "Notes" });
    const { id } = list()[0]!;
    await look(id);
    event(press("takeover"));
    set({ title: "My diary" });
    camera.mockClear();
    expect(list()).toMatchObject([{ title: "Groceries", state: "held" }]);
    expect(await look(id)).toEqual({ state: "held" });
    expect(camera).not.toHaveBeenCalled();
    event(press("handback"));
    expect(await look(id)).toMatchObject({ state: "live" });
  });

  it("have no picture during a handoff", async () => {
    const { call, look, press: event } = desktop();
    const handoff = call("computer_handoff", { window_id: 11, message: "Sign in" });
    await settle();
    expect(await look()).toEqual({ state: "held" });
    event(press("handoff_continue"));
    await handoff;
    expect(await look()).toMatchObject({ state: "live" });
  });

  it("throw away a picture that was being made when the user had the window", async () => {
    const { call, look, set, press: event } = desktop();
    await call("computer_observe", { app: "Notes" });
    await look();
    set({
      during: async () => {
        event(press("takeover"));
        event(press("handback"));
      },
    });
    expect(await look()).toEqual({ state: "busy" });
  });
});

describe("a private file in one", () => {
  it("is not shown when the title says so, and not named", async () => {
    const { call, look, list, set } = desktop();
    await call("computer_observe", { app: "Notes" });
    await look();
    set({ title: ".env — site" });
    expect(await look()).toEqual({ state: "private" });
    expect(list()).toMatchObject([{ title: "Groceries" }]);
  });

  it("is looked for in the window under each new title, before its picture is shown", async () => {
    let file = "";
    const { call, look, set, of } = desktop({
      tools: {
        get_window_state: () =>
          answer({
            window_title: "Project",
            elements: [{ role: "AXTab", label: file || "plan.txt", selected: true }],
            observations: [{ role: "AXStaticText", value: "text" }],
          }),
      },
    });
    await call("computer_observe", { app: "Notes" });
    expect(await look()).toMatchObject({ state: "live" });
    const { length } = of("get_window_state");
    set({ picture: "two" });
    expect(await look()).toMatchObject({ state: "live", hash: "two" });
    // A title that only counts is the same one.
    set({ title: "⠋ Groceries 12%" });
    expect(await look()).toMatchObject({ state: "live" });
    expect(of("get_window_state")).toHaveLength(length);
    file = "credentials.json";
    set({ title: "Project" });
    expect(await look()).toEqual({ state: "private" });
    file = "";
    expect(await look()).toMatchObject({ state: "live" });
  });

  it("is looked for again while the window is watched under the same title", async () => {
    let file = "";
    const { call, look } = desktop({
      tools: {
        get_window_state: () =>
          answer({
            elements: [{ role: "AXTab", label: file || "plan.txt", selected: true }],
            observations: [{ role: "AXStaticText", value: "text" }],
          }),
      },
    });
    await call("computer_observe", { app: "Notes" });
    await look();
    file = "credentials.json";
    await vi.advanceTimersByTimeAsync(6000);
    await look();
    await settle();
    expect(await look()).toEqual({ state: "private" });
  });

  it("an app that is never shown has none, whatever its title", async () => {
    const { call, list, look, consent, camera } = desktop();
    const ask = await call("computer_observe", { window_id: 31 });
    if (ask.status === "consent_required") {
      consent.respond(ask.requestId, "once");
      await call("computer_observe", { window_id: 31 });
    }
    for (const { id, state } of list()) {
      expect(state).toBe("private");
      expect(await look(id)).toEqual({ state: "private" });
    }
    expect(camera).not.toHaveBeenCalled();
  });
});
