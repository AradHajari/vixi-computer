import { expect, it } from "vitest";

import { Closings } from "../src/closings.ts";

it("tells what began before a window was closed from what began after", () => {
  const closings = new Closings();
  const before = closings.count;
  expect(closings.isSince(before, 11)).toBe(false);
  closings.add(11);
  expect(closings.isSince(before, 11)).toBe(true);
  expect(closings.isSince(before, 21)).toBe(false);
  expect(closings.isSince(closings.count, 11)).toBe(false);
});

it("keeps a limited number of them, and takes what is older than those for closed", () => {
  const closings = new Closings();
  const before = closings.count;
  for (let windowId = 1; windowId <= 600; windowId++) closings.add(windowId);
  expect(closings.isSince(before, 1)).toBe(true);
  expect(closings.isSince(599, 600)).toBe(true);
  expect(closings.isSince(599, 599)).toBe(false);
  expect(closings.isSince(closings.count, 1)).toBe(false);
  expect(Object.values(closings).find((value) => value instanceof Map)?.size).toBe(512);
});

it("ends what is being sent to a window when that is closed, and nothing else", () => {
  const closings = new Closings();
  const [notes, other] = [closings.signal(11), closings.signal(21)];
  closings.add(11);
  expect([notes.aborted, other.aborted]).toEqual([true, false]);
  expect(closings.signal(11).aborted).toBe(false);
});
