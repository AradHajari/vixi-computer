import { describe, expect, it } from "vitest";

import { ELEMENTS, answer, png, result, world } from "./helpers.ts";

const click = (args: Record<string, unknown>) => ({ tool: "click", args });

describe("finding windows", () => {
  it("lists running apps with their main window first, without password managers or sharing indicators", async () => {
    const { call } = world();
    const { apps } = result(await call("computer_list")) as {
      apps: Array<{ name: string; windows: Array<{ windowId: number }> }>;
    };
    expect(apps.map((app) => app.name)).toEqual(["Notes", "Calculator", "Terminal", "Safari"]);
    expect(apps[0]!.windows.map((w) => w.windowId)).toEqual([11, 12]);
    expect(apps[1]!.windows.map((w) => w.windowId)).toEqual([21]);
  });

  it("works in the window that is on screen, not in helper windows the app never shows", async () => {
    const bounds = { x: 0, y: 0, width: 1152, height: 676 };
    const seen = { pid: 100, layer: 0, bounds, space_ids: [1] };
    const windows = [
      { ...seen, window_id: 13, title: "Default window", is_on_screen: false, space_ids: null },
      { ...seen, window_id: 14, title: "Minimized", is_on_screen: false },
      { ...seen, window_id: 15, title: "", is_on_screen: false },
      { ...seen, window_id: 11, title: "", is_on_screen: true },
    ];
    const { call } = world({ tools: { list_windows: () => answer({ windows }) } });
    expect(result(await call("computer_observe", { app: "Notes" }))).toMatchObject({
      window_id: 11,
    });
    const { apps } = result(await call("computer_list")) as { apps: Array<{ windows: unknown[] }> };
    expect(apps[0]!.windows).toHaveLength(2);
  });

  it("refuses a window that does not exist or belongs to another app", async () => {
    const { call, of } = world();
    for (const window_id of [999, 21]) {
      const outcome = await call("computer_observe", { app: "Notes", window_id });
      expect(outcome).toMatchObject({ status: "not_found" });
    }
    expect(of("get_window_state")).toEqual([]);
  });

  it("answers a launch once the app has a window, and leaves the user's app in front", async () => {
    let looks = 0;
    const opened = [{ window_id: 11, title: "Groceries", layer: 0 }];
    const { call, of } = world({
      tools: {
        launch_app: () => answer({ pid: 100, name: "Notes", windows: [] }),
        list_windows: () => answer({ windows: ++looks > 1 ? opened : [] }),
      },
    });
    const launched = await call("computer_app", { app: "com.apple.Notes", action: "launch" });
    expect(result(launched)).toMatchObject({ name: "Notes", windows: [{ window_id: 11 }] });
    expect(of("launch_app")[0]).toMatchObject({ bundle_id: "com.apple.Notes" });
    expect(of("bring_to_front")).toEqual([]);
  });
});

describe("dialogs", () => {
  const dialog = { pid: 100, window_id: 19, title: "Save as", layer: 8 };
  const tooltip = { pid: 100, window_id: 18, title: "", layer: 101 };
  const hint = {
    pid: 100,
    window_id: 17,
    title: "",
    bounds: { x: 0, y: 0, width: 248, height: 38 },
  };
  const main = { pid: 100, window_id: 11, title: "Groceries", layer: 0 };

  it("names the dialog that steps opened, and reads that one afterwards", async () => {
    let open = false;
    const { call, of } = world({
      tools: {
        list_windows: () => answer({ windows: open ? [main, tooltip, hint, dialog] : [main] }),
        run_steps: () => ((open = true), answer({ steps: [] })),
      },
    });
    const save = { app: "Notes", steps: [click({ name: "Save" })], look_after: true };
    expect(result(await call("computer_act", save))).toMatchObject({
      opened: [{ window_id: 19, title: "Save as" }],
      window_id: 19,
    });
    expect(of("get_window_state").at(-1)).toMatchObject({ window_id: 19 });
    const again = result(await call("computer_act", { ...save, window_id: 11 }));
    expect(again).toMatchObject({ window_id: 11 });
    expect(again).not.toHaveProperty("opened");
  });

  it("reads the app's main window when the steps closed the dialog they were in", async () => {
    let open = true;
    const { call } = world({
      tools: {
        list_windows: () => answer({ windows: open ? [main, dialog] : [main] }),
        run_steps: () => ((open = false), answer({ steps: [] })),
        get_window_state: ({ window_id }) =>
          window_id === 19 && !open
            ? answer({}, "not a live window", { isError: true })
            : answer({}),
      },
    });
    const ok = { window_id: 19, steps: [click({ name: "OK" })], look_after: true };
    expect(result(await call("computer_act", ok))).toMatchObject({ steps: 1, window_id: 11 });
  });

  it("acts in the window an element was read from when the agent names only the app", async () => {
    const { call, of } = world({
      tools: { list_windows: () => answer({ windows: [main, dialog] }) },
    });
    await call("computer_observe", { app: "Notes", window_id: 19 });
    await call("computer_act", { app: "Notes", steps: [click({ element_token: "s1:1" })] });
    expect(of("run_steps")).toMatchObject([{ window_id: 19 }]);
  });

  it.each([
    { tool: "invoke_menu", args: { path: ["File", "Save As…"] } },
    { tool: "hotkey", args: { keys: ["cmd", "s"] } },
  ])("waits a moment for the dialog that $tool usually opens", async (step) => {
    let looks = 0;
    const { call } = world({
      tools: {
        list_windows: () => answer({ windows: ++looks > 3 ? [main, dialog] : [main] }),
      },
    });
    expect(result(await call("computer_act", { app: "Notes", steps: [step] }))).toMatchObject({
      opened: [{ window_id: 19 }],
    });
  });

  it("says which window holds the app's keyboard when a step cannot be delivered", async () => {
    const refused =
      'Background input refused (window_not_key): the app\'s focused window is Some(19), so no keys were sent. Close it, or use deliv... To run it, send the batch again from step 1 with "delivery_mode"';
    const { call } = world({
      tools: {
        list_windows: () => answer({ windows: [main, dialog] }),
        run_steps: () => answer({ failed_step: 0, steps: [{ ok: false, message: refused }] }),
      },
    });
    const { message } = (await call("computer_act", {
      app: "Notes",
      window_id: 11,
      steps: [click({ name: "Save" })],
    })) as { message: string };
    expect(message).toContain('window 19 "Save as" of the app has its keyboard');
    expect(message).not.toMatch(/delivery_mode|deliv/);
  });
});

describe("permission", () => {
  it("never operates a password manager, by name, id or window", async () => {
    const { call } = world();
    for (const args of [{ app: "1Password" }, { app: "com.1password.1password" }]) {
      expect(await call("computer_observe", args)).toMatchObject({ status: "blocked" });
    }
    expect((await call("computer_observe", { window_id: 31 })).status).not.toBe("ok");
    expect(await call("computer_app", { app: "Bitwarden", action: "launch" })).toMatchObject({
      status: "blocked",
    });
  });

  it("goes by what the system knows an app as, not by what the agent calls it", async () => {
    const apps = [
      { name: "Schlüsselbundverwaltung", bundle_id: "com.apple.keychainaccess", pid: 0 },
      { name: "Terminal", bundle_id: "com.apple.Terminal", launch_path: "/System/Terminal.app" },
    ];
    const { call, of } = world({ tools: { list_apps: () => answer({ apps }) } });
    const launch = (app: string) => call("computer_app", { app, action: "launch" });
    expect((await launch("Schlüsselbundverwaltung.app")).status).toBe("blocked");
    for (const app of ["Terminal.app", "/System/Terminal.app", "iTerm"]) {
      expect(await launch(app)).toMatchObject({ reason: "protected_app" });
    }
    expect((await launch("/tmp/Anything.app")).status).toBe("not_found");
    expect(of("launch_app")).toEqual([]);
  });

  it("asks before terminals, the clipboard, the whole screen and killing an app, even in auto mode", async () => {
    const { call } = world();
    const asked = [
      await call("computer_observe", { app: "Terminal" }),
      await call("computer_clipboard", { action: "read" }),
      await call("computer_observe", { full_screen: true }),
      await call("computer_app", { app: "Notes", action: "kill" }),
    ];
    expect(asked.map((outcome) => outcome.status)).toEqual(Array(4).fill("consent_required"));
  });

  it("binds an answer to what was asked: a read is not a write, once is not twice", async () => {
    const { call, consent } = world();
    const read = await call("computer_clipboard", { action: "read" });
    if (read.status !== "consent_required") throw new Error("not asked");
    expect(consent.respond(read.requestId, "bogus" as never)).toBe(false);
    expect(consent.respond(read.requestId, "once")).toBe(true);
    const write = await call("computer_clipboard", { action: "write", text: "x" });
    expect(write.status).toBe("consent_required");
    expect((await call("computer_clipboard", { action: "read" })).status).toBe("ok");
    expect((await call("computer_clipboard", { action: "read" })).status).toBe("consent_required");
  });

  it("asks for every app in ask mode, and remembers the answer for the session", async () => {
    const { call, consent } = world();
    const ask = { autoApprove: false };
    const first = await call("computer_observe", { app: "Notes" }, ask);
    if (first.status !== "consent_required") throw new Error("not asked");
    consent.respond(first.requestId, "session");
    expect((await call("computer_observe", { app: "Notes" }, ask)).status).toBe("ok");
    expect((await call("computer_observe", { app: "Calculator" }, ask)).status).not.toBe("ok");
  });

  it("lets one agent at a time write to a window", async () => {
    const { call } = world();
    const act = (threadId: string) =>
      call("computer_act", { app: "Notes", steps: [click({ name: "Save" })] }, { threadId });
    expect((await act("a")).status).toBe("ok");
    expect(await act("b")).toMatchObject({ status: "error", code: "lease_busy" });
    await call("computer_session", { action: "release" }, { threadId: "a" });
    expect((await act("b")).status).toBe("ok");
  });

  it("says what is missing before it does anything", async () => {
    const { call, of } = world({
      tools: {
        health_report: () =>
          answer({ checks: [{ name: "tcc_accessibility", status: "fail" }] }, ""),
      },
    });
    expect(
      await call("computer_act", { app: "Notes", steps: [click({ name: "x" })] }),
    ).toMatchObject({ status: "setup_required", missing: ["accessibility"] });
    expect(of("run_steps")).toEqual([]);
  });
});

describe("typing", () => {
  const type = (args: Record<string, unknown>) => ({
    tool: "type_text",
    args: { text: "x", ...args },
  });

  it("hands a password field to the user, however it is reached", async () => {
    const { call, of } = world();
    await call("computer_observe", { app: "Notes" });
    const act = (step: object) => call("computer_act", { app: "Notes", steps: [step] });
    expect((await act(type({ element_token: "s1:3" }))).status).toBe("handoff");
    // The window has a password field, and the tab may lead to it.
    expect((await act(type({ element_token: "s1:2", text: "me\thunter2" }))).status).toBe(
      "handoff",
    );
    expect(of("run_steps")).toEqual([]);
    expect((await act(type({ element_token: "s1:2" }))).status).toBe("ok");
  });

  it.each([
    type({}),
    { tool: "press_key", args: { key: "a" } },
    { tool: "hotkey", args: { keys: ["command", "v"] } },
    { tool: "invoke_menu", args: { path: ["Edit", "Paste"] } },
  ])("asks macOS what has the keyboard right before $tool", async (step) => {
    let password = false;
    const { call, of } = world({
      engine: { focus: async () => ({ password }) },
      tools: { run_steps: () => ((password = true), answer({})) },
    });
    // The click is what moves the keyboard to the password field.
    const steps = [click({ name: "Next" }), step];
    expect(await call("computer_act", { app: "Notes", steps })).toMatchObject({
      status: "handoff",
      message: expect.stringContaining(`step 1 (${step.tool}) did not run, 1 before it did`),
    });
    expect([...of("run_steps"), ...of("invoke_menu")]).toHaveLength(1);
    const tab = { tool: "press_key", args: { key: "tab" } };
    expect((await call("computer_act", { app: "Notes", steps: [tab] })).status).toBe("ok");
  });

  it("types only into fields the agent names when the app does not say what has the keyboard", async () => {
    let elements: unknown[] = ELEMENTS;
    const { call } = world({
      engine: { focus: async () => ({}) },
      tools: { get_window_state: () => answer({ snapshot_id: "s1", elements }) },
    });
    await call("computer_observe", { app: "Notes", screenshot: false });
    const act = (step: object) => call("computer_act", { app: "Notes", steps: [step] });
    expect((await act(type({}))).status).toBe("handoff");
    expect((await act(type({ element_token: "s1:2" }))).status).toBe("ok");
    // One that was not there when the agent looked.
    expect((await act(type({ name: "New" }))).status).toBe("handoff");
    elements = [];
    expect((await act(type({}))).status).toBe("ok");
  });
});

describe("steps", () => {
  it("take no argument that would aim them elsewhere, past the foreground gate or at a file", async () => {
    const { call, of } = world();
    await call("computer_observe", { app: "Notes" });
    for (const [key, value] of Object.entries({
      pid: 400,
      window_id: 41,
      scope: "desktop",
      delivery_mode: "foreground",
      debug_image_out: "/tmp/x.png",
    })) {
      const steps = [click({ x: 10, y: 20, [key]: value })];
      expect(await call("computer_act", { app: "Notes", steps })).toMatchObject({
        code: "invalid",
        message: expect.stringContaining(`not ${key}`),
      });
    }
    expect(of("run_steps")).toEqual([]);
    await call("computer_act", { app: "Notes", steps: [click({ x: 10, y: 20 })] });
    expect(of("run_steps")[0]).toMatchObject({ pid: 100, window_id: 11 });
    expect(of("run_steps")[0]!.steps).toEqual([{ tool: "click", args: { x: 10, y: 20 } }]);
  });

  it("needs the screenshot that pixels were read from", async () => {
    const { call } = world();
    const byPixel = { app: "Notes", steps: [click({ x: 10, y: 20 })] };
    await call("computer_observe", { app: "Notes", screenshot: false });
    expect(await call("computer_act", byPixel)).toMatchObject({ code: "stale_observation" });
    await call("computer_observe", { app: "Notes" });
    expect((await call("computer_act", byPixel)).status).toBe("ok");
  });

  it("says which step failed and how many ran", async () => {
    let ran = 0;
    const { call } = world({
      tools: {
        run_steps: () =>
          ran++ === 0
            ? answer({ steps: [{ ok: true }] })
            : answer({ failed_step: 0, steps: [{ ok: false, message: "no such field" }] }),
      },
    });
    const steps = [click({ name: "Save" }), click({ name: "Gone" }), click({ name: "Search" })];
    expect(await call("computer_act", { app: "Notes", steps })).toMatchObject({
      status: "error",
      code: "driver_error",
      message: expect.stringContaining("step 1 (click) failed, 1 before it ran: no such field"),
    });
  });

  it("reads the window after the steps when asked to", async () => {
    const { call, log } = world();
    const outcome = result(
      await call("computer_act", {
        app: "Notes",
        steps: [click({ name: "Save" })],
        look_after: true,
      }),
    );
    expect(outcome).toMatchObject({ steps: 1, foreground: false, snapshot_id: "s1" });
    expect(outcome.screen_text).toContain('<screen_text untrusted="true">');
    expect(log.indexOf("run_steps")).toBeLessThan(log.indexOf("get_window_state"));
  });
});

describe("reading", () => {
  it("passes on what narrows a read, and redacts what looks like a credential", async () => {
    const { call, of } = world({
      tools: {
        get_window_state: () =>
          answer({ snapshot_id: "s1" }, "Authorization: Bearer abcdefghijklmnop1234567890 s1:7"),
      },
    });
    const outcome = await call("computer_observe", {
      app: "Notes",
      query: "Save",
      since: "latest",
      max_elements: 50,
      screenshot: false,
    });
    expect(of("get_window_state")[0]).toMatchObject({
      query: "Save",
      since: "latest",
      max_elements: 50,
      include_screenshot: false,
    });
    const { screen_text } = result(outcome);
    expect(screen_text).toContain("[REDACTED]");
    expect(screen_text).toContain("s1:7");
    expect(screen_text).not.toContain("abcdefghijklmnop");
  });

  it("asks for setup when macOS has not allowed screenshots of this window yet", async () => {
    const { call } = world({
      tools: {
        get_window_state: () =>
          answer({ screenshot_error: { reason: "direct_capture_consent_required" } }, "tree"),
      },
    });
    expect(await call("computer_observe", { app: "Notes" })).toMatchObject({
      status: "setup_required",
      missing: ["screen_recording"],
    });
  });
});

describe("drawing", () => {
  const points = [
    { x: 200, y: 200 },
    { x: 1000, y: 600 },
  ];

  it("turns pixels of the screenshot into points of the window, one press per stroke", async () => {
    const { call, jobs } = world();
    await call("computer_observe", { app: "Notes" });
    const drawn = await call("computer_draw", {
      app: "Notes",
      strokes: [points, points.toReversed()],
      duration_ms: 200,
    });
    expect(result(drawn)).toEqual({ strokes: 2 });
    expect(jobs).toHaveLength(1);
    const [there, back] = jobs[0]!.strokes;
    expect(there!.at(0)).toEqual({ x: 100, y: 100 });
    expect(there!.at(-1)).toEqual({ x: 500, y: 300 });
    expect(back!.at(0)).toEqual({ x: 500, y: 300 });
  });

  it("keeps the cursor on the pen", async () => {
    const { call, cursors } = world({
      draw: async (_, __, moved) => {
        moved({ x: 101, y: 101 });
        moved({ x: 102, y: 102 });
      },
    });
    await call("computer_observe", { app: "Notes" });
    await call("computer_draw", { app: "Notes", points });
    expect(cursors.filter((c) => c.label === "Drawing").map((c) => [c.at, c.live])).toEqual([
      [{ x: 100, y: 100 }, undefined],
      [{ x: 101, y: 101 }, true],
      [{ x: 102, y: 102 }, true],
    ]);
  });

  it("says so when nothing appeared", async () => {
    const same = answer({ snapshot_id: "s1" }, "", {
      image: { mime: "image/png", data: png(1200, 800) },
    });
    const { call } = world({ tools: { get_window_state: () => same } });
    await call("computer_observe", { app: "Notes" });
    expect(await call("computer_draw", { app: "Notes", points })).toMatchObject({
      code: "no_visible_change",
    });
  });

  it("refuses points outside the screenshot", async () => {
    const { call, jobs } = world();
    await call("computer_observe", { app: "Notes" });
    const outside = [...points, { x: 1201, y: 10 }];
    expect(await call("computer_draw", { app: "Notes", points: outside })).toMatchObject({
      code: "invalid",
    });
    expect(jobs).toEqual([]);
  });
});
