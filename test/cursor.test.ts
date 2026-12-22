import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { describeStep, safeName } from "../src/labels.ts";
import { ENGLISH, languageOf, pickLanguage } from "../src/words.ts";
import table from "../src/words.json" with { type: "json" };
import { answer, settle, world } from "./helpers.ts";

const click = (args: Record<string, unknown>) => ({ tool: "click", args });

describe("the cursor and the action are one motion", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("acts when the cursor has arrived, step by step", async () => {
    const { call, log } = world({ glideMs: 400 });
    await call("computer_observe", { app: "Notes" });
    log.length = 0;
    const acting = call("computer_act", {
      app: "Notes",
      steps: [click({ name: "Save" }), click({ name: "Search" })],
    });
    const steps = () => log.filter((entry) => /run_steps|cursor/.test(entry));
    await vi.advanceTimersByTimeAsync(399);
    expect(steps()).toEqual(["cursor Clicking Save"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(steps()).toEqual(["cursor Clicking Save", "run_steps", "cursor Clicking Search"]);
    await vi.advanceTimersByTimeAsync(400);
    expect((await acting).status).toBe("ok");
    expect(steps().at(-1)).toBe("run_steps");
  });

  it("does not wait when nobody can see the window", async () => {
    const { call, of } = world({ visible: false, glideMs: 400 });
    const steps = [click({ name: "Save" }), click({ name: "Search" }), click({ name: "Save" })];
    const acting = call("computer_act", { app: "Notes", steps });
    await settle();
    expect((await acting).status).toBe("ok");
    expect(of("run_steps")).toHaveLength(3);
  });

  it("never waits longer than 0.8 s, whatever the overlay says", async () => {
    const { call, of } = world({ glideMs: 60_000 });
    void call("computer_act", { app: "Notes", steps: [click({ name: "Save" })] });
    await vi.advanceTimersByTimeAsync(800);
    expect(of("run_steps")).toHaveLength(1);
  });

  it("points at what the step acts on: an element, a pixel, or where the typing goes", async () => {
    const { call, cursors } = world();
    await call("computer_observe", { app: "Notes" });
    cursors.length = 0;
    await call("computer_act", {
      app: "Notes",
      steps: [
        click({ element_token: "s1:1" }),
        click({ x: 500, y: 100 }),
        { tool: "set_value", args: { element_token: "s1:2", value: "milk" } },
        { tool: "drag", args: { from_x: 0, from_y: 0, to_x: 200, to_y: 100, duration_ms: 700 } },
        { tool: "press_key", args: { key: "escape" } },
      ],
    });
    expect(cursors).toEqual([
      { windowId: 11, action: "click", label: "Clicking Save", at: { x: 30, y: 20 } },
      { windowId: 11, action: "click", label: "Clicking", at: { x: 250, y: 50 } },
      { windowId: 11, action: "type", label: "Typing in Search", at: { x: 300, y: 20 } },
      {
        windowId: 11,
        action: "drag",
        label: "Dragging",
        at: { x: 0, y: 0 },
        to: { x: 100, y: 50 },
        ms: 700,
      },
      { windowId: 11, action: "move", label: "Pressing escape" },
    ]);
  });

  it("finds an element also when the agent read the window without a screenshot", async () => {
    const { call, cursors } = world();
    await call("computer_observe", { app: "Notes", screenshot: false });
    await call("computer_act", { app: "Notes", steps: [click({ element_token: "s1:1" })] });
    expect(cursors.at(-1)).toMatchObject({ label: "Clicking Save", at: { x: 30, y: 20 } });
  });

  it("stays where the last click was while typing there", async () => {
    const { call, cursors } = world();
    await call("computer_observe", { app: "Notes" });
    cursors.length = 0;
    const type = { tool: "type_text", args: { text: "a" } };
    const tab = { tool: "press_key", args: { key: "tab" } };
    const steps = [click({ element_token: "s1:1" }), type, tab, type];
    await call("computer_act", { app: "Notes", steps });
    const save = { x: 30, y: 20 };
    expect(cursors.map((c) => c.at)).toEqual([save, save, undefined, undefined]);
  });

  it("goes to what has the keyboard for typing, wherever the last click was", async () => {
    const at = { x: 70, y: 80 };
    const { call, cursors } = world({ engine: { focus: async () => ({ password: false, at }) } });
    await call("computer_observe", { app: "Notes" });
    cursors.length = 0;
    const steps = [
      click({ element_token: "s1:1" }),
      { tool: "type_text", args: { text: "a" } },
      { tool: "press_key", args: { key: "tab" } },
      { tool: "invoke_menu", args: { path: ["File", "Save"] } },
    ];
    await call("computer_act", { app: "Notes", steps });
    expect(cursors.map((c) => c.at)).toEqual([{ x: 30, y: 20 }, at, at, undefined]);
  });

  it("types into a text area at its insertion point, once that is where the keyboard is", async () => {
    let at = { x: 40, y: 60 };
    const area = {
      element_index: 2,
      role: "AXTextArea",
      label: "Dear diary",
      value: "Dear diary",
      frame: { x: 100, y: 70, w: 300, h: 180 },
    };
    const { call, cursors } = world({
      engine: { focus: async () => ({ password: false, at }) },
      tools: { get_window_state: () => answer({ snapshot_id: "s1", elements: [area] }) },
    });
    await call("computer_observe", { app: "Notes" });
    cursors.length = 0;
    const steps = [{ tool: "type_text", args: { element_token: "s1:2", text: "a" } }];
    await call("computer_act", { app: "Notes", steps });
    at = { x: 40, y: 400 };
    await call("computer_act", { app: "Notes", steps });
    expect(cursors).toMatchObject([
      { label: "Typing", at: { x: 40, y: 60 } },
      { label: "Typing", at: { x: 150, y: 110 } },
    ]);
  });

  it("goes along with text that fills a table", async () => {
    let cell = 0;
    const { call, cursors } = world({
      engine: { focus: async () => ({ password: false, at: { x: 100 + 60 * cell, y: 80 } }) },
      tools: {
        get_window_state: () => answer({ elements: [] }),
        run_steps: async () => {
          for (; cell < 3; cell++) await new Promise((resolve) => setTimeout(resolve, 100));
          return answer({});
        },
      },
    });
    const steps = [{ tool: "type_text", args: { text: "a\tb\tc\td" } }];
    const acting = call("computer_act", { app: "Notes", steps });
    await vi.advanceTimersByTimeAsync(1000);
    expect((await acting).status).toBe("ok");
    expect(cursors.map((c) => c.at?.x)).toEqual([100, 160, 220]);
  });

  it("keeps its status up during a long read, and says so when an action takes long", async () => {
    let finish = () => {};
    const slow = new Promise<void>((resolve) => (finish = resolve));
    const { call, cursors } = world({
      tools: {
        run_steps: async () => {
          await slow;
          return { isError: false, data: {}, text: "" };
        },
      },
    });
    const acting = call("computer_act", { app: "Notes", steps: [click({ name: "Save" })] });
    await vi.advanceTimersByTimeAsync(4000);
    expect(cursors.at(-1)!.label).toBe("Still working…");
    finish();
    await settle();
    await acting;
    const shown = cursors.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(cursors).toHaveLength(shown);
  });
});

describe("labels", () => {
  it("names the target, never what is typed", () => {
    const field = { label: "Name", role: "AXTextField" };
    expect(describeStep("type_text", { text: "hunter2" }, field).label).toBe("Typing in Name");
    expect(describeStep("type_text", { text: "hunter2" }).label).toBe("Typing");
    const secret = { label: "anything", role: "AXTextField", password: true };
    expect(describeStep("type_text", { text: "hunter2" }, secret).label).toBe("Typing in Password");
    expect(describeStep("press_key", { key: "a" }).label).toBe("Pressing a key");
    expect(describeStep("hotkey", { keys: ["cmd", "s"] }).label).toBe("Pressing cmd+s");
    expect(describeStep("invoke_menu", { path: ["File", "Save"] }).label).toBe(
      "Selecting File › Save",
    );
  });

  it("speaks 23 languages, each of them completely", () => {
    const placeholders = (words: Record<string, string>) =>
      Object.entries(words).map(([key, text]) => [key, text.includes("{0}")]);
    for (const words of Object.values(table)) {
      expect(placeholders(words)).toEqual(placeholders(ENGLISH));
    }
    const tags = ["pt-PT", "zh-Hant-HK", "zh-Hans", "fr_CA", "nb-NO"];
    expect(tags.map(pickLanguage)).toEqual(["pt-BR", "zh-TW", "zh-CN", "fr", "en"]);
    const { words } = languageOf("de-CH");
    expect(describeStep("click", { name: "Sichern" }, undefined, words).label).toBe(
      "Klickt auf Sichern",
    );
  });

  it("is one short line without control characters or credentials", () => {
    expect(safeName("a\n\u200bb\u2028c")).toBe("a b c");
    expect(safeName("x ".repeat(40))).toHaveLength(40);
    expect(safeName("sk-proj-abcdefghijkl")).toBe("");
  });
});
