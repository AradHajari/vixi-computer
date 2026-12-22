import { describe, expect, it } from "vitest";

import { WindowMemory, imageSize } from "../src/windowMemory.ts";
import { png } from "./helpers.ts";

const bounds = { x: 100, y: 50, width: 600, height: 400 };
const element = (index: number, label: string, x: number, role = "AXButton") => ({
  element_index: index,
  label,
  role,
  frame: { x, y: 60, w: 40, h: 20 },
});
const read = (snapshot: string, elements: object[], more = {}) => ({
  snapshot_id: snapshot,
  window_bounds: bounds,
  elements,
  ...more,
});

describe("window memory", () => {
  it("knows where an element is, by token or by role and name", () => {
    const memory = new WindowMemory();
    memory.record(1, read("s1", [element(4, "Save as", 200), element(5, "Save", 300)]));
    const at = (args: object) => memory.target(1, "click", args as never, bounds).at;
    expect(at({ element_token: "s1:5" })).toEqual({ x: 220, y: 20 });
    expect(at({ name: "save" })).toEqual({ x: 220, y: 20 });
    expect(at({ name: "save a" })).toEqual({ x: 120, y: 20 });
    expect(at({ role: "text field", name: "Save" })).toBeUndefined();
    expect(at({ element_token: "s0:5" })).toBeUndefined();
  });

  it("keeps what a read of the changes leaves out, and replaces everything after a full one", () => {
    const memory = new WindowMemory();
    memory.record(1, read("s1", [element(1, "Save", 200), element(2, "Name", 300)]));
    memory.record(1, read("s2", [element(2, "Name", 400)], { since_status: "diff" }));
    const at = (token: string) => memory.element(1, { element_token: token })?.at?.x;
    expect([at("s1:1"), at("s2:1"), at("s2:2")]).toEqual([undefined, 120, 320]);
    memory.record(1, read("s3", [element(1, "Other", 200)]));
    expect([at("s2:1"), at("s3:1"), at("s3:2")]).toEqual([undefined, 120, undefined]);
  });

  it("knows the password fields, by what the system says before what they are called", () => {
    const memory = new WindowMemory();
    const secure = { ...element(2, "Code", 300, "AXTextField"), subrole: "AXSecureTextField" };
    const plain = [element(1, "Code", 200, "AXTextField"), element(3, "Name", 400, "AXTextField")];
    memory.record(1, read("s1", [...plain, secure, element(4, "Your PIN", 500, "Edit")]));
    const is = (args: object) => memory.isPassword(1, args as never);
    expect([1, 2, 3, 4].map((row) => is({ element_token: `s1:${row}` }))).toEqual([
      false,
      true,
      false,
      true,
    ]);
    expect([is({ name: "Code" }), is({ name: "Name" }), is({ name: "Other" })]).toEqual([
      true,
      false,
      undefined,
    ]);
  });

  it("knows where elements are when only the window list says where the window is", () => {
    const memory = new WindowMemory();
    const { window_bounds: _, ...withoutBounds } = read("s1", [element(1, "Save", 200)]);
    memory.record(1, withoutBounds, bounds);
    expect(memory.element(1, { name: "Save" })?.at).toEqual({ x: 120, y: 20 });
  });

  it("remembers where the last click was for typing, until a key or menu may have moved the focus", () => {
    const memory = new WindowMemory();
    memory.record(1, read("s1", [element(1, "Name", 200)]), bounds, { width: 1200, height: 800 });
    const at = (tool: string, args = {}) => memory.target(1, tool, args, bounds).last;
    at("click", { x: 20, y: 40 });
    expect(at("type_text", { text: "a" })).toEqual({ x: 10, y: 20 });
    expect(at("type_text", { text: "b" })).toEqual({ x: 10, y: 20 });
    at("press_key", { key: "tab" });
    expect(at("type_text", { text: "c" })).toBeUndefined();
  });

  it("reads the size of a PNG and of a JPEG, and survives anything else", () => {
    expect(imageSize(png(1280, 800))).toEqual({ width: 1280, height: 800 });
    const app0 = [0xff, 0xe0, 0x00, 0x04, 0x00, 0x00];
    const frame = [0xff, 0xc0, 0x00, 0x0b, 0x08, 0x03, 0x20, 0x05, 0x00, 0x01, 0x00, 0x00];
    const jpeg = Buffer.from([0xff, 0xd8, ...app0, ...frame]).toString("base64");
    expect(imageSize(jpeg)).toEqual({ width: 1280, height: 800 });
    expect(imageSize("AAAA")).toEqual({ width: 0, height: 0 });
  });
});
