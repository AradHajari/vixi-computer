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
  const floats = new Floats(overlay, () => ({ pid: 7, windowId: 11 }) as AppWindow);
  const press = (action: "open" | "close" | "off") =>
    emit({ event: "float_button", chat: "a", action });
  return { floats, heard, press };
}

it("tells the overlay which window it is about, and that there is nothing any more", async () => {
  const { floats, heard } = daemon();
  expect(await floats.say(state)).toEqual({ wants: true });
  const message = { from: 42, isWatched: false, view: "w", title: "Notes", pid: 7, windowId: 11 };
  expect(heard).toMatchObject([["a", message]]);
  const { view: _, ...nothing } = state;
  expect(await floats.say(nothing)).toEqual({ wants: false });
  expect(heard.at(-1)).toEqual(["a", undefined]);
});

it("stays closed for the rest of the reply, and off until it is turned on again", async () => {
  const { floats, press } = daemon();
  await floats.say(state);
  press("close");
  expect(await floats.say(state)).toEqual({ wants: false });
  expect(await floats.say({ ...state, card: 2 })).toEqual({ wants: true });
  press("off");
  expect(isFloatOff()).toBe(true);
  expect(await floats.say({ ...state, card: 3 })).toEqual({ wants: false });
});

it("passes a click on the picture on to its own session, once", async () => {
  const { floats, press } = daemon();
  await floats.say(state);
  press("open");
  expect(await floats.say({ ...state, threadId: "b" })).toEqual({ wants: true });
  expect(await floats.say(state)).toEqual({ wants: true, isOpened: true });
  expect(await floats.say(state)).toEqual({ wants: true });
});

/** A session in a window that shows `picture`, and what it says to a daemon that answers `answer`. */
function server() {
  let picture = "one";
  let views: View[] = [];
  const show = vi.fn(async () => undefined);
  const source: Source = {
    views: async () => views,
    look: vi.fn(async (_, seen, ms): Promise<Look> => {
      for (const end = Date.now() + ms; seen?.hash === picture && Date.now() < end;)
        await new Promise((resolve) => setTimeout(resolve, 20));
      const isNew = seen?.hash !== picture;
      const data = { mime: "image/jpeg", data: picture } as const;
      return { state: "live", hash: picture, sharp: false, ...(isNew ? { picture: data } : {}) };
    }),
    show,
  };
  const session = new PreviewSession([source]);
  let answer: FloatAnswer = { wants: false };
  const said: Array<Parameters<Parameters<typeof floatFor>[1]>[0]> = [];
  const start = floatFor(session, async (now) => {
    said.push(now);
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
    look: source.look,
    pictures: () => said.flatMap((now) => now.picture?.data ?? []),
    set: (next: { answer?: FloatAnswer; picture?: string; views?: View[] }) => {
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
  expect(said.length).toBeGreaterThanOrEqual(4);
  expect(said.length).toBeLessThanOrEqual(6);
  expect(said.at(-1)).toMatchObject({ view: { id: "w", place: 1, count: 1 } });
  expect(look).not.toHaveBeenCalled();
  set({ answer: { wants: true } });
  await vi.advanceTimersByTimeAsync(1000);
  expect(pictures()).toEqual(["one"]);
  set({ picture: "two" });
  await vi.advanceTimersByTimeAsync(300);
  expect(pictures()).toEqual(["one", "two"]);
  set({ answer: { wants: false } });
  await vi.advanceTimersByTimeAsync(3000);
  const { length } = vi.mocked(look).mock.calls;
  set({ picture: "three" });
  await vi.advanceTimersByTimeAsync(1000);
  expect(pictures()).toEqual(["one", "two"]);
  expect(look).toHaveBeenCalledTimes(length);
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
  set({ answer: { wants: true, isOpened: true } });
  await vi.advanceTimersByTimeAsync(100);
  set({ answer: { wants: true } });
  await vi.advanceTimersByTimeAsync(500);
  expect(show).toHaveBeenCalledWith("w");
});
