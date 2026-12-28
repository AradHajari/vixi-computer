import { expect, it, vi } from "vitest";

import { Closings } from "../src/closings.ts";

const notes = { windowId: 11, pid: 1 };
const other = { windowId: 21, pid: 1 };

it("tells what began before a window was closed from what began after", () => {
  const closings = new Closings();
  const before = closings.count;
  expect(closings.isSince(before, notes)).toBe(false);
  closings.end(notes);
  expect(closings.isSince(before, notes)).toBe(true);
  expect(closings.isSince(before, other)).toBe(false);
  // Another app's window has its id now.
  expect(closings.isSince(before, { ...notes, pid: 2 })).toBe(false);
  expect(closings.isSince(closings.count, notes)).toBe(false);
});

it("keeps a limited number of them, and takes what is older than those for closed", () => {
  const closings = new Closings();
  const before = closings.count;
  const nth = (windowId: number) => ({ windowId, pid: 1 });
  for (let windowId = 1; windowId <= 600; windowId++) closings.end(nth(windowId));
  expect(closings.isSince(before, nth(1))).toBe(true);
  expect(closings.isSince(599, nth(600))).toBe(true);
  expect(closings.isSince(599, nth(599))).toBe(false);
  expect(closings.isSince(closings.count, nth(1))).toBe(false);
  expect(Object.values(closings).find((value) => value instanceof Map)?.size).toBe(512);
});

it("tells who waits for the end of a window once it is closed, not when it is only out of sight", () => {
  const closings = new Closings();
  const [ofNotes, ofOther] = [vi.fn(), vi.fn()];
  const unwatch = closings.watch(notes, ofNotes);
  closings.watch(other, ofOther);
  closings.add(notes);
  expect(ofNotes).not.toHaveBeenCalled();
  closings.end(notes);
  expect(ofNotes).toHaveBeenCalledOnce();
  unwatch();
  closings.end(notes);
  expect(ofNotes).toHaveBeenCalledOnce();
  expect(ofOther).not.toHaveBeenCalled();
  const maps = Object.values(closings).filter((value) => value instanceof Map);
  expect(maps.map(({ size }) => size)).toEqual([1, 1]);
});
