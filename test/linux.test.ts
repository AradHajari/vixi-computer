import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as linux from "../src/driver/linux.ts";
import { isSensitiveBlocked } from "../src/policy.ts";
import { answer, png, result, screen, settle, world } from "./helpers.ts";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const root = { role: "window", label: "Calculator", element_index: 0, parent_index: null };
const state = { pid: 200, window_id: 21, window_title: "Calculator", elements: [root] };

describe("Linux graphical session", () => {
  it.each(["x11", "wayland"])("checks the user's %s desktop, even from SSH", async (type) => {
    const query = vi
      .fn()
      .mockResolvedValueOnce("c2")
      .mockResolvedValueOnce(`Type=${type}\nActive=yes\nLockedHint=no`);
    expect(await linux.linuxDisplay(query)).toBe(type);
    expect(query.mock.calls[0]).toContain("Display");
    expect(query.mock.calls[1]?.slice(0, 2)).toEqual(["show-session", "c2"]);
  });

  it.each([
    "Type=x11\nActive=yes\nLockedHint=yes",
    "Type=wayland\nActive=no\nLockedHint=no",
    "Type=tty\nActive=yes\nLockedHint=no",
    "Type=x11\nActive=yes",
  ])("fails closed for %j", async (properties) => {
    const query = vi.fn().mockResolvedValueOnce("3").mockResolvedValueOnce(properties);
    expect(await linux.linuxDisplay(query)).toBeUndefined();
  });

  it("handles an absent session manager", async () => {
    expect(
      await linux.linuxDisplay(vi.fn().mockRejectedValue(new Error("ENOENT"))),
    ).toBeUndefined();
  });

  it("reports XWayland limits and refuses a full-screen request before asking for consent", async () => {
    const { engine, call, of } = world({
      engine: { platform: "linux", linuxDisplay: async () => "wayland" },
    });
    expect((await engine.health()).limitation).toContain("XWayland");
    expect((await call("computer_list")).status).toBe("ok");
    expect((await call("computer_observe", { full_screen: true })).status).toBe("blocked");
    expect(of("get_desktop_state")).toHaveLength(0);
  });

  it("rechecks locks while driver health is cached and lets the agent stop", async () => {
    let unlocked = true;
    const { engine, call, of } = world({
      engine: { platform: "linux", linuxDisplay: async () => (unlocked ? "x11" : undefined) },
    });
    expect((await engine.health()).ok).toBe(true);
    unlocked = false;
    expect(await call("computer_list")).toMatchObject({
      status: "setup_required",
      missing: ["display"],
    });
    expect(of("list_windows")).toHaveLength(0);
    expect((await call("computer_session", { action: "stop" })).status).toBe("ok");
    expect(await engine.health()).toMatchObject({ ok: false, missing: ["display"] });
    unlocked = true;
    expect((await call("computer_list")).status).toBe("ok");
  });

  it("blocks the rest of a batch after the desktop locks", async () => {
    vi.useFakeTimers();
    vi.setTimerTickMode("nextTimerAsync");
    let unlocked = true;
    const { call, of } = world({
      engine: { platform: "linux", linuxDisplay: async () => (unlocked ? "x11" : undefined) },
      tools: {
        get_window_state: () => answer(state),
        run_steps: () => {
          unlocked = false;
          return answer({ steps: [] });
        },
      },
    });
    const step = { tool: "scroll", direction: "down", amount: 1 };
    expect((await call("computer_act", { window_id: 21, steps: [step, step] })).status).toBe(
      "setup_required",
    );
    expect(of("run_steps")).toHaveLength(1);
  });
});

describe("Linux window capture", () => {
  const engine = { platform: "linux", linuxDisplay: async () => "x11" as const } as const;

  it.each([
    { elements: [root, { ...root, element_index: 12 }] },
    { elements: [root, { ...root, label: "id_ed25519" }] },
    { window_id: 99 },
    { pid: 101 },
    { elements_complete: false },
    { window_title: "Some other document" },
  ])("rejects an ambiguous tree even when only one window is listed (%j)", async (change) => {
    const { call, of } = world({
      engine,
      tools: { get_window_state: () => answer({ ...state, ...change }) },
    });
    expect((await call("computer_observe", { window_id: 21 })).status).toBe("blocked");
    const steps = [{ tool: "click", name: "OK" }];
    expect((await call("computer_act", { window_id: 21, steps })).status).toBe("blocked");
    expect(of("run_steps")).toEqual([]);
  });

  it("requires a matching AT-SPI title for a flat Qt or GTK3 reply", async () => {
    const target = { pid: 200, windowId: 21 };
    const flat = { ...state, elements: [{ role: "push button", parent_index: null }] };
    const probe = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(createHash("sha256").update("Other").digest("hex"))
      .mockResolvedValueOnce(createHash("sha256").update(state.window_title).digest("hex"));
    const check = () => linux.requireWindowTree(target, flat, undefined, probe);
    await expect(check()).rejects.toMatchObject({ outcome: { status: "blocked" } });
    await expect(check()).rejects.toMatchObject({ outcome: { status: "blocked" } });
    await expect(check()).resolves.toBeUndefined();
    expect(probe).toHaveBeenCalledWith(200, "title", undefined);
  });

  it("hands off password input even when the driver calls it a text box", async () => {
    vi.useFakeTimers();
    vi.setTimerTickMode("nextTimerAsync");
    const check = vi.spyOn(linux, "linuxInputSafe").mockResolvedValue(false);
    const { call, of } = world({
      engine,
      tools: {
        get_window_state: () =>
          answer({
            ...state,
            elements: [
              { ...root, role: "dialog", label: null },
              { role: "text box", element_index: 1, parent_index: 0, actions: ["activate"] },
            ],
          }),
      },
    });
    const steps = [{ tool: "type", text: "example" }];
    expect((await call("computer_act", { window_id: 21, steps })).status).toBe("handoff");
    expect(check).toHaveBeenCalledWith(200, expect.any(AbortSignal), false);
    expect(of("run_steps")).toHaveLength(0);
    check.mockResolvedValue(true);
    await call("computer_act", { window_id: 21, steps });
    expect(of("run_steps")).toHaveLength(1);
  });

  it("checks actual keyboard focus for press even if a ref points elsewhere", async () => {
    vi.useFakeTimers();
    vi.setTimerTickMode("nextTimerAsync");
    const check = vi.spyOn(linux, "linuxInputSafe").mockResolvedValue(false);
    const { call, of } = world({
      engine,
      tools: {
        get_window_state: () =>
          answer({
            ...state,
            snapshot_id: "example",
            elements: [
              root,
              {
                role: "text box",
                element_index: 1,
                parent_index: 0,
                label: "Name",
                frame: { x: 0, y: 0, w: 200, h: 30 },
              },
            ],
          }),
      },
    });
    await call("computer_observe", { window_id: 21 });
    for (const step of [
      { tool: "press", key: "h", ref: "e1" },
      { tool: "type", text: "example", ref: "e1" },
    ]) {
      expect((await call("computer_act", { window_id: 21, steps: [step] })).status).toBe("handoff");
    }
    expect(check.mock.calls.map((args) => args[2])).toEqual([false, true]);
    expect(of("run_steps")).toHaveLength(0);
  });

  it("never falls back to the focused field for a non-text target", async () => {
    vi.useFakeTimers();
    vi.setTimerTickMode("nextTimerAsync");
    const check = vi.spyOn(linux, "linuxInputSafe").mockResolvedValue(true);
    const button = { role: "button", element_index: 1, parent_index: 0, label: "Save" };
    const { call, of } = world({
      engine,
      tools: {
        get_window_state: () => answer({ ...state, snapshot_id: "s1", elements: [root, button] }),
      },
    });
    await call("computer_observe", { window_id: 21 });
    const steps = [{ tool: "type", ref: "e1", text: "example" }];
    expect((await call("computer_act", { window_id: 21, steps })).status).toBe("handoff");
    expect(check).not.toHaveBeenCalled();
    expect(of("run_steps")).toHaveLength(0);
  });

  it("returns the approved clipboard text from the structured reply", async () => {
    const { call, consent } = world({
      engine,
      tools: { clipboard_read: () => answer({ text: "example" }, "Clipboard read succeeded") },
    });
    const ask = await call("computer_clipboard", { action: "read" });
    if (ask.status !== "consent_required") throw new Error("expected approval");
    consent.respond(ask.requestId, "once");
    expect(screen(await call("computer_clipboard", { action: "read" }))).toContain("example");
  });

  it("refuses a public sibling before a process-wide read or input", async () => {
    vi.useFakeTimers();
    const {
      engine: desktop,
      call,
      of,
    } = world({
      engine,
      tools: {
        list_windows: () =>
          answer({
            windows: [
              { window_id: 11, pid: 100, title: "plain.txt" },
              { window_id: 12, pid: 100, title: "id_ed25519" },
            ],
          }),
      },
    });
    for (const args of [{}, { screenshot: true }, { query: "notes" }]) {
      expect((await call("computer_observe", { window_id: 11, ...args })).status).toBe("blocked");
    }
    const steps = [{ tool: "type", text: "hello" }];
    expect((await call("computer_act", { window_id: 11, steps })).status).toBe("blocked");
    const frame = vi.fn(),
      ended = vi.fn();
    desktop.stream.subscribe(11, { frame, ended });
    await settle();
    expect(ended).toHaveBeenCalledOnce();
    expect(frame).not.toHaveBeenCalled();
    expect(of("get_window_state")).toEqual([]);
    expect(of("run_steps")).toEqual([]);
  });

  it("uses PNG-compatible arguments for explicit pictures, blank windows and live view", async () => {
    vi.useFakeTimers();
    const desktop = world({
      engine,
      tools: {
        get_window_state: ({ include_screenshot }) =>
          answer(
            state,
            "",
            include_screenshot ? { image: { mime: "image/png", data: png(40, 20) } } : {},
          ),
      },
    });
    for (const args of [{}, { screenshot: true }, { high_res: true }]) {
      const outcome = await desktop.call("computer_observe", { window_id: 21, ...args });
      expect(result(outcome).screenshots).toHaveLength(1);
    }
    const frame = vi.fn();
    desktop.engine.stream.subscribe(21, { frame, ended: vi.fn() });
    await settle();
    expect(frame).toHaveBeenCalledOnce();
    desktop.engine.stream.stopAll();
    const shots = desktop.of("get_window_state").filter((args) => args.include_screenshot);
    expect(shots.map((args) => args.max_image_dimension)).toEqual([1280, 1280, 0, 1280]);
    for (const args of shots) {
      expect(args).not.toHaveProperty("screenshot_format");
      expect(args).not.toHaveProperty("screenshot_quality");
    }
  });

  it.each([
    {
      degraded: true,
      degraded_reason: "accessibility_window_identity_unproven: application-scoped",
    },
    { screenshot_error: { code: "surface_identity_unproven" } },
  ])("refuses to share an unverified surface (%j)", async (failure) => {
    const { call } = world({
      engine,
      tools: {
        get_window_state: () =>
          answer(failure, "", { image: { mime: "image/png", data: png(80, 80) } }),
      },
    });
    expect(await call("computer_observe", { window_id: 21, screenshot: true })).toMatchObject({
      code: "driver_error",
    });
  });

  it.each([
    "gnome-shell",
    "org.gnome.Shell",
    "plasmashell",
    "kwin_wayland",
    "xdg-desktop-portal-gtk",
    "xdg-desktop-por",
    "polkit-kde-auth",
  ])("protects %s", (appId) => {
    expect(isSensitiveBlocked({ appId })).toBe(true);
  });
});
