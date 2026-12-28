// Which windows the live preview may show, and when a picture of one has to be thrown away.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Floats, floatFor } from "../src/float.ts";
import type { Front } from "../src/leases.ts";
import { noOverlay } from "../src/overlay.ts";
import { PenError } from "../src/pen.ts";
import { type Look, PreviewSession } from "../src/preview/session.ts";
import type { Camera } from "../src/views.ts";
import { answer, ELEMENTS, png, settle, tempDir, world, type WorldOptions } from "./helpers.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const press = (action: "takeover" | "handback" | "handoff_continue") =>
  ({ event: "button", windowId: 11, action }) as const;

function desktop(options: WorldOptions = {}) {
  let title = "Groceries";
  let document: string | undefined = "";
  let picture = "one";
  let during = async () => {};
  let isLocked = false;
  let isBusy = false;
  const camera = vi.fn<Camera>(async ({ hash }) => {
    const about = { title, ...(document === undefined ? {} : { document }) };
    const shot = { ...about, hash: picture, sharp: false };
    await during();
    if (isLocked) return { locked: true };
    if (isBusy) return {};
    return hash === shot.hash ? shot : { ...shot, mime: "image/jpeg", data: picture };
  });
  const made = world({ ...options, engine: { ...options.engine, camera } });
  const { views } = made.engine;
  const list = (threadId = "t1") => views.list(threadId).views;
  return {
    ...made,
    views,
    camera,
    list,
    /** `hash`: of the picture that is known, from `era`. */
    look: async (
      id = list()[0]!.id,
      threadId = "t1",
      hash?: string,
      era = views.eraOf(id),
    ): Promise<Look> => {
      const seen = hash === undefined ? undefined : { hash: `${era}.${hash}`, sharp: false };
      const look = await views.look(threadId, id, { ms: 0, px: 800, seen });
      return look.state === "live" ? { ...look, hash: look.hash.split(".").at(-1)! } : look;
    },
    set: (next: {
      title?: string;
      document?: string | undefined;
      picture?: string;
      during?: () => Promise<void>;
      isLocked?: boolean;
      isBusy?: boolean;
    }) => {
      isLocked = next.isLocked ?? isLocked;
      isBusy = next.isBusy ?? isBusy;
      title = next.title ?? title;
      if ("document" in next) ({ document } = next);
      picture = next.picture ?? picture;
      during = next.during ?? during;
    },
  };
}

describe("the windows of an agent's live preview", () => {
  it("are those it works in, the latest known by its time, and nobody else's", async () => {
    const { call, list, look, views } = desktop();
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
      picture: { mime: "image/jpeg", data: "one", era: views.eraOf(notes!.id) },
      doing: "Reading the window",
    });
    // For as long as it can be read, not for as long as nothing else happens.
    await vi.advanceTimersByTimeAsync(2000);
    expect(await look(notes!.id)).not.toHaveProperty("doing");
    expect(list("t2")).toEqual([]);
    // Only of a closed window may whoever has its last picture keep it.
    expect(await look(notes!.id, "t2")).toEqual({ state: "busy" });
    await call("computer_session", { action: "stop" });
    expect(list()).toEqual([]);
    expect(await look(notes!.id)).toEqual({ state: "busy" });
  });

  it("uses native focus on Windows for Take over and opening the preview", async () => {
    const order: string[] = [];
    const restore = vi.fn(async () => void order.push("raise"));
    const frontmost = async () => ({ pid: order.includes("raise") ? 100 : 500 });
    const letForward = async (holdsKeys: boolean) => {
      order.push(`let forward ${holdsKeys}`);
      return { end: async () => void order.push("keep behind") };
    };
    const foreground = { restore, frontmost, letForward };
    const w = desktop({ engine: { platform: "win32", foreground } });
    await w.call("computer_observe", { app: "Notes" });
    const { id } = w.list()[0]!;
    expect(w.views.show("another chat", id)).toBe(false);
    expect(restore).not.toHaveBeenCalled();
    expect(w.views.show("t1", id)).toBe(true);
    await settle();
    // Its app is one that is kept behind the user's.
    expect(order).toEqual(["let forward false", "raise", "keep behind"]);
    w.press(press("takeover"));
    await settle();
    expect(restore).toHaveBeenCalledTimes(2);
    expect(restore).toHaveBeenCalledWith(expect.objectContaining({ pid: 100, windowId: 11 }));
    expect(w.of("bring_to_front")).toEqual([]);
    restore.mockRejectedValue(new Error("could not bring window to front"));
    expect(w.views.show("t1", id)).toBe(true);
    await settle();
    expect(w.of("bring_to_front")).toMatchObject([{ pid: 100, window_id: 11 }]);
  });

  it("come to the front of a Mac as soon as their app does, or as the driver brings them if they are minimized", async () => {
    const order: string[] = [];
    const seen = { layer: 0, bounds: { x: 0, y: 0, width: 600, height: 400 }, title: "Groceries" };
    const other = { ...seen, window_id: 21, pid: 200, space_ids: [1] };
    let notes = { ...seen, window_id: 11, pid: 100, space_ids: [1], is_on_screen: true };
    const foreground = {
      restore: async () => void order.push("window"),
      frontmost: async () => ({ pid: order.includes("app") ? 100 : 500 }),
      letForward: async () => ({ end: async () => void order.push("keep behind") }),
    };
    const tools = {
      list_windows: () => answer({ windows: [notes, other] }),
      bring_to_front: async () => {
        order.push("app");
        await new Promise((done) => setTimeout(done, 1000));
        order.push("driver");
        return answer({});
      },
    };
    const w = desktop({ tools, engine: { platform: "darwin", foreground } });
    await w.call("computer_observe", { app: "Notes" });
    w.press(press("takeover"));
    await vi.advanceTimersByTimeAsync(50);
    expect(order).toEqual(["app", "window"]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(order.splice(0)).toEqual(["app", "window", "driver", "keep behind"]);
    notes = { ...notes, space_ids: [], is_on_screen: false };
    w.press(press("takeover"));
    await vi.advanceTimersByTimeAsync(1100);
    expect(order).toEqual(["app", "driver", "keep behind"]);
  });

  it("come to the front only if they are still the same, and the guard is always back soon", async () => {
    const seen = { layer: 0, bounds: { x: 0, y: 0, width: 600, height: 400 }, space_ids: [1] };
    const notes = { ...seen, window_id: 11, pid: 100, title: "Groceries" };
    const other = { ...seen, window_id: 21, pid: 200, title: "Calculator" };
    const order: string[] = [];
    let windows = [notes, other];
    let isSlow = false;
    const inTime = async () =>
      void (isSlow && (await new Promise((done) => setTimeout(done, 4000))));
    let onForward = (): unknown => order.push("let forward");
    const foreground = {
      restore: async (front: Front) => void order.push(`window ${front.windowId} ${front.only}`),
      frontmost: async () => ({ pid: 100 }),
      letForward: async () => {
        onForward();
        return { end: async () => void order.push("keep behind") };
      },
    };
    const tools = {
      list_windows: () => inTime().then(() => answer({ windows })),
      bring_to_front: () => (order.push("app"), inTime().then(() => answer({}))),
    };
    const w = desktop({ tools, engine: { platform: "darwin", foreground } });
    await w.call("computer_observe", { app: "Notes" });
    // Closed and opened again while the list is made: it is not the one the user meant.
    w.press(press("takeover"));
    w.press({ event: "window_closed", windowId: 11 });
    await vi.advanceTimersByTimeAsync(4000);
    expect(order).toEqual([]);
    await w.call("computer_observe", { app: "Notes" });
    w.press(press("takeover"));
    await vi.advanceTimersByTimeAsync(100);
    expect(order.splice(0)).toEqual(["let forward", "app", "window 11 true", "keep behind"]);
    isSlow = true;
    w.press(press("takeover"));
    await vi.advanceTimersByTimeAsync(900);
    expect(order).toEqual([]);
    await vi.advanceTimersByTimeAsync(3200);
    expect(order.splice(0)).toEqual(["let forward", "app", "window 11 true", "keep behind"]);
    isSlow = false;
    // It is closed while the guard lets its app forward.
    onForward = () => w.press({ event: "window_closed", windowId: 11 });
    w.press(press("takeover"));
    await vi.advanceTimersByTimeAsync(4000);
    expect(order.splice(0)).toEqual(["keep behind"]);
    // Its app has closed it, or another app has its number now.
    for (const now of [[other], [{ ...notes, pid: 300 }, other]]) {
      windows = [notes, other];
      await w.call("computer_list");
      windows = now;
      w.press(press("takeover"));
      await vi.advanceTimersByTimeAsync(4000);
      expect(order).toEqual([]);
    }
  });

  it("stay while the user has minimized them, and go when they are closed", async () => {
    // macOS has a minimized window on no Space, and so it has one that its app has closed and kept.
    const seen = { layer: 0, bounds: { x: 0, y: 0, width: 600, height: 400 }, space_ids: [1] };
    const other = { ...seen, window_id: 21, pid: 200, title: "Calculator" };
    let notes = { ...seen, window_id: 11, pid: 100, title: "Groceries", is_on_screen: true };
    const w = desktop({
      tools: { list_windows: () => answer({ windows: [notes, other].filter((one) => one.pid) }) },
    });
    await w.call("computer_observe", { app: "Notes" });
    const { id } = w.list()[0]!;
    notes = { ...notes, is_on_screen: false, space_ids: [] };
    for (let listings = 0; listings < 2; listings++) {
      const listed = await w.call("computer_list");
      expect(JSON.stringify(listed)).not.toContain("Groceries");
      expect(w.list()).toMatchObject([{ id, title: "Groceries", state: "live" }]);
      expect(await w.look(id)).toMatchObject({ state: "live" });
    }
    expect(w.views.show("t1", id)).toBe(true);
    await vi.advanceTimersByTimeAsync(1500);
    expect(w.of("bring_to_front")).toMatchObject([{ pid: 100, window_id: 11 }]);
    w.press({ event: "window_closed", windowId: 11 });
    expect(w.list()).toEqual([]);
    expect(await w.look(id)).toEqual({ state: "gone" });
  });

  it("are not taken for the same ones when their app opens them again", async () => {
    // One that was only minimized looks the same to Vixi: a closed one may come back with something else, under its number.
    const byPixel = { window_id: 11, steps: [{ tool: "click", x: 200, y: 200 }] };
    for (const isClosed of [false, true]) {
      const seen = { layer: 0, bounds: { x: 0, y: 0, width: 600, height: 400 }, space_ids: [1] };
      const other = { ...seen, window_id: 21, pid: 200, title: "Calculator" };
      let notes = { ...seen, window_id: 11, pid: 100, title: "Groceries", is_on_screen: true };
      const w = desktop({ tools: { list_windows: () => answer({ windows: [notes, other] }) } });
      await w.call("computer_observe", { app: "Notes", screenshot: true });
      notes = { ...notes, is_on_screen: false, space_ids: [] };
      await w.call("computer_list");
      if (isClosed) w.press({ event: "window_closed", windowId: 11 });
      notes = { ...notes, is_on_screen: true, space_ids: [1] };
      const acted = w.call("computer_act", byPixel);
      await vi.advanceTimersByTimeAsync(5000);
      expect(await acted).toMatchObject({ code: "stale_observation" });
    }
  });

  it("take no click that was on its way to them when they were closed", async () => {
    let onCheck = () => {};
    const frontmost = async () => (onCheck(), { pid: 500 });
    const w = desktop({ engine: { platform: "darwin", foreground: { frontmost } } });
    await w.call("computer_observe", { app: "Notes", screenshot: true });
    onCheck = () => w.press({ event: "window_closed", windowId: 11 });
    const steps = [{ tool: "click", x: 200, y: 200 }];
    const acted = w.call("computer_act", { window_id: 11, steps });
    await vi.advanceTimersByTimeAsync(5000);
    expect(JSON.stringify(await acted)).toContain("the window is gone");
    expect([...w.of("click"), ...w.of("run_steps")]).toEqual([]);
  });

  it("are not known by a screenshot that was being made when they were closed", async () => {
    const image = { mime: "image/png", data: png(1200, 800) };
    const w = desktop({
      tools: {
        get_window_state: () => {
          w.press({ event: "window_closed", windowId: 11 });
          return answer({ snapshot_id: "s1", elements: ELEMENTS }, "", { image });
        },
      },
    });
    const looked = await w.call("computer_observe", { app: "Notes", screenshot: true });
    expect(looked).toMatchObject({ code: "stale_observation" });
    const steps = [{ tool: "click", x: 200, y: 200 }];
    const acted = w.call("computer_act", { window_id: 11, steps });
    await vi.advanceTimersByTimeAsync(5000);
    expect(await acted).toMatchObject({ code: "stale_observation" });
  });

  /** Two apps with a window each, and a way to say what becomes of the one of Notes. */
  function reopening(options: WorldOptions = {}) {
    const seen = { layer: 0, bounds: { x: 0, y: 0, width: 600, height: 400 }, space_ids: [1] };
    const other = { ...seen, window_id: 21, pid: 200, title: "Calculator" };
    const notes = { ...seen, window_id: 11, pid: 100, title: "Groceries", is_on_screen: true };
    let windows = [notes, other];
    const list_windows = () => answer({ windows });
    const w = desktop({ ...options, tools: { list_windows, ...options.tools } });
    const list = (...now: Array<typeof notes | typeof other>) => {
      windows = now;
      return w.call("computer_list", {}, { threadId: "t9" });
    };
    return {
      ...w,
      leave: () => list(other),
      come: () => list(notes, other),
      minimize: () => list({ ...notes, is_on_screen: false, space_ids: [] }, other),
      /** The next list has another app's window under its number. */
      replace: () => void (windows = [{ ...notes, pid: 500 }, other]),
    };
  }

  it("are not known by a screenshot that was being made when they left the list", async () => {
    const image = { mime: "image/png", data: png(1200, 800) };
    let during = async (): Promise<unknown> => undefined;
    const w = reopening({
      tools: {
        get_window_state: async () => {
          await during();
          return answer({ snapshot_id: "s1", elements: ELEMENTS }, "", { image });
        },
      },
    });
    during = w.leave;
    const looked = await w.call("computer_observe", { app: "Notes", screenshot: true });
    expect(looked).toMatchObject({ code: "stale_observation" });
    during = async () => undefined;
    await w.come();
    const steps = [{ tool: "click", x: 200, y: 200 }];
    const acted = w.call("computer_act", { window_id: 11, steps });
    await vi.advanceTimersByTimeAsync(5000);
    expect(await acted).toMatchObject({ code: "stale_observation" });
    expect(w.byHand).toEqual([]);
  });

  it("are not known by a screenshot that was being made when nobody watched them", async () => {
    const image = { mime: "image/png", data: png(1200, 800) };
    let during = () => {};
    const w = reopening({
      tools: {
        get_window_state: () => {
          during();
          return answer({ snapshot_id: "s1", elements: ELEMENTS }, "", { image });
        },
      },
    });
    // The overlay has started again: it knows nothing of a window that was closed before.
    during = () => w.press({ event: "disconnected" });
    const looked = await w.call("computer_observe", { app: "Notes", screenshot: true });
    expect(looked).toMatchObject({ code: "stale_observation" });
    during = () => {};
    const steps = [{ tool: "click", x: 200, y: 200 }];
    const acted = w.call("computer_act", { window_id: 11, steps });
    await vi.advanceTimersByTimeAsync(5000);
    expect(await acted).toMatchObject({ code: "stale_observation" });
    expect(w.byHand).toEqual([]);
  });

  it("are still the user's when they have become the toolbar of one in full screen", async () => {
    const seen = { layer: 0, pid: 100, space_ids: [1], is_on_screen: true };
    const bounds = { x: 0, y: 40, width: 1200, height: 800 };
    const page = { ...seen, window_id: 11, title: "Groceries", bounds };
    const bar = { ...seen, window_id: 13, title: "Search", bounds: { ...bounds, height: 60 } };
    let windows = [page, bar];
    const w = desktop({ tools: { list_windows: () => answer({ windows }) } });
    const steps = [{ tool: "press", key: "a" }];
    for (const window_id of [13, 11]) {
      const acted = w.call("computer_act", { window_id, steps });
      await vi.advanceTimersByTimeAsync(1000);
      expect(await acted).toMatchObject({ status: "ok" });
    }
    expect(w.list()).toHaveLength(2);
    w.press({ event: "button", windowId: 13, action: "stop" });
    windows = [page, { ...bar, title: "" }];
    await w.call("computer_list");
    expect(w.list()).toMatchObject([{ title: "Groceries", state: "held" }]);
    expect(await w.call("computer_act", { window_id: 11, steps })).toMatchObject({
      code: "user_stopped",
    });
    // The overlay hears when it is closed, though it is in no list.
    w.press({ event: "window_closed", windowId: 13 });
    expect(w.list()).toMatchObject([{ title: "Groceries", state: "live" }]);
    // And the toolbar is, when they have stopped the agent in the page.
    w.press({ event: "button", windowId: 11, action: "stop" });
    const [frame, ended] = [vi.fn(), vi.fn()];
    w.engine.stream.subscribe(13, { frame, ended });
    await vi.advanceTimersByTimeAsync(500);
    expect([frame.mock.calls.length, ended.mock.calls.length]).toEqual([0, 1]);
  });

  it("leave no picture when their app was blocked before they were closed", async () => {
    let reloadBlocked = () => undefined as void;
    const w = reopening({ engine: { reloadBlocked: () => reloadBlocked() } });
    await w.call("computer_observe", { app: "Notes" });
    expect(w.list()).toMatchObject([{ state: "live" }]);
    reloadBlocked = () => {
      throw new Error("nobody can tell which apps are blocked");
    };
    expect(w.list()).toMatchObject([{ state: "private" }]);
    w.press({ event: "window_closed", windowId: 11 });
    expect(w.views.list("t1")).toEqual({ views: [], closed: [] });
  });

  it("take no click that waited for another agent's when they were closed", async () => {
    let finish = () => {};
    const click = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    const w = reopening({ click });
    const steps = [{ tool: "click", x: 200, y: 200 }];
    await w.call("computer_observe", { app: "Notes", screenshot: true });
    await w.call("computer_observe", { app: "Calculator", screenshot: true }, { threadId: "t2" });
    const first = w.call("computer_act", { window_id: 21, steps }, { threadId: "t2" });
    await vi.advanceTimersByTimeAsync(1000);
    const second = w.call("computer_act", { window_id: 11, steps });
    await vi.advanceTimersByTimeAsync(1000);
    expect(click).toHaveBeenCalledTimes(1);
    w.press({ event: "window_closed", windowId: 11 });
    finish();
    await vi.advanceTimersByTimeAsync(5000);
    expect(await first).toMatchObject({ status: "ok" });
    expect(await second).toMatchObject({ code: "stale_observation" });
    expect(w.byHand).toEqual(["21 left 1 at 100,100"]);
  });

  it("end what is being typed into them when they are closed, which is no failure of the step that closed them", async () => {
    const press = vi.fn(
      (_: number, __: unknown, signal: AbortSignal) =>
        new Promise<void>((_, reject) =>
          signal.addEventListener("abort", () => reject(new PenError("stopped", "stopped"))),
        ),
    );
    const w = reopening({ press });
    await w.call("computer_observe", { app: "Notes" });
    const steps = [{ tool: "press", key: "cmd+w" }];
    const acted = w.call("computer_act", { window_id: 11, steps });
    await vi.advanceTimersByTimeAsync(1000);
    expect(press).toHaveBeenCalledTimes(1);
    w.press({ event: "window_closed", windowId: 21 });
    // One that the user minimizes still gets its keys.
    void w.minimize();
    await settle();
    expect(press.mock.calls[0]![2].aborted).toBe(false);
    void w.leave();
    w.press({ event: "window_closed", windowId: 11 });
    expect(press.mock.calls[0]![2].aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await acted).toMatchObject({ status: "ok" });
  });

  it("are other views when they are opened again, however soon", async () => {
    for (const isSeen of [false, true]) {
      const w = reopening();
      await w.call("computer_observe", { app: "Notes" });
      const { id } = w.list()[0]!;
      if (isSeen) await w.leave();
      w.press({ event: "window_closed", windowId: 11 });
      await w.come();
      await w.call("computer_observe", { app: "Notes" });
      const again = w.list();
      expect(again).toMatchObject([{ title: "Groceries", state: "live" }]);
      expect(again[0]!.id).not.toBe(id);
      expect(await w.look(id)).toEqual({ state: "gone" });
      expect(await w.look(again[0]!.id)).toMatchObject({ state: "live" });
      // The agent has let go of it, and it is still there.
      await w.call("computer_session", { action: "release" });
      expect(await w.look(again[0]!.id)).toEqual({ state: "busy" });
    }
  });

  it("take no keys that were meant for the one before", async () => {
    // The cursor is on its way when the window is closed, and its app opens it again before it is there.
    const w = reopening({ glideMs: 500 });
    await w.call("computer_observe", { app: "Notes" });
    const steps = [{ tool: "press", key: "a" }];
    const acted = w.call("computer_act", { window_id: 11, steps });
    await vi.advanceTimersByTimeAsync(100);
    w.press({ event: "window_closed", windowId: 11 });
    await w.come();
    await vi.advanceTimersByTimeAsync(5000);
    expect(await acted).toMatchObject({ code: "stale_observation" });
    expect(w.byHand).toEqual([]);
  });

  it("are ready at once under a number that another app's window had", async () => {
    const w = reopening();
    await w.call("computer_observe", { app: "Notes" });
    w.replace();
    const steps = [{ tool: "press", key: "a" }];
    const acted = w.call("computer_act", { window_id: 11, steps });
    await vi.advanceTimersByTimeAsync(5000);
    expect(await acted).toMatchObject({ status: "ok" });
    expect(w.byHand).toEqual(["11 a"]);
  });

  it("leave no picture when the user has stopped the agent in them first", async () => {
    for (const isStopped of [false, true]) {
      const w = reopening();
      w.set({ during: () => new Promise((resolve) => setTimeout(resolve, 20)) });
      await w.call("computer_observe", { app: "Notes" });
      const session = new PreviewSession([
        { views: async () => w.views.list("t1"), look: (id, wish) => w.views.look("t1", id, wish) },
      ]);
      session.begin("1", true);
      const { id } = w.list()[0]!;
      const first = session.look({ viewer: "v", card: 1 });
      await vi.advanceTimersByTimeAsync(100);
      const { version, seen, picture } = await first;
      expect(picture?.data).toBe("one");
      const next = session.look({ viewer: "v", card: 1, version, seen, has: [id] });
      // Both before anybody has asked again what there is.
      if (isStopped) w.press({ event: "button", windowId: 11, action: "stop" });
      w.press({ event: "window_closed", windowId: 11 });
      await vi.advanceTimersByTimeAsync(5000);
      expect((await next).closed ?? []).toEqual(isStopped ? [] : [id]);
    }
  });

  it.each([
    ["names them", true],
    ["does not name them", false],
  ])("take no key that %s and was meant for another app's window", async (_, isNamed) => {
    const press = vi.fn(async () => undefined);
    const w = reopening({ press });
    await w.call("computer_observe", { app: "Notes" });
    const { id } = w.list()[0]!;
    press.mockImplementationOnce(async () => (w.replace(), void (await w.call("computer_list"))));
    const key = { tool: "press", key: "a", ...(isNamed ? { window_id: 11 } : {}) };
    const acted = w.call("computer_act", { window_id: 11, steps: [key, key] });
    await vi.advanceTimersByTimeAsync(5000);
    expect(await acted).toMatchObject({ status: "error", completedCount: 1 });
    expect(press).toHaveBeenCalledTimes(1);
    // Nor is that one the agent's now.
    expect(w.views.list("t1")).toEqual({ views: [], closed: [id] });
  });

  it("take no key that was on its way to them when they became a toolbar", async () => {
    const seen = { layer: 0, pid: 100, space_ids: [1], is_on_screen: true };
    const bounds = { x: 0, y: 40, width: 1200, height: 800 };
    const page = { ...seen, window_id: 11, title: "Groceries", bounds };
    let bar = { ...seen, window_id: 13, title: "Search", bounds: { ...bounds, height: 60 } };
    const list_windows = () => answer({ windows: [page, bar] });
    const w = desktop({ glideMs: 500, tools: { list_windows } });
    const steps = [{ tool: "press", key: "a" }];
    const acted = w.call("computer_act", { window_id: 13, steps });
    await vi.advanceTimersByTimeAsync(100);
    bar = { ...bar, title: "" };
    await w.call("computer_list");
    await vi.advanceTimersByTimeAsync(5000);
    expect(JSON.stringify(await acted)).toContain("the window is gone");
    expect(w.byHand).toEqual([]);
  });

  it.each(["the overlay", "the list", "the camera"])(
    "leave nothing behind when it is %s that says they are closed",
    async (who) => {
      const w = reopening();
      const handoff = w.call("computer_handoff", { window_id: 11, message: "Sign in" });
      await w.call("computer_observe", { app: "Calculator" }, { threadId: "t2" });
      await settle();
      const { id } = w.list()[0]!;
      // The user had it: then no picture of it may stay either.
      const closed = who === "the camera" ? [id] : [];
      if (who === "the overlay") w.press({ event: "window_closed", windowId: 11 });
      else if (who === "the list") await w.leave();
      else {
        w.press(press("handoff_continue"));
        await handoff;
        w.camera.mockResolvedValueOnce({ gone: true });
        expect(await w.look(id)).toEqual({ state: "gone" });
      }
      expect(await handoff).toMatchObject({
        result: who === "the camera" ? { continued: true } : { window_closed: true },
      });
      // Nor does another view of it come up, though the last list still has it.
      expect(w.views.list("t1")).toEqual({ views: [], closed });
      expect(w.views.list("t1")).toEqual({ views: [], closed });
      expect(w.engine.leases.heldBy("t1")).toEqual([]);
      expect(w.log.at(-1)).toBe(who === "the camera" ? "remove 11" : "banner off");
      expect(w.log).toContain("remove 11");
      expect(w.list("t2")).toHaveLength(1);
    },
  );

  it("are not said to be closed by a daemon that has only just started", async () => {
    const before = reopening();
    await before.call("computer_observe", { app: "Notes" });
    const { id } = before.list()[0]!;
    expect(await reopening().look(id)).toEqual({ state: "busy" });
  });

  it("are closed when their camera says so", async () => {
    const w = reopening();
    await w.call("computer_observe", { app: "Notes", screenshot: true });
    const { id } = w.list()[0]!;
    w.camera.mockResolvedValueOnce({ gone: true });
    expect(await w.look(id)).toEqual({ state: "gone" });
    const steps = [{ tool: "click", x: 200, y: 200 }];
    const acted = w.call("computer_act", { window_id: 11, steps });
    await vi.advanceTimersByTimeAsync(5000);
    expect(await acted).toMatchObject({ code: "stale_observation" });
  });

  it("take no click by the pixels of a screenshot from before the time in which nobody watched them", async () => {
    const steps = [{ tool: "click", x: 200, y: 200 }];
    const act = async (w: ReturnType<typeof reopening>) => {
      const acted = w.call("computer_act", { window_id: 11, steps });
      await vi.advanceTimersByTimeAsync(5000);
      return acted;
    };
    const w = reopening();
    await w.call("computer_observe", { app: "Notes", screenshot: true });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await act(w)).toMatchObject({ status: "ok" });
    await vi.advanceTimersByTimeAsync(100_000);
    expect(await act(w)).toMatchObject({ status: "error", code: "stale_observation" });
    expect(w.byHand).toHaveLength(1);
  });

  it("are free for the next agent when they are opened again", async () => {
    const w = reopening();
    const steps = [{ tool: "click", name: "Save" }];
    await w.call("computer_observe", { app: "Notes" });
    expect(await w.call("computer_act", { window_id: 11, steps })).toMatchObject({ status: "ok" });
    const other = { threadId: "t2" };
    await w.call("computer_observe", { app: "Notes" }, other);
    expect(await w.call("computer_act", { window_id: 11, steps }, other)).toMatchObject({
      code: "lease_busy",
    });
    w.press({ event: "window_closed", windowId: 11 });
    await w.come();
    await w.call("computer_observe", { app: "Notes" }, other);
    expect(await w.call("computer_act", { window_id: 11, steps }, other)).toMatchObject({
      status: "ok",
    });
  });

  it.each([
    ["the app no longer has them", 0],
    ["their number belongs to another app", 300],
  ])("go when %s", async (_, pid) => {
    const seen = { layer: 0, title: "Groceries", space_ids: [1] };
    const other = { ...seen, window_id: 21, pid: 200 };
    let notes = { ...seen, window_id: 11, pid: 100, is_on_screen: true };
    const w = desktop({
      tools: { list_windows: () => answer({ windows: [notes, other].filter((one) => one.pid) }) },
    });
    await w.call("computer_observe", { app: "Notes" });
    const { id } = w.list()[0]!;
    notes = { ...notes, pid, is_on_screen: false, space_ids: [] };
    await w.call("computer_list");
    expect(w.list()).toEqual([]);
    expect(await w.look(id)).toEqual({ state: "gone" });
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

describe("what is said of one", () => {
  const start = async (options?: Parameters<typeof desktop>[0]) => {
    const w = desktop(options);
    const read = (threadId = "t1") => w.call("computer_observe", { app: "Notes" }, { threadId });
    await read();
    const { id } = w.list()[0]!;
    const doing = async (threadId = "t1") => {
      const look = await w.look(id, threadId);
      return look.state === "live" ? look.doing : look.state;
    };
    expect(await doing()).toBe("Reading the window");
    return { ...w, id, read, doing };
  };

  it("is what its own agent does there, not another one's", async () => {
    const { read, doing } = await start();
    await vi.advanceTimersByTimeAsync(2000);
    await read("t2");
    expect([await doing("t1"), await doing("t2")]).toEqual([undefined, "Reading the window"]);
  });

  it("is over once the user has had it, however short, or let Vixi go of it", async () => {
    for (const buttons of [["takeover", "handback"], ["stop", "handback"], ["dismiss"]] as const) {
      const { press: event, read, doing, list, views, id } = await start();
      expect(views.doing("t1", id)).toBe("Reading the window");
      for (const action of buttons) event({ event: "button", windowId: 11, action });
      // The floating window asks in between, while no picture can be made.
      expect(views.doing("t1", id)).toBeUndefined();
      if (buttons.length > 1) expect(await doing()).toBeUndefined();
      else expect(list()).toEqual([]);
      await read();
      if (buttons.length > 1) expect(await doing()).toBe("Reading the window");
    }
  });

  it("is over once something private has been found in it", async () => {
    const { set, doing } = await start();
    set({ document: "/Users/me/.ssh/id_ed25519" });
    expect(await doing()).toBe("private");
    set({ document: "/Users/me/notes.txt", picture: "two" });
    expect(await doing()).toBeUndefined();
  });

  it("is over once its app was blocked, though nobody has looked meanwhile", async () => {
    let isBlocked = false;
    const reloadBlocked = () => {
      if (isBlocked) throw new Error("nobody can tell which apps are blocked");
    };
    const { list, doing } = await start({ engine: { reloadBlocked } });
    isBlocked = true;
    expect(list()).toMatchObject([{ state: "private" }]);
    isBlocked = false;
    expect(await doing()).toBeUndefined();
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
    // A title that only says how far something has come is the same one.
    set({ title: "⠋ Groceries 12%" });
    expect(await look()).toMatchObject({ state: "live" });
    expect(of("get_window_state")).toHaveLength(length);
    file = "credentials.json";
    set({ title: "Project" });
    expect(await look()).toEqual({ state: "private" });
    file = "";
    await vi.advanceTimersByTimeAsync(1100);
    expect(await look()).toMatchObject({ state: "live" });
  });

  /** Its tab in front says what is open. */
  const editor = (engine: WorldOptions["engine"] = {}) => {
    let file = "plan.txt";
    const made = desktop({
      engine,
      tools: {
        get_window_state: () =>
          answer({
            elements: [{ role: "AXTab", label: file, selected: true }],
            observations: [{ role: "AXStaticText", value: "text" }],
          }),
      },
    });
    const checks = () => made.of("get_window_state").length;
    return { ...made, checks, open: (name: string) => (file = name) };
  };

  it("is looked for after every change, and gone from the card as soon as it is found", async () => {
    const { call, list, look, set, open } = editor();
    await call("computer_observe", { app: "Notes" });
    const { id } = list()[0]!;
    await look(id);
    await vi.advanceTimersByTimeAsync(1100);
    open("credentials.json");
    set({ picture: "two" });
    // It was checked just now, and is checked again while the next picture is made.
    expect(await look(id)).toMatchObject({ state: "live", hash: "two" });
    await settle();
    expect(await look(id, "t1", "two")).toEqual({ state: "private" });
    open("plan.txt");
    expect(await look(id)).toEqual({ state: "private" });
    await vi.advanceTimersByTimeAsync(1100);
    expect(await look(id)).toMatchObject({ state: "live" });
  });

  it("is looked for before a picture of a window that was checked a while ago", async () => {
    const { call, look, set, open, checks } = editor();
    await call("computer_observe", { app: "Notes" });
    await look();
    const before = checks();
    await vi.advanceTimersByTimeAsync(60_000);
    // What somebody has already seen needs no check.
    expect(await look(undefined, "t1", "one")).toMatchObject({ state: "live" });
    expect(checks()).toBe(before);
    open("credentials.json");
    set({ picture: "two" });
    expect(await look()).toEqual({ state: "private" });
  });

  it("is looked for as soon as the window says that something else is open in it", async () => {
    const { call, look, set, open } = editor();
    await call("computer_observe", { app: "Notes" });
    set({ document: "file:///site/plan.txt" });
    expect(await look()).toMatchObject({ state: "live" });
    set({ picture: "two" });
    expect(await look()).toMatchObject({ state: "live", hash: "two" });
    // Its title is still the project's.
    open("credentials.json");
    set({ document: "file:///site/two.txt", picture: "three" });
    expect(await look()).toEqual({ state: "private" });
    set({ document: "file:///site/.env" });
    open("plan.txt");
    await vi.advanceTimersByTimeAsync(5000);
    expect(await look()).toEqual({ state: "private" });
  });

  it("is looked for in a file that differs from the last one by its number only", async () => {
    const { call, look, set, open } = editor();
    await call("computer_observe", { app: "Notes" });
    set({ title: "Notes 1" });
    expect(await look()).toMatchObject({ state: "live" });
    open("credentials.json");
    set({ title: "Notes 2", picture: "two" });
    expect(await look()).toEqual({ state: "private" });
  });

  it("is looked for when a sign is added to the title that does not spin", async () => {
    const { call, look, set, open } = editor();
    await call("computer_observe", { app: "Notes" });
    set({ title: "Project" });
    expect(await look()).toMatchObject({ state: "live" });
    open("credentials.json");
    set({ title: "Project 🔒", picture: "two" });
    expect(await look()).toEqual({ state: "private" });
  });

  it("stays known, also to the floating window, until a look finds none", async () => {
    const { call, look, list, set, views } = editor();
    await call("computer_observe", { app: "Notes" });
    const { id } = list()[0]!;
    await look();
    expect(views.isPrivate(id)).toBe(false);
    set({ document: "file:///site/credentials.json" });
    expect(await look()).toEqual({ state: "private" });
    expect(views.isPrivate(id)).toBe(true);
    set({ document: "" });
    expect(await look()).toMatchObject({ state: "live" });
    expect(views.isPrivate(id)).toBe(false);
  });

  it("is in no picture from before the check that allows one", async () => {
    const { call, look, set, camera, press: event } = editor();
    await call("computer_observe", { app: "Notes" });
    const eras = () => new Set(camera.mock.calls.splice(0).map(([request]) => request.era)).size;
    await look();
    // The one before the check, and the one that is shown.
    expect(eras()).toBe(2);
    set({ picture: "two" });
    await look();
    await look();
    expect(eras()).toBe(1);
    await look();
    event(press("takeover"));
    event(press("handback"));
    await look();
    expect(eras()).toBeGreaterThan(1);
  });

  it("leaves a window that looks the same with a picture of the present era", async () => {
    const { call, look, list, views, press: event } = editor();
    await call("computer_observe", { app: "Notes" });
    const { id } = list()[0]!;
    await look();
    expect(await look(id, "t1", "one")).not.toHaveProperty("picture");
    const before = views.eraOf(id);
    event(press("takeover"));
    event(press("handback"));
    // Everybody who has the one from before.
    for (const _ of ["a card", "the floating window"]) {
      const next = await look(id, "t1", "one", before);
      expect(next).toMatchObject({ state: "live", picture: { era: views.eraOf(id) } });
    }
    expect(await look(id, "t1", "one")).not.toHaveProperty("picture");
  });

  it("is looked for when the window is too busy to say what is open in it", async () => {
    const { call, look, set, open } = editor();
    await call("computer_observe", { app: "Notes" });
    set({ document: "file:///site/plan.txt" });
    expect(await look()).toMatchObject({ state: "live" });
    open("credentials.json");
    set({ document: undefined, picture: "two" });
    expect(await look()).toEqual({ state: "private" });
  });

  it("is looked for each time a window that says what is open in it does not", async () => {
    const { call, look, set, open } = editor();
    await call("computer_observe", { app: "Notes" });
    set({ document: "file:///site/plan.txt" });
    await look();
    set({ document: undefined, picture: "two" });
    expect(await look()).toEqual({ state: "busy" });
    open("credentials.json");
    expect(await look()).toEqual({ state: "private" });
    // One that never does is not looked through for every picture.
    const other = editor();
    await other.call("computer_observe", { app: "Notes" });
    other.set({ document: undefined });
    expect(await other.look()).toMatchObject({ state: "live" });
  });

  it("does not keep back a window that has said to the check what is open in it", async () => {
    const { call, look, list, set, camera } = editor({
      windowState: async () => ({ blank: false, complete: true, documentKnown: true }),
    });
    await call("computer_observe", { app: "Notes" });
    const { id } = list()[0]!;
    set({ document: "file:///site/plan.txt" });
    await look();
    set({ document: undefined, picture: "two" });
    camera.mockClear();
    expect(await look()).toMatchObject({ state: "live", hash: "two" });
    // Each time only the picture right after a check is shown.
    expect(camera).toHaveBeenCalledTimes(2);
    set({ picture: "three" });
    expect(await look(id, "t1", "two")).toMatchObject({ state: "live", hash: "three" });
    expect(camera).toHaveBeenCalledTimes(4);
  });

  it("is gone from the card also when the next picture does not come", async () => {
    const { call, look, list, set, open, views } = editor();
    await call("computer_observe", { app: "Notes" });
    const { id } = list()[0]!;
    await look();
    await vi.advanceTimersByTimeAsync(1100);
    open("credentials.json");
    set({ picture: "two" });
    const before = views.eraOf(id);
    // A check in the background finds it only after this one.
    const last = await look(id);
    expect(last).toMatchObject({ state: "live", picture: { era: before } });
    await settle();
    expect(views.isPrivate(id)).toBe(true);
    expect(views.eraOf(id)).not.toBe(before);
    set({ isBusy: true });
    expect(await look(id)).toEqual({ state: "private" });
    set({ isBusy: false, during: () => Promise.reject(new Error("no helper")) });
    expect(await look(id)).toEqual({ state: "private" });
    // Somebody who still has the picture is not kept waiting for another.
    set({ during: () => new Promise(() => {}) });
    expect(await look(id, "t1", "two", before)).toEqual({ state: "private" });
    set({ during: async () => {} });
    open("plan.txt");
    await vi.advanceTimersByTimeAsync(1100);
    expect(await look(id)).toMatchObject({ state: "live" });
    expect(views.isPrivate(id)).toBe(false);
  });

  it("is in no small picture that comes after a check has found it", async () => {
    const { call, list, set, open, views } = editor();
    const session = new PreviewSession([
      { views: async () => views.list("t1"), look: (id, wish) => views.look("t1", id, wish) },
    ]);
    const { end } = session.begin("1", true);
    await call("computer_observe", { app: "Notes" });
    end();
    const { id } = list()[0]!;
    // One question for each round of the small pictures. Between them nobody looks.
    const small = async () => {
      const answer = session.look({ viewer: "v", card: 1, view: id, small: true });
      await vi.advanceTimersByTimeAsync(500);
      return answer;
    };
    expect((await small()).picture?.data).toBe("one");
    await vi.advanceTimersByTimeAsync(700);
    open("credentials.json");
    set({ picture: "two" });
    // The check in the background finds it only after this one.
    expect(await small()).toMatchObject({ state: "live" });
    expect(views.isPrivate(id)).toBe(true);
    const next = await small();
    expect(next).toMatchObject({ state: "private" });
    expect(next.picture).toBeUndefined();
  });

  it("ends every look that is under way as soon as it is found", async () => {
    const { call, look, list, set, open } = editor();
    await call("computer_observe", { app: "Notes" });
    const { id } = list()[0]!;
    await look();
    await vi.advanceTimersByTimeAsync(1100);
    open("credentials.json");
    set({ picture: "two" });
    // Its check goes on in the background, and the helper gives no more pictures.
    expect(await look(id)).toMatchObject({ state: "live" });
    set({ during: () => new Promise(() => {}) });
    expect(await look(id, "t1", "two")).toEqual({ state: "private" });
  });

  it("is in no picture that comes after a newer one without it", async () => {
    const { call, look, list, set, views } = editor();
    await call("computer_observe", { app: "Notes" });
    const { id } = list()[0]!;
    await look();
    let arrive = () => {};
    set({ picture: "secret", during: () => new Promise((resolve) => (arrive = resolve)) });
    const late = look();
    await settle();
    set({ document: "file:///site/credentials.json", during: async () => {} });
    expect(await look()).toEqual({ state: "private" });
    set({ document: "", picture: "two" });
    const live = await look();
    expect(live).toMatchObject({ state: "live", picture: { era: views.eraOf(id) } });
    arrive();
    expect(await late).toEqual({ state: "private" });
  });

  it("is still open in a window that is too busy to say so", async () => {
    const { call, look, set } = editor();
    await call("computer_observe", { app: "Notes" });
    set({ document: "file:///site/.env" });
    expect(await look()).toEqual({ state: "private" });
    set({ document: undefined, picture: "two" });
    expect(await look()).toEqual({ state: "private" });
    set({ document: "" });
    expect(await look()).toMatchObject({ state: "live" });
  });

  it("is looked for again once one has been there, whatever was found before", async () => {
    const { call, look, set, open } = editor();
    await call("computer_observe", { app: "Notes" });
    expect(await look()).toMatchObject({ state: "live" });
    set({ title: ".env" });
    expect(await look()).toEqual({ state: "private" });
    open("credentials.json");
    set({ title: "Groceries", picture: "two" });
    expect(await look()).toEqual({ state: "private" });
  });

  it("is looked for again when the user had the window while a check was under way", async () => {
    let ready = () => {};
    let waits = false;
    let file = "plan.txt";
    const {
      call,
      look,
      set,
      press: event,
    } = desktop({
      tools: {
        get_window_state: async () => {
          const elements = [{ role: "AXTab", label: file, selected: true }];
          if (waits) await new Promise<void>((resolve) => (ready = resolve));
          return answer({ elements, observations: [{ role: "AXStaticText", value: "text" }] });
        },
      },
    });
    await call("computer_observe", { app: "Notes" });
    waits = true;
    const first = look();
    await settle();
    event(press("takeover"));
    expect(await look()).toEqual({ state: "held" });
    file = "credentials.json";
    event(press("handback"));
    const old = ready;
    const second = look();
    await settle();
    waits = false;
    old();
    ready();
    // The second has found it by then.
    expect(await first).toEqual({ state: "private" });
    expect(await second).toEqual({ state: "private" });
    set({ picture: "two" });
    expect(await look()).toEqual({ state: "private" });
  });

  it("is looked for again after a time in which there was no picture", async () => {
    let isBlocked = false;
    const { call, look, set, open } = editor({
      reloadBlocked: () => {
        if (isBlocked) throw new Error("nobody can tell which apps are blocked");
      },
    });
    const between = [
      async () => {
        set({ isLocked: true });
        expect(await look()).toEqual({ state: "private" });
        set({ isLocked: false });
      },
      async () => {
        isBlocked = true;
        expect(await look()).toEqual({ state: "private" });
        isBlocked = false;
      },
      async () => {
        await call("computer_session", { action: "release" });
        await call("computer_observe", { app: "Notes" });
      },
    ];
    await call("computer_observe", { app: "Notes" });
    for (const [i, leave] of between.entries()) {
      await vi.advanceTimersByTimeAsync(5000);
      open("plan.txt");
      set({ picture: `before ${i}` });
      expect(await look()).toMatchObject({ state: "live" });
      await leave();
      open("credentials.json");
      set({ picture: `after ${i}` });
      expect(await look()).toEqual({ state: "private" });
    }
  });

  it("is looked for when the user hands the window back", async () => {
    const { call, look, open, press: event } = editor();
    await call("computer_observe", { app: "Notes" });
    await look();
    event(press("takeover"));
    open("credentials.json");
    event(press("handback"));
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

describe("a picture is thrown away", () => {
  it("when the screen was locked, or the app blocked, while it was made", async () => {
    let blocked: () => void = () => undefined;
    const { call, list, look, set } = desktop({ engine: { reloadBlocked: () => blocked() } });
    await call("computer_observe", { app: "Notes" });
    expect(await look()).toMatchObject({ state: "live" });
    set({ isLocked: true });
    expect(await look()).toEqual({ state: "private" });
    set({
      isLocked: false,
      during: async () => {
        blocked = () => {
          throw new Error("nobody can tell which apps are blocked");
        };
      },
    });
    expect(await look()).toEqual({ state: "private" });
    expect(list()).toMatchObject([{ state: "private" }]);
  });
});

it("somebody who looks at a window counts as somebody who sees its cursor", async () => {
  const { call, look } = desktop({ visible: false, glideMs: 300 });
  const act = () =>
    call("computer_act", { app: "Notes", steps: [{ tool: "click", name: "Save" }] });
  /** How long it takes until the click. */
  const wait = async () => {
    const start = Date.now();
    let isDone = false;
    void act().finally(() => (isDone = true));
    while (!isDone) await vi.advanceTimersByTimeAsync(10);
    return Date.now() - start;
  };
  expect(await wait()).toBeLessThan(200);
  await look();
  expect(await wait()).toBeGreaterThanOrEqual(300);
});

it("the floating window has a picture again after any window has changed hands", async () => {
  // Where nobody has turned it off.
  vi.stubEnv("VIXI_COMPUTER_HOME", tempDir());
  const { views, call, set, press: event } = desktop();
  set({ during: () => new Promise((resolve) => setTimeout(resolve, 100)) });
  const session = new PreviewSession([
    {
      views: async () => views.list("t1"),
      look: (id, wish, signal) => views.look("t1", id, wish, signal),
    },
  ]);
  const shown: string[] = [];
  let isWanted = true;
  const overlay = {
    ...noOverlay,
    float: async (_: string, message?: { picture?: { data: string } | undefined }) => {
      if (message?.picture) shown.push(message.picture.data);
      return isWanted && message !== undefined;
    },
  };
  const floats = new Floats(overlay, views);
  const start = floatFor(session, (state) =>
    floats.say({ ...state, threadId: "t1", from: 1, hasCard: false }),
  );
  const { end } = session.begin("1", true);
  await call("computer_observe", { app: "Calculator" });
  await vi.advanceTimersByTimeAsync(10);
  await call("computer_observe", { app: "Notes" });
  const [other, notes] = views.list("t1").views;
  start();
  await vi.advanceTimersByTimeAsync(2000);
  expect(shown).toEqual(["one"]);
  // The real window is in front for a moment, and meanwhile the user takes another one. Nothing changes in this one.
  isWanted = false;
  await vi.advanceTimersByTimeAsync(300);
  const before = views.eraOf(notes!.id);
  expect(other!.title).toBe("Calculator");
  const windowId = 21;
  event({ event: "button", windowId, action: "takeover" });
  event({ event: "button", windowId, action: "handback" });
  expect(views.eraOf(notes!.id)).not.toBe(before);
  isWanted = true;
  await vi.advanceTimersByTimeAsync(3000);
  expect(shown).toEqual(["one", "one"]);
  end();
});
