// The floating window: whose work it shows is for the overlay to say. Here: what it hears, and when it gets pictures.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { Floats, floatFor, isFloatOff, type FloatAnswer, type FloatState } from "../src/float.ts";
import { noOverlay, type FloatMessage, type OverlayEvent } from "../src/overlay.ts";
import { PreviewSession, type Look, type Source, type View } from "../src/preview/session.ts";
import type { AppWindow } from "../src/windows.ts";
import { tempDir } from "./helpers.ts";

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("VIXI_COMPUTER_HOME", tempDir());
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const view = {
  id: "w",
  kind: "window",
  title: "Notes",
  at: 5,
  state: "live",
  place: 1,
  count: 2,
} as const;
const state: FloatState = {
  threadId: "a",
  from: 42,
  card: 1,
  isOver: false,
  isWatched: false,
  isLost: false,
  hasCard: true,
  view,
};

function daemon() {
  const heard: Array<[string, FloatMessage | undefined]> = [];
  let emit: (event: OverlayEvent) => void = () => undefined;
  const overlay = {
    ...noOverlay,
    float: async (chat: string, message?: FloatMessage) => {
      heard.push([chat, message]);
      return message !== undefined;
    },
    onEvent: (listener: typeof emit) => void (emit = listener),
  };
  const windows = new Map([["w", { pid: 7, windowId: 11 } as AppWindow]]);
  const shown: string[] = [];
  const isPrivate = vi.fn(() => false);
  const eraOf = vi.fn(() => "1");
  const closed = new Set<string>();
  const close = (id: string) => windows.delete(id) && closed.add(id);
  const doing = vi.fn<(threadId: string, id: string) => string | undefined>(() => undefined);
  const floats = new Floats(overlay, {
    shown: (_, id) => windows.get(id),
    show: (_, id) => windows.has(id) && shown.push(id) > 0,
    doing,
    isPrivate,
    eraOf,
    hasClosed: (id) => closed.has(id),
  });
  const press = (action: "open" | "close" | "off", view = "w", card = 1) =>
    emit({ event: "float_button", chat: "a", card, view, action });
  return { floats, heard, press, windows, shown, doing, isPrivate, eraOf, close };
}
const picture = { mime: "image/jpeg", data: "one", era: "1" } as const;

it("tells the overlay which window it is about, and once that there is nothing any more", async () => {
  const { floats, heard } = daemon();
  expect(await floats.say(state)).toEqual({ wants: true });
  const message = {
    from: 42,
    card: 1,
    isWatched: false,
    view: "w",
    title: "Notes",
    pid: 7,
    windowId: 11,
  };
  expect(heard).toMatchObject([["a", { ...message, hasCard: true }]]);
  const { view: _, ...nothing } = state;
  expect(await floats.say(nothing)).toEqual({ wants: false });
  await floats.say(nothing);
  expect(heard.slice(1)).toEqual([["a", undefined]]);
});

it("passes on no picture of a window that is no longer the agent's, and takes the last one away", async () => {
  const { floats, heard, windows } = daemon();
  await floats.say({ ...state, picture });
  windows.clear();
  expect(await floats.say({ ...state, picture })).toEqual({ wants: false });
  expect(heard.at(-1)).toEqual(["a", undefined]);
  const bounds = [0, 25, 800, 600] as const;
  const tab = { ...view, id: "t", kind: "tab", bounds } as const;
  expect(await floats.say({ ...state, view: tab, picture })).toEqual({ wants: true });
  expect(heard.at(-1)).toMatchObject(["a", { view: "t", kind: "tab", bounds, picture }]);
});

it("goes on with the last picture of a window that has been closed, unless the user has sent it away", async () => {
  const { floats, heard, doing, close, press } = daemon();
  doing.mockReturnValue("Clicking Close");
  await floats.say({ ...state, picture });
  close("w");
  // The daemon knows it first, and then the server.
  expect(await floats.say(state)).toEqual({ wants: true });
  const { view: _, ...nothing } = state;
  expect(await floats.say({ ...nothing, kept: "w", isWatched: true })).toEqual({ wants: true });
  const { picture: __, ...message } = heard[0]![1]!;
  expect(heard.slice(1)).toEqual([
    ["a", { ...message, title: "Notes" }],
    ["a", { ...message, title: "Notes", isWatched: true }],
  ]);
  press("close");
  expect(await floats.say({ ...nothing, kept: "w" })).toEqual({ wants: false, isClosed: true });
  expect(heard.at(-1)).toEqual(["a", undefined]);
});

it("goes back to the last picture when the next window is closed before there is one of it", async () => {
  const { floats, heard, windows, close } = daemon();
  const next = { ...state, view: { ...view, id: "x", title: "Next" } };
  windows.set("x", { pid: 7, windowId: 12 } as AppWindow);
  await floats.say({ ...state, picture });
  close("w");
  await floats.say(next);
  expect(heard.at(-1)).toMatchObject(["a", { view: "x" }]);
  close("x");
  // Its first picture comes too late, and the server has to know.
  expect(await floats.say({ ...next, picture })).toEqual({ wants: true, isPast: true });
  expect(heard.at(-1)).toMatchObject(["a", { view: "w" }]);
  expect(heard.at(-1)![1]).not.toHaveProperty("picture");
  const { view: _, ...nothing } = state;
  expect(await floats.say({ ...nothing, kept: "w" })).toEqual({ wants: true });
});

it.each([
  ["the server says so", (close: () => void) => close(), { mustClear: true }],
  ["the user has just taken it", () => undefined, {}],
  ["it is from another reply", (close: () => void) => close(), { card: 2 }],
  ["the work is over", (close: () => void) => close(), { isOver: true }],
])(
  "lets the last picture go when the next window has been closed and %s",
  async (_, before, more) => {
    const { floats, heard, windows, close } = daemon();
    windows.set("x", { pid: 7, windowId: 12 } as AppWindow);
    await floats.say({ ...state, picture });
    before(() => close("w"));
    windows.delete("w");
    close("x");
    const next = { ...state, view: { ...view, id: "x" }, picture };
    expect(await floats.say({ ...next, ...more })).toEqual({ wants: false });
    expect(heard.at(-1)).toEqual(["a", undefined]);
  },
);

it("takes the picture of a window that the user has just taken away before it is about the next", async () => {
  const { floats, heard, windows } = daemon();
  await floats.say({ ...state, picture });
  windows.clear();
  windows.set("x", { pid: 7, windowId: 12 } as AppWindow);
  expect(await floats.say({ ...state, view: { ...view, id: "x" } })).toEqual({ wants: true });
  expect(heard.slice(1)).toMatchObject([
    ["a", undefined],
    ["a", { view: "x" }],
  ]);
});

it("passes on no picture of a window in which something private has been found since", async () => {
  const { floats, heard, isPrivate } = daemon();
  await floats.say({ ...state, picture });
  isPrivate.mockReturnValue(true);
  expect(await floats.say({ ...state, picture })).toEqual({ wants: true, isPast: true });
  expect(heard.slice(1)).toMatchObject([
    ["a", undefined],
    ["a", { view: "w" }],
  ]);
  expect(heard.at(-1)![1]!.picture).toBeUndefined();
  // It takes a new look to find out whether there still is something, and the overlay is not made to start over until then.
  expect(await floats.say(state)).toEqual({ wants: true });
  expect(heard).toHaveLength(4);
});

it("has what the agent is doing in place of the title: in a tab as the browser says, in a window as it is just now", async () => {
  const { floats, heard, doing, isPrivate } = daemon();
  const title = async (more: object) => {
    await floats.say({ ...state, ...more });
    return heard.at(-1)![1]!.title;
  };
  const tab = { ...view, id: "t", kind: "tab" } as const;
  expect(await title({ view: tab, doing: "Clicking Tea" })).toBe("Clicking Tea");
  expect(await title({ view: tab })).toBe("Notes");
  // The server's last look may be from before the user had the window.
  expect(await title({ doing: "Typing in To" })).toBe("Notes");
  doing.mockReturnValue("Clicking Save");
  expect(await title({ doing: "Typing in To", picture })).toBe("Clicking Save");
  expect(doing).toHaveBeenLastCalledWith("a", "w");
  isPrivate.mockReturnValue(true);
  expect(await title({})).toBe("Notes");
});

it("asks for another picture when the one it gets is from before the window changed hands", async () => {
  const { floats, heard, eraOf } = daemon();
  await floats.say({ ...state, picture });
  eraOf.mockReturnValue("2");
  expect(await floats.say({ ...state, picture })).toEqual({ wants: true, isPast: true });
  expect(heard.at(-1)![1]!.picture).toBeUndefined();
  const next = { ...picture, era: "2" };
  expect(await floats.say({ ...state, picture: next })).toEqual({ wants: true });
  expect(heard.at(-1)![1]!.picture).toEqual(next);
});

it("stays closed for the rest of the reply, and off until it is turned on again", async () => {
  const { floats, press } = daemon();
  await floats.say(state);
  press("close");
  expect(await floats.say(state)).toEqual({ wants: false, isClosed: true });
  expect(await floats.say({ ...state, card: 2 })).toEqual({ wants: true });
  // The user has closed the window of the last reply just as the next one began.
  press("close");
  expect(await floats.say({ ...state, card: 2 })).toEqual({ wants: true });
  press("off", "w", 2);
  expect(isFloatOff()).toBe(true);
  expect(await floats.say({ ...state, card: 3 })).toEqual({ wants: false, isClosed: true });
});

it("brings a window to the front when its picture is clicked, and tells the session about a tab, once", async () => {
  const { floats, press, shown } = daemon();
  await floats.say(state);
  press("open");
  expect(shown).toEqual(["w"]);
  expect(await floats.say(state)).toEqual({ wants: true });
  press("open", "t");
  expect(await floats.say({ ...state, threadId: "b" })).toEqual({ wants: true });
  expect(await floats.say(state)).toEqual({ wants: true, opened: "t" });
  expect(await floats.say(state)).toEqual({ wants: true });
});

/** A session in a window that shows `picture`, and what it says to a daemon that answers `answer`. */
function server() {
  let picture = "one";
  let views: View[] = [];
  let isBroken = false;
  const show = vi.fn(async () => undefined);
  const source: Source = {
    views: async () => ({ views, closed }),
    look: vi.fn(async (_, { seen, ms }): Promise<Look> => {
      for (const end = Date.now() + ms; seen?.hash === picture && Date.now() < end;)
        await new Promise((resolve) => setTimeout(resolve, 20));
      const isNew = seen?.hash !== picture;
      const data = { mime: "image/jpeg", data: picture } as const;
      return {
        ...{ state: "live", hash: picture, sharp: false },
        ...(isNew ? { picture: data } : {}),
        ...(doing ? { doing } : {}),
      };
    }),
    show,
  };
  const session = new PreviewSession([source]);
  let closed: string[] = [];
  let answer: FloatAnswer = { wants: false };
  let doing: string | undefined;
  const said: Array<Parameters<Parameters<typeof floatFor>[1]>[0]> = [];
  const start = floatFor(session, async (now) => {
    said.push(now);
    if (isBroken) throw new Error("no daemon");
    return answer;
  });
  const { end } = session.begin("1", true);
  const { place: _, count: __, ...seen } = view;
  views = [{ ...seen, at: Date.now() }];
  return {
    end,
    said,
    show,
    start,
    session,
    look: source.look,
    pictures: () => said.flatMap((now) => now.picture?.data ?? []),
    set: (next: {
      answer?: FloatAnswer;
      picture?: string;
      views?: View[];
      closed?: string[];
      isBroken?: boolean;
      doing?: string | undefined;
    }) => {
      if ("doing" in next) ({ doing } = next);
      closed = next.closed ?? closed;
      isBroken = next.isBroken ?? isBroken;
      answer = next.answer ?? answer;
      picture = next.picture ?? picture;
      views = next.views ?? views;
    },
  };
}

it("sends pictures only while they are wanted, and each once", async () => {
  const { start, said, look, pictures, set } = server();
  start();
  start();
  await vi.advanceTimersByTimeAsync(1000);
  expect(said.length).toBeGreaterThanOrEqual(2);
  expect(said.length).toBeLessThanOrEqual(4);
  expect(said.at(-1)).toMatchObject({ view: { id: "w", place: 1, count: 1 } });
  expect(look).not.toHaveBeenCalled();
  set({ answer: { wants: true } });
  await vi.advanceTimersByTimeAsync(1000);
  expect(pictures()).toEqual(["one"]);
  set({ picture: "two" });
  await vi.advanceTimersByTimeAsync(300);
  expect(pictures()).toEqual(["one", "two"]);
  const before = said.length;
  await vi.advanceTimersByTimeAsync(1000);
  // Often enough for the overlay to know that it is still there.
  expect(said.length - before).toBeGreaterThanOrEqual(3);
  set({ answer: { wants: false } });
  await vi.advanceTimersByTimeAsync(3000);
  const { length } = vi.mocked(look).mock.calls;
  set({ picture: "three" });
  await vi.advanceTimersByTimeAsync(1000);
  expect(pictures()).toEqual(["one", "two"]);
  expect(look).toHaveBeenCalledTimes(length);
});

it("sends a picture again that came too late to be shown", async () => {
  const { start, pictures, set } = server();
  set({ answer: { wants: true, isPast: true } });
  start();
  await vi.advanceTimersByTimeAsync(700);
  const { length } = pictures();
  expect(length).toBeGreaterThan(1);
  expect(length).toBeLessThan(5);
  set({ answer: { wants: true } });
  await vi.advanceTimersByTimeAsync(2000);
  expect(pictures().length).toBeLessThanOrEqual(length + 1);
});

it("says that the last picture has to go when the agent is in another view and the user has the last one", async () => {
  const { start, said, set } = server();
  const view = { kind: "window", title: "Notes", state: "live" } as const;
  const notes = { ...view, id: "w", at: Date.now() };
  const next = { ...view, id: "x", at: Date.now() + 1 };
  set({ answer: { wants: true } });
  start();
  await vi.advanceTimersByTimeAsync(600);
  set({ views: [notes, next] });
  await vi.advanceTimersByTimeAsync(600);
  expect(said.at(-1)).toMatchObject({ view: { id: "x" } });
  expect(said.some((now) => now.mustClear)).toBe(false);
  const { length } = said;
  set({
    views: [
      { ...next, state: "held" },
      { ...notes, at: Date.now() + 2 },
    ],
  });
  await vi.advanceTimersByTimeAsync(600);
  const after = said.slice(length);
  expect(after.filter((now) => now.mustClear)).toHaveLength(1);
  expect(after.find((now) => now.view?.id === "w")).toMatchObject({ mustClear: true });
});

it("takes the last picture away before it is about the next view", async () => {
  const { floats, heard } = daemon();
  const tab = { ...view, id: "t", kind: "tab" } as const;
  await floats.say({ ...state, view: tab, picture });
  await floats.say({ ...state, mustClear: true });
  expect(heard.slice(1)).toMatchObject([
    ["a", undefined],
    ["a", { view: "w" }],
  ]);
  await floats.say({ ...state, mustClear: true });
  expect(heard).toHaveLength(4);
  // Also when the next one is there: the overlay may be about to show another session's.
  await floats.say({ ...state, view: tab, picture });
  await floats.say({ ...state, picture, mustClear: true });
  expect(heard.slice(5)).toMatchObject([
    ["a", undefined],
    ["a", { view: "w", picture }],
  ]);
});

it.each([
  ["comes too late", { wants: true, isPast: true }],
  ["is not wanted any more", { wants: false }],
] as const)("says that a picture has to go also when the one after it %s", async (_, late) => {
  const { start, said, set } = server();
  const of = (id: string, at: number, state: View["state"] = "live") =>
    ({ id, at, state, kind: "window", title: id }) as const;
  const now = Date.now();
  set({ answer: { wants: true } });
  start();
  await vi.advanceTimersByTimeAsync(600);
  // The overlay does not take its first picture, and it is the one before that is still there.
  set({ answer: late, views: [of("w", now), of("x", now + 1)] });
  await vi.advanceTimersByTimeAsync(600);
  expect(said.at(-1)).toMatchObject({ view: { id: "x" }, mustClear: false });
  set({ views: [of("w", now, "held"), of("x", now + 1), of("y", now + 2)] });
  await vi.advanceTimersByTimeAsync(600);
  expect(said.find(({ view }) => view?.id === "y")).toMatchObject({ mustClear: true });
});

it("says what the agent is doing while the window is wanted", async () => {
  const { start, said, set } = server();
  set({ doing: "Clicking Save" });
  start();
  await vi.advanceTimersByTimeAsync(600);
  expect(said.at(-1)).not.toHaveProperty("doing");
  set({ answer: { wants: true } });
  await vi.advanceTimersByTimeAsync(1200);
  expect(said.at(-1)).toMatchObject({ doing: "Clicking Save", view: { title: "Notes" } });
  set({ doing: undefined });
  await vi.advanceTimersByTimeAsync(1200);
  expect(said.at(-1)).not.toHaveProperty("doing");
});

it("keeps what has been closed for as long as the card in the chat does, or until there is something else", async () => {
  const { start, said, session, end, set } = server();
  set({ answer: { wants: true } });
  start();
  await vi.advanceTimersByTimeAsync(600);
  set({ views: [], closed: ["w"] });
  await vi.advanceTimersByTimeAsync(300);
  let { length } = said;
  await vi.advanceTimersByTimeAsync(5000);
  expect(said.every(({ view, kept }) => (view ? !kept : kept === "w"))).toBe(true);
  // The overlay forgets who is silent for 2 seconds.
  expect(said.length - length).toBeGreaterThan(15);
  expect(said.length - length).toBeLessThan(25);
  ({ length } = said);
  set({ views: [{ id: "x", kind: "window", title: "Next", at: Date.now(), state: "live" }] });
  await vi.advanceTimersByTimeAsync(600);
  expect(said.slice(length).every((now) => now.view?.id === "x" && !now.mustClear)).toBe(true);
  expect(said.slice(length).some((now) => now.picture)).toBe(true);
  set({ views: [], closed: ["w", "x"] });
  await vi.advanceTimersByTimeAsync(9000);
  expect(said.at(-1)).not.toHaveProperty("kept");
  expect(said.at(-1)).not.toHaveProperty("view");
  // By then it has gone, and nobody has to find out any more what may stay.
  const look = vi.spyOn(session, "look");
  set({ answer: { wants: false } });
  await vi.advanceTimersByTimeAsync(2000);
  expect(look.mock.calls.length).toBeLessThan(2);
  // It still says that the work is over.
  end();
  await vi.advanceTimersByTimeAsync(92_000);
  expect(said.at(-1)).toMatchObject({ isOver: true });
});

it("misses nothing that is opened while it finds out whether all has been closed", async () => {
  const { start, said, session, set } = server();
  set({ answer: { wants: true } });
  start();
  await vi.advanceTimersByTimeAsync(600);
  const look = session.look.bind(session);
  vi.spyOn(session, "look").mockImplementation(async (ask) => {
    if (ask.ms === 0) {
      set({ views: [{ id: "x", kind: "window", title: "Next", at: Date.now(), state: "live" }] });
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    return look(ask);
  });
  set({ views: [], closed: ["w"] });
  await vi.advanceTimersByTimeAsync(1500);
  expect(said.every(({ view }) => view)).toBe(true);
  expect(said.at(-1)).toMatchObject({ view: { id: "x" } });
});

it("has nothing to show while the user has the window, and ends with the work", async () => {
  const { start, said, end, set } = server();
  start();
  await vi.advanceTimersByTimeAsync(300);
  set({ views: [{ id: "w", kind: "window", title: "Notes", at: Date.now(), state: "held" }] });
  await vi.advanceTimersByTimeAsync(600);
  expect(said.at(-1)).not.toHaveProperty("view");
  end();
  await vi.advanceTimersByTimeAsync(91_000);
  expect(said.at(-1)).toMatchObject({ isOver: true });
  const { length } = said;
  await vi.advanceTimersByTimeAsync(5000);
  expect(said).toHaveLength(length);
});

it("brings the real one to the front when the user has clicked on the picture", async () => {
  const { start, show, set } = server();
  start();
  set({ answer: { wants: true, opened: "w" } });
  await vi.advanceTimersByTimeAsync(100);
  set({ answer: { wants: true } });
  await vi.advanceTimersByTimeAsync(500);
  expect(show).toHaveBeenCalledWith("w");
});

it("says nothing for a session without work", async () => {
  const said = vi.fn(async () => ({ wants: false }));
  floatFor(new PreviewSession([]), said)();
  await vi.advanceTimersByTimeAsync(2000);
  expect(said).not.toHaveBeenCalled();
});

it.each([
  ["the user has closed the window", { answer: { wants: false, isClosed: true } }],
  ["there is no daemon", { isBroken: true }],
] as const)("rests when %s, until the agent starts something else", async (_, state) => {
  const { start, said, set } = server();
  start();
  set(state);
  await vi.advanceTimersByTimeAsync(3000);
  expect(said).toHaveLength(1);
  set({ answer: { wants: false }, isBroken: false });
  start();
  await vi.advanceTimersByTimeAsync(3000);
  expect(said.length).toBeGreaterThan(5);
});

it("goes on when the agent starts something while it is about to rest", async () => {
  const { start, said, set, session } = server();
  start();
  await vi.advanceTimersByTimeAsync(700);
  set({ answer: { wants: false, isClosed: true } });
  const glance = session.glance.bind(session);
  vi.spyOn(session, "glance").mockImplementationOnce(async () => {
    start();
    return glance();
  });
  const { length } = said;
  await vi.advanceTimersByTimeAsync(3000);
  expect(said.length).toBe(length + 2);
});
