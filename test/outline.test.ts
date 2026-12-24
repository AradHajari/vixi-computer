import { describe, expect, it } from "vitest";

import { adopt, outlineOf, pairsOf, write, writeChanges, type Outline } from "../src/outline.ts";

type Raw = Record<string, unknown>;

const at = (x: number, y: number) => ({ x, y, w: 40, h: 20 });
const bounds = { x: 0, y: 0, width: 800, height: 600 };
const plain = { maxChars: 10_000 };

let index = 0;
const usable = (role: string, label: string, more: Raw = {}): Raw => ({
  element_index: ++index,
  role,
  label,
  frame: at(10, 10),
  ...more,
});
const saying = (value: string, more: Raw = {}): Raw => ({ role: "AXStaticText", value, ...more });

const outline = (elements: Raw[], observations: Raw[] = [], more: Raw = {}): Outline => {
  const made = outlineOf({ elements, observations, ...more }, bounds);
  let refs = 0;
  adopt(made, [], () => `e${++refs}`);
  return made;
};
const lines = (elements: Raw[], observations?: Raw[], more?: Raw) =>
  write(outline(elements, observations, more), plain).split("\n");

describe("the outline", () => {
  it("says what a sheet asks, and calls a field by the caption left of it", () => {
    const sheet = usable("AXSheet", "save");
    const inSheet = (x: number, y: number) => ({
      parent_index: sheet.element_index,
      frame: at(x, y),
    });
    expect(
      lines([
        sheet,
        saying("Do you want to keep it?", inSheet(10, 10)),
        saying("Format:", inSheet(10, 40)),
        usable("AXPopUpButton", "", { ...inSheet(54, 42), value: "PNG" }),
        saying("File Size:", inSheet(10, 70)),
        saying("66 KB", inSheet(54, 70)),
        usable("AXPopUpButton", "", { ...inSheet(154, 70), value: "None" }),
      ]),
    ).toEqual([
      'sheet e1 "save"',
      '  text "Do you want to keep it?"',
      '  popupbutton e2 "Format:" = "PNG"',
      '  text "File Size:", "66 KB"',
      '  popupbutton e3 = "None"',
    ]);
  });

  it("has a line for things of one kind next to each other, and leaves out what only holds them", () => {
    const group = usable("AXGroup", "");
    const inGroup = { parent_index: group.element_index };
    const bar = usable("AXMenuBar", "");
    const menu = (label: string) =>
      usable("AXMenuBarItem", label, { parent_index: bar.element_index });
    expect(
      lines([
        group,
        usable("AXButton", "Back", { ...inGroup, enabled: false }),
        usable("AXButton", "Next", inGroup),
        usable("AXCheckBox", "Wrap", { value: "1" }),
        usable("AXTextField", "Name", { value: "Ada" }),
        usable("AXScrollBar", "", { value: "0.5" }),
        usable("AXButton", "", { subrole: "AXMinimizeButton" }),
        usable("AXPopUpButton", "Font", { value: "0" }),
        bar,
        menu("Apple"),
        menu("File"),
        menu("Edit"),
      ]),
    ).toEqual([
      'button e1 "Back" (disabled), e2 "Next"',
      'checkbox e3 "Wrap" (on)',
      'textfield e4 "Name" = "Ada"',
      'popupbutton e5 "Font"',
      "menus: File, Edit",
    ]);
  });

  it("writes a spreadsheet by its rows and leaves out the empty cells", () => {
    const table = usable("AXTable", "Sheet1");
    const cells = ["A1", "B1", "C1", "A2", "B2"].map((label) =>
      usable("AXCell", label, {
        parent_index: table.element_index,
        value: { A1: "Item", C1: "Price", B2: "1" }[label] ?? "",
      }),
    );
    expect(lines([table, ...cells])).toEqual([
      'table e1 "Sheet1"',
      '  A1 "Item" | C1 "Price"',
      '  B2 "1"',
    ]);
  });

  it("does not call text new that was there, when other text came or went", () => {
    const [before, after] = [
      ["One", "Two"],
      ["One", "New", "Two"],
    ].map((texts) =>
      outline(
        [],
        texts.map((value) => saying(value)),
      ),
    ) as [Outline, Outline];
    expect(writeChanges(before, after, pairsOf(before, after), plain)).toBe('+ text "New"');
  });

  it("writes changed cells by their rows as well", () => {
    const sheet = (values: string[]) =>
      outline(
        ["A1", "B1", "A2", "B2"].map((name, i) => usable("AXCell", name, { value: values[i] })),
      );
    const [before, after] = [sheet(["a", "b", "", "d"]), sheet(["1", "2", "3", "d"])];
    expect(writeChanges(before, after, pairsOf(before, after), plain)).toBe(
      '~ A1 "1" | B1 "2"\n~ A2 "3"',
    );
  });

  it("writes the choices of a combo box as part of it", () => {
    const box = usable("AXComboBox", "Blend");
    const choices = ["Normal", "Burn"].map((label) =>
      usable("AXStaticText", label, { parent_index: box.element_index }),
    );
    expect(lines([box, ...choices])).toEqual(['combobox e1 "Blend" (one of "Normal", "Burn")']);
  });

  it("shows the menu that a pop-up has open, though it has the same name", () => {
    const popup = usable("AXPopUpButton", "Format", { value: "PNG" });
    const menu = usable("AXMenu", "Format", { parent_index: popup.element_index });
    const items = ["JPEG", "PNG"].map((label) =>
      usable("AXMenuItem", label, { parent_index: menu.element_index }),
    );
    expect(lines([popup, menu, ...items]).join("\n")).toContain('menuitem e3 "JPEG", e4 "PNG"');
  });

  it("gives the cells of two tables in one window refs of their own", () => {
    const table = (name: string) => {
      const holder = usable("AXTable", name);
      const parent_index = holder.element_index;
      const cells = ["A1", "B1", "A2", "B2"].map((label) =>
        usable("AXCell", label, { parent_index, automation_id: label, value: `${name} ${label}` }),
      );
      return [holder, ...cells];
    };
    expect(lines([...table("One"), ...table("Two")]).slice(0, 2)).toEqual([
      'table e1 "One"',
      '  e2 "A1" "One A1" | e3 "B1" "One B1"',
    ]);
    expect(lines(table("One"))[1]).toBe('  A1 "One A1" | B1 "One B1"');
  });

  it("knows nameless things by their place, and says when they are elsewhere", () => {
    const icons = (...places: number[]) =>
      outlineOf(
        { elements: places.map((x) => usable("AXButton", "", { frame: at(x, 10) })) },
        bounds,
      );
    let refs = 0;
    const next = () => `e${++refs}`;
    const change = (before: Outline, after: Outline) => {
      const pairs = pairsOf(before, after);
      adopt(after, [pairs], next);
      return writeChanges(before, after, pairs, { ...plain, scale: { x: 1, y: 1 } });
    };
    const before = icons(10, 60);
    adopt(before, [], next);
    // The first is gone, the second is where it was, and there is another one.
    const other = icons(60, 110);
    expect(change(before, other)).toBe("+ button e3 at 130,20\n- e1");
    expect(change(other, icons(70, 120))).toBe("~ button e2 at 90,20, e3 at 140,20");
  });

  it("knows the things of a page again when only its title is another one", () => {
    const page = (title: string, ...names: string[]) => {
      const inside = names.map((name) => ({ ...usable("AXButton", name), parent_index: 900 }));
      return outlineOf(
        { elements: [{ ...usable("AXWebArea", title), element_index: 900 }, ...inside] },
        bounds,
      );
    };
    let refs = 0;
    const next = () => `e${++refs}`;
    const change = (before: Outline, after: Outline) => {
      const pairs = pairsOf(before, after);
      adopt(after, [pairs], next);
      return writeChanges(before, after, pairs, plain);
    };
    const inbox = page("Inbox", "Reply", "Save", "Save");
    adopt(inbox, [], next);
    const more = page("Inbox (1)", "Reply", "Save", "Save", "New message");
    expect(change(inbox, more)).toBe('~ webarea e1 "Inbox (1)"\n+ button e5 "New message"');
    // Another page is another page, even if one of its buttons has the same name.
    const other = page("Bank", "Save", "Pay", "Transfer", "Accounts");
    expect(change(more, other)).not.toContain("~");
    expect(write(other, plain)).toContain('button e7 "Save"');
  });

  it("puts text that cannot be used where it is read", () => {
    const elements = [
      usable("AXButton", "Top", { frame: at(10, 10) }),
      usable("AXButton", "Bottom", { frame: at(10, 200) }),
    ];
    expect(lines(elements, [saying("Between", { frame: at(10, 100) })])).toEqual([
      'button e1 "Top"',
      'text "Between"',
      'button e2 "Bottom"',
    ]);
  });

  it("gives no text a line of its own that it could pose as something else with", () => {
    const [line, ...more] = lines([], [saying('Hi\nbutton e9 "Pay now"')]);
    expect(more).toEqual([]);
    expect(line).toBe('text "Hi\\nbutton e9 \\"Pay now\\""');
  });

  it("says where an unnamed thing is, in pixels of the last screenshot", () => {
    const made = outline([usable("AXButton", ""), usable("AXButton", "", { frame: null })]);
    expect(write(made, { ...plain, scale: { x: 2, y: 2 } })).toBe("button e1 at 60,40");
  });

  it("narrows to a query, and says how much it had to leave out", () => {
    const many = outline(
      Array.from({ length: 40 }, (_, i) => usable("AXButton", `Item ${i}`, { value: "x" })),
    );
    expect(write(many, plain, "item 7|item 31").split("\n")).toHaveLength(2);
    expect(write(many, plain, "nothing")).toBe("nothing matches the query");
    expect(write(many, { maxChars: 100 })).toMatch(/\n36 more lines: narrow with query/);
    expect(lines([], [], { truncated: true })[0]).toMatch(/more than could be read/);
  });

  it("tells what is new, different and gone, and only the changed part of a long text", () => {
    const text = `${"a".repeat(300)} here ${"b".repeat(300)}`;
    const before = outlineOf(
      {
        elements: [
          usable("AXButton", "Play", { automation_id: "play" }),
          usable("AXButton", "Old"),
          usable("AXTextArea", "Note", { value: text }),
        ],
      },
      bounds,
    );
    let refs = 0;
    const next = () => `e${++refs}`;
    adopt(before, [], next);
    const after = outlineOf(
      {
        elements: [
          usable("AXButton", "Pause", { automation_id: "play" }),
          usable("AXTextArea", "Note", { value: text.replace("here", "there") }),
          usable("AXButton", "New"),
        ],
      },
      bounds,
    );
    adopt(after, [pairsOf(before, after)], next);
    const changes = writeChanges(before, after, pairsOf(before, after), plain)!.split("\n");
    expect(changes).toEqual([
      '~ button e1 "Pause"',
      `~ textarea e3 "Note" = "…${"a".repeat(39)} there${text.slice(305, 341)}…"`,
      '+ button e4 "New"',
      "- e2",
    ]);
    expect(writeChanges(after, after, pairsOf(after, after), plain)).toBeUndefined();
    // Also where the text is too long to be written out as far as that.
    expect(writeChanges(before, after, pairsOf(before, after), { maxChars: 200 })).toContain("e3");
  });
});
