import { describe, expect, it } from "vitest";

import { WindowMemory, imageSize } from "../src/windowMemory.ts";
import { png } from "./helpers.ts";

const bounds = { x: 100, y: 50, width: 600, height: 400 };
const [first, second] = [1, 2].map((windowId) => ({ windowId, pid: 100, bounds })) as [
  Place,
  Place,
];
type Place = Parameters<WindowMemory["record"]>[0];
const element = (index: number, label: string, x: number, role = "AXButton") => ({
  element_index: index,
  label,
  role,
  frame: { x, y: 60, w: 40, h: 20 },
});
const read = (snapshot: string, elements: object[], generation = 0) => ({
  data: { snapshot_id: snapshot, elements },
  generation,
});
const nothing = { data: {}, generation: 0 };

describe("window memory", () => {
  it("knows where something is, by ref or by role and name, exact names first", () => {
    const memory = new WindowMemory();
    memory.record(first, read("s1", [element(4, "Save as", 200), element(5, "Save", 300)]));
    const at = (args: object) => memory.target(1, "click", args as never, bounds).at;
    expect(at({ ref: "e2" })).toEqual({ x: 220, y: 20 });
    expect(at({ name: "save" })).toEqual({ x: 220, y: 20 });
    expect(at({ name: "save a" })).toEqual({ x: 120, y: 20 });
    expect(at({ role: "text field", name: "Save" })).toBeUndefined();
    expect(at({ ref: "e9" })).toBeUndefined();
  });

  it("takes a name for that of a field, not of the text beside it", () => {
    const memory = new WindowMemory();
    const text = { role: "AXStaticText", label: "Name", frame: { x: 200, y: 60, w: 40, h: 20 } };
    memory.record(first, read("s1", [text, element(1, "Name", 300, "AXTextField")]));
    expect(memory.find(1, { name: "Name" }).map(({ role }) => role)).toEqual(["textfield"]);
  });

  it("keeps a ref for as long as the thing is there, and never gives it to another", () => {
    const memory = new WindowMemory();
    const token = (ref: string) => {
      const [node] = memory.find(1, { ref });
      return node && memory.token(1, node);
    };
    memory.record(first, read("s1", [element(1, "Save", 200), element(2, "Name", 300)]));
    memory.record(first, read("s2", [element(1, "New", 100), element(2, "Name", 300)]));
    expect([token("e1"), token("e2"), token("e3")]).toEqual([undefined, "s2:2", "s2:1"]);
    memory.record(second, read("s3", [element(1, "Save", 200)]));
    expect([memory.windowOf("e2"), memory.windowOf("e4"), memory.windowOf("e1")]).toEqual([
      1,
      2,
      undefined,
    ]);
  });

  it("tells changes from what the agent was told, not from what Vixi read in between", () => {
    const memory = new WindowMemory();
    memory.record(first, read("s1", [element(1, "Save", 200)]));
    memory.record(first, read("s2", [element(1, "Saving", 200)]), false);
    const { before, after } = memory.record(first, read("s3", [element(1, "Saved", 200)]));
    expect([before, after].map((outline) => outline?.nodes[0]?.label)).toEqual(["Save", "Saved"]);
  });

  it("gives a ref back that the agent still knows when Vixi saw something else in between", () => {
    const memory = new WindowMemory();
    memory.record(first, read("s1", [element(1, "Save", 200)]));
    memory.record(first, read("s2", [element(1, "Saving", 200)]), false);
    const { after } = memory.record(first, read("s3", [element(1, "Save", 200)]));
    expect(after.nodes[0]!.ref).toBe("e1");
  });

  it("does not hand the driver a row it counted before it was started again", () => {
    const memory = new WindowMemory();
    memory.record(first, read("s1", [element(1, "Save", 200)]));
    expect([memory.isCurrent(1, 0), memory.isCurrent(1, 1)]).toEqual([true, false]);
    // From a read that was still under way when the driver was started again.
    memory.record(first, read("s2", [element(1, "Save", 200)], 0));
    expect(memory.isCurrent(1, 1)).toBe(false);
  });

  it("knows nothing of a closed window when its id is used again", () => {
    const memory = new WindowMemory();
    memory.record(first, read("s1", [element(1, "Save", 200)]));
    memory.recordShot(1, { width: 1200, height: 800 }, "a", bounds);
    memory.record({ ...first, pid: 200 }, read("s2", [element(1, "Save", 200)]));
    expect(memory.shot(1, bounds)).toBeUndefined();
    expect([memory.windowOf("e1"), memory.windowOf("e2")]).toEqual([undefined, 1]);
  });

  it("does not take a role for the name of the one thing that has none", () => {
    const memory = new WindowMemory();
    memory.record(first, read("s1", [element(1, "Save", 200), element(2, "", 300)]));
    expect(memory.find(1, { role: "button" })).toHaveLength(2);
  });

  it("knows the password fields, by what the system says before what they are called", () => {
    const memory = new WindowMemory();
    const secure = { ...element(2, "Code", 300, "AXTextField"), subrole: "AXSecureTextField" };
    const plain = [element(1, "Code", 200, "AXTextField"), element(3, "Name", 400, "AXTextField")];
    const pin = element(4, "Your PIN", 500, "Edit");
    memory.record(first, read("s1", [...plain, secure, pin]));
    const is = (args: object) => memory.isPassword(1, args as never);
    expect(["e1", "e2", "e3", "e4"].map((ref) => is({ ref }))).toEqual([false, false, true, true]);
    expect([is({ name: "Code" }), is({ name: "Name" }), is({ name: "Other" })]).toEqual([
      true,
      false,
      undefined,
    ]);
  });

  it("remembers where the last click was for typing, until a key or menu may have moved the focus", () => {
    const memory = new WindowMemory();
    memory.record(first, read("s1", [element(1, "Save", 200)]));
    memory.recordShot(1, { width: 1200, height: 800 }, "a", bounds);
    const at = (tool: string, args = {}) => memory.target(1, tool, args, bounds).last;
    at("click", { x: 20, y: 40 });
    expect(at("type", { text: "a" })).toEqual({ x: 10, y: 20 });
    expect(at("type", { text: "b" })).toEqual({ x: 10, y: 20 });
    at("press", { key: "tab" });
    expect(at("type", { text: "c" })).toBeUndefined();
  });

  it("knows where the mouse was for keys in a window that says nothing about itself", () => {
    const memory = new WindowMemory();
    const last = () => {
      memory.recordShot(1, { width: 600, height: 400 }, "a", bounds);
      memory.target(1, "click", { x: 20, y: 40 }, bounds);
      return memory.target(1, "press", { key: "tab" }, bounds).last;
    };
    memory.record(first, nothing);
    expect(last()).toEqual({ x: 20, y: 40 });
    memory.record(first, read("s1", [element(1, "Save", 200)]));
    expect(last()).toBeUndefined();
  });

  it("forgets the size of a screenshot when the window has another one", () => {
    const memory = new WindowMemory();
    const size = { width: 1200, height: 800 };
    memory.record(first, nothing);
    expect(memory.recordShot(1, size, "a", bounds)).toBe(true);
    expect(memory.recordShot(1, size, "a", bounds)).toBe(false);
    expect(memory.toPoint(1, 100, 100, bounds)).toEqual({ x: 50, y: 50 });
    expect(memory.toPoint(1, 100, 100, { ...bounds, width: 700 })).toBeUndefined();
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
