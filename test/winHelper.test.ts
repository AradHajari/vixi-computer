import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { expect, it } from "vitest";

import { WinHelperClient } from "../src/winHelper.ts";

it("multiplexes large pictures, other windows and focus replies on the Windows helper", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdin, stdout, kill: () => true });
  const helper = new WinHelperClient({ spawn: () => child });
  const request = {
    pid: 42,
    windowId: 77,
    overlay: 31,
    hash: "before",
    sharp: false,
    ms: 250.5,
    px: 700,
    era: "1.0",
  };
  const shot = {
    title: "Notes",
    hash: "after",
    sharp: false,
    width: 866,
    corner: 0.008,
    mime: "image/jpeg",
    data: "A".repeat(900_000),
  };
  const received: unknown[] = [];
  stdin.on("data", (chunk: Buffer) => {
    received.push(JSON.parse(chunk.toString()));
    if (received.length !== 3) return;
    const reply = (id: number, value: unknown) => JSON.stringify({ id, ok: true, value }) + "\n";
    // The first look is still waiting. A normal reply must keep its own size limit.
    stdout.write(reply(2, { here: false, extra: shot.data }));
    stdout.write(reply(2, { here: true }));
    const picture = reply(1, shot);
    stdout.write(picture.slice(0, 700_000));
    stdout.write(picture.slice(700_000) + reply(3, { gone: true }));
  });
  const picture = helper.look(request);
  const focus = helper.focus({ pid: 42, windowId: 77 });
  const gone = helper.look({ pid: 42, windowId: 88, ms: 0, px: 700, era: "1.0" });
  stdout.write('{"event":"ready"}\n');
  try {
    expect(await focus).toEqual({ here: true });
    expect(await picture).toEqual(shot);
    expect(await gone).toEqual({ gone: true });
    expect(received).toEqual([
      { id: 1, op: "look", ...request },
      { id: 2, op: "focus", window: { pid: 42, windowId: 77 } },
      { id: 3, op: "look", pid: 42, windowId: 88, ms: 0, px: 700, era: "1.0" },
    ]);
  } finally {
    helper.close();
  }
});

it("cancels a pending Windows look when its viewer disconnects", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdin, stdout, kill: () => true });
  const helper = new WinHelperClient({ spawn: () => child });
  const abort = new AbortController();
  const sent: unknown[] = [];
  stdin.on("data", (chunk: Buffer) => {
    sent.push(JSON.parse(chunk.toString()));
    if (sent.length === 1) queueMicrotask(() => abort.abort());
  });
  const request = { pid: 42, windowId: 77, ms: 5000, px: 700, era: "1.0" };
  const look = helper.look(request, abort.signal);
  stdout.write('{"event":"ready"}\n');
  try {
    await expect(look).rejects.toThrow("stopped");
    expect(sent).toEqual([
      { id: 1, op: "look", ...request },
      { id: 2, op: "cancel", requestId: 1 },
    ]);
  } finally {
    helper.close();
  }
});
