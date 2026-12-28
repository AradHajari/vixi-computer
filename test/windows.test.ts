import { describe, expect, it } from "vitest";

import { healthFromDriver } from "../src/consent.ts";
import { isBlank, outlineOf, write } from "../src/outline.ts";
import { isPasswordField } from "../src/passwords.ts";
import { isBlockedApp, isProtectedApp, isSensitiveBlocked } from "../src/policy.ts";
import { privateIn } from "../src/private.ts";
import { answer, png, result, world } from "./helpers.ts";

describe("Windows compatibility & safety parity", () => {
  it("distinguishes a desktop enumeration timeout with Win32 fallback from a permission failure", () => {
    const active = { name: "session_active", status: "pass" };
    const ax = { name: "ax_capability", status: "fail" };
    const timeout = {
      ...ax,
      data: {
        error_detail:
          "UI Automation desktop enumeration exceeded 4000ms; a UIA provider may be hung. Window tools will fall back to Win32-only enumeration until it recovers.",
      },
    };
    const report = { checks: [active, timeout] };
    expect(healthFromDriver(report, "win32")).toMatchObject({
      ok: true,
      limitation: expect.any(String),
    });
    expect(healthFromDriver(report, "darwin").ok).toBe(false);
    expect(healthFromDriver({ checks: [timeout] }, "win32").ok).toBe(false);
    expect(healthFromDriver({ checks: [active, ax] }, "win32").missing).toEqual(["accessibility"]);
    expect(
      healthFromDriver(
        { ...report, status: "refused", refusal: { code: "permissions_pending" } },
        "win32",
      ).ok,
    ).toBe(false);
  });

  it("recognizes cua-driver Windows is_password=true fields even without 'password' in their label", () => {
    expect(isPasswordField({ role: "Edit", label: "Secret", is_password: true })).toBe(true);
    expect(isPasswordField({ role: "Edit", label: "Name", is_password: false })).toBe(false);
    expect(isPasswordField({ role: "Edit", label: "PIN" })).toBe(true);
  });

  it("blocks T3 Code (Beta) and Windows auth/lock prompts including full-path bundle IDs", () => {
    expect(
      isBlockedApp({
        appId: "C:\\Users\\alice\\AppData\\Local\\Programs\\t3code\\T3 Code (Beta).exe",
        name: "T3 Code (Beta)",
      }),
    ).toBe(true);
    expect(isSensitiveBlocked({ appId: "LockApp.exe", name: "LockApp" })).toBe(true);
    expect(isSensitiveBlocked({ appId: "CredentialUIBroker.exe" })).toBe(true);
    expect(isProtectedApp({ appId: "C:\\Windows\\System32\\cmd.exe", name: "cmd.exe" })).toBe(true);
    expect(isProtectedApp({ appId: "wt.exe", name: "Windows Terminal" })).toBe(true);
  });

  it("catches private files in Windows browser UIA Edit address bars", () => {
    const chrome = {
      appId: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      name: "chrome.exe",
    };
    expect(
      privateIn(chrome, {
        window_title: "New Tab - Google Chrome",
        elements: [
          {
            role: "Edit",
            label: "Address and search bar",
            value: "file:///C:/Users/alice/.env",
            in_web_content: false,
          },
        ],
      }),
    ).toBe(".env");
  });

  it("strips Win32 TitleBar chrome so blank canvas apps like Krita/Blender are recognized as blank", () => {
    const bounds = { x: 0, y: 0, width: 800, height: 600 };
    const blankWin = outlineOf(
      {
        window_title: "Night.png - Krita",
        elements: [
          {
            element_index: 0,
            role: "TitleBar",
            label: "Night.png - Krita",
            value: "Night.png - Krita",
          },
          { element_index: 1, parent_index: 0, role: "MenuItem", label: "System" },
          { element_index: 2, parent_index: 0, role: "Button", label: "Minimize" },
          { element_index: 3, parent_index: 0, role: "Button", label: "Maximize" },
          { element_index: 4, parent_index: 0, role: "Button", label: "Close" },
        ],
      },
      bounds,
    );
    expect(isBlank(blankWin)).toBe(true);
    expect(write(blankWin, { maxChars: 1000 })).toContain('"close window"');
  });

  it("omits screenshot_format and screenshot_quality on win32", async () => {
    const desktop = world({
      engine: { platform: "win32" },
      tools: {
        get_window_state: ({ include_screenshot }) =>
          answer(
            {
              pid: 100,
              window_id: 11,
              window_title: "Notes",
              elements: [{ element_index: 0, role: "Edit", label: "Editor", value: "hi" }],
            },
            "",
            include_screenshot ? { image: { mime: "image/png", data: png(40, 20) } } : {},
          ),
      },
    });
    const out = await desktop.call("computer_observe", { window_id: 11, screenshot: true });
    expect(result(out).screenshots).toHaveLength(1);
    const shots = desktop.of("get_window_state").filter((a) => a.include_screenshot);
    expect(shots).toHaveLength(1);
    expect(shots[0]).not.toHaveProperty("screenshot_format");
    expect(shots[0]).not.toHaveProperty("screenshot_quality");
  });

  it("refuses Windows window and clipboard operations when the desktop is locked", async () => {
    const { call, of } = world({
      engine: { platform: "win32", isLocked: async () => true },
    });
    expect(
      await call("computer_act", { app: "Notes", steps: [{ tool: "click", name: "Save" }] }),
    ).toMatchObject({
      status: "error",
      code: "desktop_locked",
    });
    expect(await call("computer_clipboard", { action: "read" })).toMatchObject({
      status: "error",
      code: "desktop_locked",
    });
    expect(of("run_steps")).toEqual([]);
  });

  it("matches Windows launch_path with backslashes and quotes in installed()", async () => {
    const { call } = world({
      engine: { platform: "win32" },
      tools: {
        list_apps: () =>
          answer({
            apps: [
              {
                name: "Calc",
                bundle_id: "C:\\Program Files\\LibreOffice\\program\\soffice.exe",
                launch_path: '"C:\\Program Files\\LibreOffice\\program\\soffice.exe" --calc',
                running: false,
                pid: 0,
              },
            ],
          }),
        launch_app: () => answer({ pid: 999 }),
        list_windows: () =>
          answer({
            windows: [
              {
                window_id: 77,
                pid: 999,
                app_name: "soffice.bin",
                title: "Untitled 1",
                is_on_screen: true,
              },
            ],
          }),
        get_window_state: () =>
          answer({ pid: 999, window_id: 77, window_title: "Untitled 1", elements: [] }),
      },
    });
    const res = await call("computer_app", { app: "soffice", action: "launch" });
    expect(res.status).toBe("ok");
  });
});
