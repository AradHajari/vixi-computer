import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { NativeOverlay, type OverlayEvent } from "../src/overlay.ts";
import { languageOf } from "../src/words.ts";

/** An overlay process whose answers the test writes. */
function process() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    kill: vi.fn(() => true),
  });
  const sent: Array<Record<string, unknown>> = [];
  child.stdin.on("data", (chunk) => {
    for (const line of String(chunk).trim().split("\n")) sent.push(JSON.parse(line));
  });
  return {
    child,
    sent,
    says: (message: object) => child.stdout.write(`${JSON.stringify(message)}\n`),
  };
}

function overlay() {
  const processes: Array<ReturnType<typeof process>> = [];
  const client = new NativeOverlay(undefined, () => {
    processes.push(process());
    return processes.at(-1)!.child;
  });
  const events: OverlayEvent[] = [];
  client.onEvent((event) => events.push(event));
  return { client, processes, events };
}

const cursor = { action: "click", label: "Clicking Save", at: { x: 1, y: 2 } } as const;

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("the overlay's client", () => {
  it("starts the overlay with the first window, and never for a cursor alone", async () => {
    const { client, processes } = overlay();
    expect(await client.cursor(1, cursor)).toEqual({ ms: 0, visible: false });
    expect(processes).toHaveLength(0);
    client.set(1, "active", "Notes");
    await vi.advanceTimersByTimeAsync(0);
    expect(processes[0]!.sent).toEqual([{ op: "set", windowId: 1, state: "active", app: "Notes" }]);
  });

  it("speaks the user's language from the first window on", async () => {
    const { child, sent } = process();
    new NativeOverlay(languageOf("ar-EG"), () => child).set(1, "active", "Notes");
    await vi.advanceTimersByTimeAsync(0);
    expect(sent.map((message) => message.op)).toEqual(["strings", "set"]);
    expect(sent[0]!.strings).toMatchObject({ using: "يستخدم Vixi هذه النافذة", rtl: true });
  });

  it("matches each answer to its question", async () => {
    const { client, processes } = overlay();
    client.set(1, "active", "Notes");
    const both = [client.cursor(1, cursor), client.cursor(1, cursor)];
    const { says } = processes[0]!;
    says({ event: "cursor", id: 2, ms: 20, visible: false });
    says({ event: "cursor", id: 1, ms: 10, visible: true });
    says({ nonsense: true });
    expect(await Promise.all(both)).toEqual([
      { ms: 10, visible: true },
      { ms: 20, visible: false },
    ]);
  });

  it("asks whether the floating window needs pictures, also without any window of its own", async () => {
    const { client, processes, events } = overlay();
    expect(await client.float("a")).toBe(false);
    expect(processes).toHaveLength(0);
    const about = { from: 42, card: 1, view: "t", kind: "tab", title: "Shop" } as const;
    const chat = { hasCard: true, isWatched: false, isLost: false };
    const asked = client.float("a", { ...about, ...chat, at: 1, place: 1, count: 1 });
    const { sent, says } = processes[0]!;
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toMatchObject([{ op: "float", id: 1, chat: "a", ...about }]);
    says({ event: "float", id: 1, wants: true });
    expect(await asked).toBe(true);
    void client.float("a");
    const button = { event: "float_button", chat: "a", card: 1, view: "t", action: "close" };
    says(button);
    await vi.advanceTimersByTimeAsync(0);
    expect(sent.at(-1)).toEqual({ op: "float", chat: "a" });
    expect(events).toEqual([button]);
  });

  it("carries on without an overlay that does not answer or has died", async () => {
    const { client, processes, events } = overlay();
    client.set(1, "active", "Notes");
    const silent = client.cursor(1, cursor);
    await vi.advanceTimersByTimeAsync(1500);
    expect(await silent).toEqual({ ms: 0, visible: false });

    const dying = client.cursor(1, cursor);
    processes[0]!.child.emit("exit");
    expect(await dying).toEqual({ ms: 0, visible: false });
    expect(events).toEqual([{ event: "disconnected" }]);
  });

  it("lets real clicks through again after a crash while they are being sent", async () => {
    const { client, processes } = overlay();
    client.set(1, "active", "Notes");
    client.interactive(false);
    processes[0]!.child.emit("exit");
    await vi.advanceTimersByTimeAsync(1000);
    client.set(1, "active", "Notes");
    client.interactive(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(processes[1]!.sent.filter(({ op }) => op === "interactive")).toEqual([
      { op: "interactive", on: false },
      { op: "interactive", on: true },
    ]);
  });

  it("starts a new one after a crash, but not over and over", async () => {
    const { client, processes, events } = overlay();
    client.set(1, "active", "Notes");
    processes[0]!.child.emit("exit");
    expect(events).toHaveLength(1);
    client.set(1, "active", "Notes");
    expect(processes).toHaveLength(1);
    // Now it may, and everything there is has to be drawn again.
    await vi.advanceTimersByTimeAsync(1000);
    expect(events).toEqual([{ event: "disconnected" }, { event: "disconnected" }]);
    client.set(1, "active", "Notes");
    expect(processes).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(5000);
    expect(events).toHaveLength(2);
  });

  it("passes on buttons and closed windows, also when a line comes in pieces", async () => {
    const { client, processes, events } = overlay();
    client.set(1, "active", "Notes");
    const { child, says } = processes[0]!;
    child.stdout.write('{"event":"button","windowId":1,');
    child.stdout.write('"action":"stop"}\n');
    says({ event: "window_closed", windowId: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toEqual([
      { event: "button", windowId: 1, action: "stop" },
      { event: "window_closed", windowId: 1 },
    ]);
  });
});
