import { afterEach, describe, expect, it, vi } from "vitest";

import { linuxDisplay } from "../src/driver/linux.ts";
import { isSensitiveBlocked } from "../src/policy.ts";
import { answer, png, result, settle, world } from "./helpers.ts";

afterEach(() => void vi.useRealTimers());

describe("Linux graphical session", () => {
  it.each(["x11", "wayland"])("checks the user's %s desktop, even from SSH", async (type) => {
    const query = vi
      .fn()
      .mockResolvedValueOnce("c2")
      .mockResolvedValueOnce(`Type=${type}\nActive=yes\nLockedHint=no`);
    expect(await linuxDisplay(query)).toBe(type);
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
    expect(await linuxDisplay(query)).toBeUndefined();
  });

  it("handles an absent session manager", async () => {
    expect(await linuxDisplay(vi.fn().mockRejectedValue(new Error("ENOENT")))).toBeUndefined();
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
        run_steps: () => {
          unlocked = false;
          return answer({ steps: [] });
        },
      },
    });
    const step = { tool: "scroll", direction: "down", amount: 1 };
    expect((await call("computer_act", { window_id: 11, steps: [step, step] })).status).toBe(
      "setup_required",
    );
    expect(of("run_steps")).toHaveLength(1);
  });
});

describe("Linux window capture", () => {
  const engine = { platform: "linux", linuxDisplay: async () => "x11" as const } as const;

  it("uses PNG-compatible arguments for explicit pictures, blank windows and live view", async () => {
    vi.useFakeTimers();
    const desktop = world({
      engine,
      tools: {
        get_window_state: ({ include_screenshot }) =>
          answer(
            { elements: [] },
            "",
            include_screenshot ? { image: { mime: "image/png", data: png(40, 20) } } : {},
          ),
      },
    });
    for (const args of [{}, { screenshot: true }, { high_res: true }]) {
      const outcome = await desktop.call("computer_observe", { window_id: 11, ...args });
      expect(result(outcome).screenshots).toHaveLength(1);
    }
    const frame = vi.fn();
    desktop.engine.stream.subscribe(11, { frame, ended: vi.fn() });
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
    expect(await call("computer_observe", { window_id: 11, screenshot: true })).toMatchObject({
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
