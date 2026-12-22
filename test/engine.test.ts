import { describe, expect, it } from "vitest";

import { answer, png, result, world } from "./helpers.ts";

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
      call("computer_act", { app: "Notes", action: click({ name: "Save" }) }, { threadId });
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
      await call("computer_act", { app: "Notes", action: click({ name: "x" }) }),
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
    for (const steps of [
      [type({ element_token: "s1:3" })],
      [click({ element_token: "s1:3" }), type({})],
      [click({ x: 5, y: 5 }), type({})],
      [click({ element_token: "s1:3" }), { tool: "press_key", args: { key: "a" } }],
    ]) {
      expect((await call("computer_act", { app: "Notes", steps })).status).toBe("handoff");
    }
    expect(of("run_steps")).toEqual([]);
    const field = [type({ element_token: "s1:2" })];
    expect((await call("computer_act", { app: "Notes", steps: field })).status).toBe("ok");
  });

  it("does not forget a password field because a filtered read left it out", async () => {
    let reads = 0;
    const { call } = world({
      tools: {
        get_window_state: () =>
          reads++ === 0
            ? answer({ snapshot_id: "s1" }, '- [3] AXSecureTextField "Password" [focused]')
            : answer({ snapshot_id: "s2" }, '- [1] AXButton "Submit"'),
      },
    });
    await call("computer_observe", { app: "Notes" });
    await call("computer_observe", { app: "Notes", query: "Submit" });
    const outcome = await call("computer_act", { app: "Notes", action: type({}) });
    expect(outcome.status).toBe("handoff");
  });

  it("looks again before typing when the last look is old, but not with old tokens", async () => {
    let now = 1_000_000;
    const { call, log } = world({ engine: { now: () => now } });
    await call("computer_observe", { app: "Notes" });
    now += 31_000;
    log.length = 0;
    const old = await call("computer_act", {
      app: "Notes",
      action: type({ element_token: "s1:2" }),
    });
    expect(old).toMatchObject({ status: "error", code: "stale_observation" });
    expect((await call("computer_act", { app: "Notes", action: type({}) })).status).toBe("ok");
    expect(log.indexOf("get_window_state")).toBeLessThan(log.indexOf("run_steps"));
  });
});

describe("steps", () => {
  it("drops arguments that would aim a step elsewhere or past the foreground gate", async () => {
    const { call, of } = world();
    await call("computer_observe", { app: "Notes" });
    const args = { x: 10, y: 20, pid: 400, window_id: 41, app: "Terminal", scope: "desktop" };
    const sneaky = { ...args, delivery_mode: "foreground", foreground_fallback: true };
    await call("computer_act", { app: "Notes", action: click(sneaky) });
    expect(of("run_steps")[0]).toMatchObject({
      pid: 100,
      window_id: 11,
      steps: [{ tool: "click", args: { x: 10, y: 20 } }],
    });
  });

  it("needs the screenshot that pixels were read from", async () => {
    const { call } = world();
    const byPixel = { app: "Notes", action: click({ x: 10, y: 20 }) };
    await call("computer_observe", { app: "Notes", screenshot: false });
    expect(await call("computer_act", byPixel)).toMatchObject({ code: "stale_observation" });
    await call("computer_observe", { app: "Notes" });
    expect((await call("computer_act", byPixel)).status).toBe("ok");
  });

  it("says which step failed and how many ran", async () => {
    const { call } = world({
      visible: false,
      tools: {
        run_steps: () =>
          answer({
            failed_step: 1,
            steps: [{ ok: true }, { ok: false, message: "no such field" }],
          }),
      },
    });
    const steps = [click({ name: "Save" }), click({ name: "Gone" }), click({ name: "Search" })];
    expect(await call("computer_act", { app: "Notes", steps })).toMatchObject({
      status: "error",
      code: "driver_error",
      message: expect.stringContaining("step 1 (click) failed, 1 before it ran: no such field"),
    });
  });

  it("runs menu items through the menu, between the other steps", async () => {
    const { call, log } = world({ visible: false });
    const menu = { tool: "invoke_menu", args: { path: ["View", "Zoom In"] } };
    const steps = [
      click({ name: "Save" }),
      click({ name: "Search" }),
      menu,
      click({ name: "Save" }),
    ];
    await call("computer_act", { app: "Notes", steps });
    expect(log.filter((entry) => /run_steps|invoke_menu/.test(entry))).toEqual([
      "run_steps",
      "invoke_menu",
      "run_steps",
    ]);
  });

  it("reads the window after the steps when asked to", async () => {
    const { call, log } = world();
    const outcome = result(
      await call("computer_act", {
        app: "Notes",
        action: click({ name: "Save" }),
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
