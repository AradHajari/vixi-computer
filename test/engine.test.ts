import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { ComputerEngine, imageSize } from "../src/engine.ts";
import { ConsentStore, healthFromDriver } from "../src/consent.ts";
import type { Driver, DriverCallOptions, DriverResult } from "../src/driver/mcpStdio.ts";
import type { ComputerOverlay, OverlayEvent } from "../src/overlay.ts";
import type { CallerContext } from "../src/protocol.ts";

interface RecordedCall {
  readonly name: string;
  readonly args: Record<string, unknown>;
}

function fakeDriver(
  handlers: Record<
    string,
    (
      args: Record<string, unknown>,
      opts?: DriverCallOptions,
    ) => DriverResult | Promise<DriverResult>
  > = {},
  tools: ReadonlyArray<string> = ["mouse_button_down", "mouse_button_up"],
) {
  const calls: RecordedCall[] = [];
  const driver: Driver = {
    tools: new Set(tools),
    async call(name, args, opts) {
      calls.push({ name, args });
      const fn = handlers[name];
      if (fn) return fn(args, opts);
      if (name === "health_report") {
        return {
          isError: false,
          data: { driver_version: "0.77.1", checks: [] },
          text: "",
        };
      }
      if (name === "list_apps") {
        return {
          isError: false,
          data: {
            apps: [
              { name: "Calculator", bundle_id: "com.apple.calculator", pid: 100, running: true },
              { name: "Notes", bundle_id: "com.apple.Notes", pid: 200, running: true },
              { name: "1Password", bundle_id: "com.1password.1password", pid: 300, running: true },
              { name: "Terminal", bundle_id: "com.apple.Terminal", pid: 400, running: true },
              { name: "Vixi", bundle_id: "dev.tavix.vixi", pid: 500, running: true, active: true },
            ],
          },
          text: "",
        };
      }
      if (name === "list_windows") {
        return {
          isError: false,
          data: {
            windows: [
              {
                window_id: 9999,
                pid: 100,
                app_name: "Calculator",
                title: "Window Sharing Indicator",
                kind: "window_sharing_indicator",
              },
              { window_id: 101, pid: 100, app_name: "Calculator", title: "Calculator" },
              { window_id: 201, pid: 200, app_name: "Notes", title: "Notes" },
              { window_id: 301, pid: 300, app_name: "1Password", title: "1Password" },
              { window_id: 401, pid: 400, app_name: "Terminal", title: "zsh" },
            ],
          },
          text: "",
        };
      }
      if (name === "get_window_state") {
        return {
          isError: false,
          data: { snapshot_id: "s00000001" },
          text: 'window_id=101\n- [1] AXButton "7"\n- [2] AXTextField "Search"\n- [3] AXSecureTextField "Password"',
          image: { mime: "image/jpeg", data: Buffer.from("frame-a").toString("base64") },
        };
      }
      if (name === "run_steps") {
        return { isError: false, data: { executed: 1, steps: [{ ok: true }] }, text: "ok" };
      }
      if (name === "invoke_menu") {
        return { isError: false, data: { ok: true }, text: "ok" };
      }
      return { isError: false, data: {}, text: "" };
    },
    async close() {},
  };
  return { driver, calls };
}

function fakeOverlay() {
  const events: Array<{ op: string; payload: unknown }> = [];
  const listeners = new Set<(event: OverlayEvent) => void>();
  const overlay: ComputerOverlay = {
    attach: (p) => events.push({ op: "attach", payload: p }),
    cursor: (p) => events.push({ op: "cursor", payload: p }),
    note: (p) => events.push({ op: "note", payload: p }),
    detach: (id) => events.push({ op: "detach", payload: id }),
    detachAll: () => events.push({ op: "detachAll", payload: null }),
    onAction: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    close: () => events.push({ op: "close", payload: null }),
  };
  return {
    overlay,
    events,
    emit: (e: OverlayEvent) => {
      for (const l of listeners) l(e);
    },
  };
}

const dirs: string[] = [];
function tempHome(): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vixi-computer-test-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

const autoCaller: CallerContext = { threadId: "t1", label: "agent", autoApprove: true };
const askCaller: CallerContext = { threadId: "t1", label: "agent", autoApprove: false };

describe("ComputerEngine — no initial focus stealing & core behavior", () => {
  it("never calls bring_to_front on initial observe, act, or draw", async () => {
    let frame = 0;
    const { driver, calls } = fakeDriver({
      get_window_state: () => ({
        isError: false,
        data: { snapshot_id: "s00000001" },
        text: '- [1] AXButton "7"',
        image: { mime: "image/jpeg", data: Buffer.from(`frame-${++frame}`).toString("base64") },
      }),
    });
    const { overlay, events } = fakeOverlay();
    const consent = new ConsentStore({ device: "test-mac", home: tempHome() });
    const engine = new ComputerEngine({ driver: async () => driver, consent, overlay });

    const obs = await engine.call("computer_observe", { app: "Calculator" }, autoCaller);
    expect(obs.status).toBe("ok");

    const act = await engine.call(
      "computer_act",
      { app: "Calculator", action: { tool: "click", args: { element_token: "s00000001:1" } } },
      autoCaller,
    );
    expect(act.status).toBe("ok");

    const draw = await engine.call(
      "computer_draw",
      {
        app: "Calculator",
        points: [
          { x: 10, y: 10 },
          { x: 30, y: 30 },
        ],
      },
      autoCaller,
    );
    expect(draw.status).toBe("ok");

    // Critical invariant: bring_to_front was NEVER called!
    expect(calls.filter((c) => c.name === "bring_to_front")).toHaveLength(0);
    // Overlay was attached cleanly without stealing focus.
    expect(events.some((e) => e.op === "attach")).toBe(true);
  });

  it("filters window_sharing_indicator out of computer_list and resolve", async () => {
    const { driver } = fakeDriver();
    const consent = new ConsentStore({ device: "test-mac", home: tempHome() });
    const engine = new ComputerEngine({ driver: async () => driver, consent });

    const listed = await engine.call("computer_list", { app: "Calculator" }, autoCaller);
    expect(listed.status).toBe("ok");
    if (listed.status === "ok") {
      const apps = (listed.result as { apps: Array<{ windows: Array<{ windowId: number }> }> })
        .apps;
      expect(apps).toHaveLength(1);
      expect(apps[0]!.windows.map((w) => w.windowId)).toEqual([101]);
    }
  });

  it("overlay Stop detaches without focusing; Take control stops AND brings window forward", async () => {
    const { driver, calls } = fakeDriver();
    const { overlay, events, emit } = fakeOverlay();
    const consent = new ConsentStore({ device: "test-mac", home: tempHome() });
    const engine = new ComputerEngine({ driver: async () => driver, consent, overlay });

    await engine.call(
      "computer_act",
      { app: "Calculator", action: { tool: "click", args: { x: 20, y: 20 } } },
      autoCaller,
    );
    emit({ event: "action", action: "stop", windowId: 101, threadId: "t1" });
    await new Promise((r) => setTimeout(r, 20));
    expect(calls.filter((c) => c.name === "bring_to_front")).toHaveLength(0);
    expect(events.some((e) => e.op === "detach" && e.payload === 101)).toBe(true);

    // Re-attach and click Take control
    await engine.call(
      "computer_act",
      { app: "Calculator", action: { tool: "click", args: { x: 20, y: 20 } } },
      autoCaller,
    );
    emit({ event: "action", action: "take_control", windowId: 101, threadId: "t1" });
    await new Promise((r) => setTimeout(r, 20));
    expect(calls.filter((c) => c.name === "bring_to_front")).toEqual([
      { name: "bring_to_front", args: { pid: 100, session: "vixi" } },
    ]);
  });

  it("blocks password managers and host apps, and requires consent for protected & sensitive actions", async () => {
    const { driver } = fakeDriver();
    const consent = new ConsentStore({ device: "test-mac", home: tempHome() });
    const engine = new ComputerEngine({ driver: async () => driver, consent });

    // Blocked apps never appear in list and are blocked directly
    const listed = await engine.call("computer_list", {}, autoCaller);
    expect(listed.status).toBe("ok");
    if (listed.status === "ok") {
      const names = (listed.result as { apps: Array<{ name: string }> }).apps.map((a) => a.name);
      expect(names).not.toContain("1Password");
      expect(names).not.toContain("Vixi");
    }
    const blocked = await engine.call("computer_observe", { app: "1Password" }, autoCaller);
    expect(blocked.status).toBe("blocked");

    // Protected app asks even in auto mode
    const term = await engine.call("computer_observe", { app: "Terminal" }, autoCaller);
    expect(term.status).toBe("consent_required");

    // Clipboard, kill_app, full_screen always ask even in auto mode
    const clip = await engine.call("computer_clipboard", { action: "read" }, autoCaller);
    expect(clip.status).toBe("consent_required");
    const kill = await engine.call(
      "computer_app",
      { app: "Calculator", action: "kill" },
      autoCaller,
    );
    expect(kill.status).toBe("consent_required");
    const full = await engine.call("computer_observe", { full_screen: true }, autoCaller);
    expect(full.status).toBe("consent_required");

    // In ask mode, ordinary apps ask and respect session/always/deny
    const askCalc = await engine.call("computer_observe", { app: "Calculator" }, askCaller);
    expect(askCalc.status).toBe("consent_required");
    if (askCalc.status === "consent_required") {
      consent.respond(askCalc.requestId, "session");
    }
    const afterGrant = await engine.call("computer_observe", { app: "Calculator" }, askCaller);
    expect(afterGrant.status).toBe("ok");
  });

  it("prevents typing into password fields directly, when focused, or after clicking one in the same batch", async () => {
    const { driver } = fakeDriver();
    const consent = new ConsentStore({ device: "test-mac", home: tempHome() });
    const engine = new ComputerEngine({ driver: async () => driver, consent });

    // Must observe before typing
    const stale = await engine.call(
      "computer_act",
      { app: "Calculator", action: { tool: "type_text", args: { text: "hi" } } },
      autoCaller,
    );
    expect(stale).toMatchObject({ status: "error", code: "stale_observation" });

    await engine.call("computer_observe", { app: "Calculator" }, autoCaller);

    // Direct token on secure row [3]
    const direct = await engine.call(
      "computer_act",
      {
        app: "Calculator",
        action: { tool: "type_text", args: { element_token: "s00000001:3", text: "secret" } },
      },
      autoCaller,
    );
    expect(direct.status).toBe("handoff");

    // Click secure row [3], then type without element_token in the SAME batch
    const batchBypass = await engine.call(
      "computer_act",
      {
        app: "Calculator",
        steps: [
          { tool: "click", args: { element_token: "s00000001:3" } },
          { tool: "type_text", args: { text: "secret" } },
        ],
      },
      autoCaller,
    );
    expect(batchBypass.status).toBe("handoff");

    // Typing into regular row [2] succeeds
    const regular = await engine.call(
      "computer_act",
      {
        app: "Calculator",
        action: { tool: "type_text", args: { element_token: "s00000001:2", text: "hello" } },
      },
      autoCaller,
    );
    expect(regular.status).toBe("ok");
  });

  it("strips target-redirecting keys from step args", async () => {
    const { driver, calls } = fakeDriver();
    const consent = new ConsentStore({ device: "test-mac", home: tempHome() });
    const engine = new ComputerEngine({ driver: async () => driver, consent });

    await engine.call(
      "computer_act",
      {
        app: "Calculator",
        action: {
          tool: "click",
          args: {
            x: 10,
            y: 20,
            pid: 400,
            app: "Terminal",
            window_id: 401,
            delivery_mode: "foreground",
            foreground_fallback: true,
          },
        },
      },
      autoCaller,
    );
    const runCall = calls.find((c) => c.name === "run_steps");
    const stepArgs = (runCall?.args.steps as Array<{ args: Record<string, unknown> }>)[0]!.args;
    expect(stepArgs).toEqual({ x: 10, y: 20 });
  });

  it("enforces exclusive per-window leases across threads", async () => {
    const { driver } = fakeDriver();
    const consent = new ConsentStore({ device: "test-mac", home: tempHome() });
    const engine = new ComputerEngine({ driver: async () => driver, consent });

    const r1 = await engine.call(
      "computer_act",
      { app: "Calculator", action: { tool: "click", args: { x: 5, y: 5 } } },
      { threadId: "agent-a", autoApprove: true },
    );
    expect(r1.status).toBe("ok");

    const r2 = await engine.call(
      "computer_act",
      { app: "Calculator", action: { tool: "click", args: { x: 5, y: 5 } } },
      { threadId: "agent-b", autoApprove: true },
    );
    expect(r2).toMatchObject({ status: "error", code: "lease_busy" });

    // Agent A releases -> Agent B succeeds
    await engine.call(
      "computer_session",
      { action: "release" },
      { threadId: "agent-a", autoApprove: true },
    );
    const r3 = await engine.call(
      "computer_act",
      { app: "Calculator", action: { tool: "click", args: { x: 5, y: 5 } } },
      { threadId: "agent-b", autoApprove: true },
    );
    expect(r3.status).toBe("ok");
  });

  it("supports foreground fallback gated by user idle and restores frontmost app", async () => {
    let callsCount = 0;
    const restored: string[] = [];
    let activePid = "500";
    const { driver } = fakeDriver({
      run_steps: (args) => {
        callsCount++;
        if (!args.foreground_fallback) {
          return {
            isError: true,
            data: { failed_step: 0, code: "background_unavailable" },
            text: "background_unavailable: Electron requires foreground",
          };
        }
        activePid = "100";
        return { isError: false, data: { executed: 1 }, text: "ok" };
      },
    });
    const consent = new ConsentStore({ device: "test-mac", home: tempHome() });
    const engine = new ComputerEngine({
      driver: async () => driver,
      consent,
      foreground: {
        idleMs: async () => 5000,
        frontmost: async () => activePid,
        restore: async (id) => {
          restored.push(id);
          activePid = id;
        },
        wait: async () => {},
      },
    });

    const res = await engine.call(
      "computer_act",
      { app: "Calculator", action: { tool: "click", args: { x: 10, y: 10 } } },
      autoCaller,
    );
    expect(res.status).toBe("ok");
    expect(callsCount).toBe(2);
    expect(restored).toEqual(["500"]);
  });

  it("redacts secrets from screen_text and clipboard_read while preserving element tokens", async () => {
    const { driver } = fakeDriver({
      get_window_state: () => ({
        isError: false,
        data: { snapshot_id: "s00000001" },
        text: [
          "element_token for row [7] = s00000001:7",
          "Authorization: Bearer super_secret_bearer_token_1234567890",
          "Key: sk-proj-abcdefghijklmnopqrstuvwxyz123456",
          "URL: https://example.com/cb?access_token=mysecretvalue&page=2",
        ].join("\n"),
      }),
    });
    const consent = new ConsentStore({ device: "test-mac", home: tempHome() });
    const engine = new ComputerEngine({ driver: async () => driver, consent });

    const obs = await engine.call(
      "computer_observe",
      { app: "Calculator", screenshot: false },
      autoCaller,
    );
    expect(obs.status).toBe("ok");
    if (obs.status === "ok") {
      const text = (obs.result as { screen_text: string }).screen_text;
      expect(text).toContain("s00000001:7");
      expect(text).not.toContain("super_secret_bearer_token_1234567890");
      expect(text).not.toContain("sk-proj-abcdefghijklmnopqrstuvwxyz123456");
      expect(text).not.toContain("mysecretvalue");
      expect(text).toContain("[REDACTED]");
      expect(text).toContain("page=2");
    }
  });

  it("supports invoke_menu in background and forwards since/max_elements on observe", async () => {
    const { driver, calls } = fakeDriver();
    const consent = new ConsentStore({ device: "test-mac", home: tempHome() });
    const engine = new ComputerEngine({ driver: async () => driver, consent });

    await engine.call(
      "computer_observe",
      { app: "Calculator", since: "latest", max_elements: 100, screenshot: false },
      autoCaller,
    );
    const obsCall = calls.find((c) => c.name === "get_window_state");
    expect(obsCall?.args.since).toBe("latest");
    expect(obsCall?.args.max_elements).toBe(100);
    expect(obsCall?.args.include_screenshot).toBe(false);

    const menuRes = await engine.call(
      "computer_act",
      {
        app: "Calculator",
        action: { tool: "invoke_menu", args: { path: ["View", "Scientific"] } },
      },
      autoCaller,
    );
    expect(menuRes.status).toBe("ok");
    const menuCall = calls.find((c) => c.name === "invoke_menu");
    expect(menuCall?.args.path).toEqual(["View", "Scientific"]);
    expect(menuCall?.args.delivery_mode).toBe("background");
  });

  it("maps cua-driver permissions_pending and failed checks cleanly", () => {
    expect(
      healthFromDriver({ status: "refused", refusal: { code: "permissions_pending" } }, "darwin"),
    ).toMatchObject({ ok: false, missing: ["accessibility", "screen_recording"] });

    expect(
      healthFromDriver(
        {
          driver_version: "0.77.1",
          checks: [{ name: "tcc_accessibility", status: "fail" }],
        },
        "darwin",
      ),
    ).toMatchObject({ ok: false, missing: ["accessibility"], driverVersion: "0.77.1" });
  });

  it("parses PNG dimensions accurately", () => {
    const png = Buffer.alloc(24);
    png.write("\x89PNG\r\n\x1a\n", 0, "latin1");
    png.writeUInt32BE(1280, 16);
    png.writeUInt32BE(800, 20);
    expect(imageSize(png.toString("base64"))).toEqual({ width: 1280, height: 800 });
  });

  it("binds single-use consent strictly to the requested operation (observe != act, read != write)", async () => {
    const { driver } = fakeDriver();
    const consent = new ConsentStore({ device: "test-mac", home: tempHome() });
    const engine = new ComputerEngine({ driver: async () => driver, consent });

    // Request clipboard read consent, approve once
    const readReq = await engine.call("computer_clipboard", { action: "read" }, autoCaller);
    expect(readReq.status).toBe("consent_required");
    if (readReq.status === "consent_required") {
      expect(consent.respond(readReq.requestId, "once")).toBe(true);
    }
    // Attempt clipboard WRITE instead — must STILL ask!
    const writeReq = await engine.call(
      "computer_clipboard",
      { action: "write", text: "pwned" },
      autoCaller,
    );
    expect(writeReq.status).toBe("consent_required");
    // Invalid scope is rejected rather than becoming "always"
    if (writeReq.status === "consent_required") {
      expect(consent.respond(writeReq.requestId, "bogus" as never)).toBe(false);
    }
  });

  it("rejects mismatched explicit window_id instead of degrading to app-wide lease", async () => {
    const { driver } = fakeDriver();
    const consent = new ConsentStore({ device: "test-mac", home: tempHome() });
    const engine = new ComputerEngine({ driver: async () => driver, consent });

    const bad = await engine.call(
      "computer_act",
      { app: "Calculator", window_id: 999999, action: { tool: "click", args: { x: 1, y: 1 } } },
      autoCaller,
    );
    expect(bad.status).toBe("not_found");
  });

  it("preserves secure-field knowledge across filtered observations and blocks printable press_key", async () => {
    let callNum = 0;
    const { driver } = fakeDriver({
      get_window_state: () => {
        callNum++;
        if (callNum === 1) {
          return {
            isError: false,
            data: { snapshot_id: "s1" },
            text: '- [3] AXSecureTextField "Password" [focused]',
          };
        }
        return {
          isError: false,
          data: { snapshot_id: "s2" },
          text: '- [1] AXButton "Submit"',
        };
      },
    });
    const consent = new ConsentStore({ device: "test-mac", home: tempHome() });
    const engine = new ComputerEngine({ driver: async () => driver, consent });

    // Full observe sees focused secure field
    await engine.call("computer_observe", { app: "Calculator", screenshot: false }, autoCaller);
    // Filtered query observe does NOT erase secure-field knowledge
    await engine.call(
      "computer_observe",
      { app: "Calculator", query: "Submit", screenshot: false },
      autoCaller,
    );
    // Printable press_key must trigger handoff
    const keyRes = await engine.call(
      "computer_act",
      { app: "Calculator", action: { tool: "press_key", args: { key: "a" } } },
      autoCaller,
    );
    expect(keyRes.status).toBe("handoff");
  });

  it("retries only unexecuted steps from failed_step on foreground fallback", async () => {
    const batches: unknown[] = [];
    const { driver } = fakeDriver({
      run_steps: (args) => {
        batches.push(args.steps);
        if (!args.foreground_fallback) {
          return {
            isError: false,
            data: {
              failed_step: 1,
              steps: [
                { index: 0, tool: "click", ok: true },
                { index: 1, tool: "click", ok: false, code: "background_unavailable" },
              ],
            },
            text: "step 1 background_unavailable",
          };
        }
        return {
          isError: false,
          data: { steps: [{ index: 0, tool: "click", ok: true }] },
          text: "ok",
        };
      },
    });
    const consent = new ConsentStore({ device: "test-mac", home: tempHome() });
    const engine = new ComputerEngine({
      driver: async () => driver,
      consent,
      foreground: {
        idleMs: async () => 5000,
        frontmost: async () => "500",
        restore: async () => {},
        wait: async () => {},
      },
    });

    const res = await engine.call(
      "computer_act",
      {
        app: "Calculator",
        steps: [
          { tool: "click", args: { x: 1, y: 1 } },
          { tool: "click", args: { x: 2, y: 2 } },
        ],
      },
      autoCaller,
    );
    expect(res.status).toBe("ok");
    // Second call must contain ONLY step index 1, never replaying step index 0!
    expect(batches).toHaveLength(2);
    expect(batches[1]).toEqual([{ tool: "click", args: { x: 2, y: 2 } }]);
  });

  it("redacts secrets from window titles in computer_list", async () => {
    const { driver } = fakeDriver({
      list_windows: () => ({
        isError: false,
        data: {
          windows: [
            {
              window_id: 101,
              pid: 100,
              app_name: "Calculator",
              title: "Auth Bearer supersecrettoken123456",
            },
          ],
        },
        text: "",
      }),
    });
    const consent = new ConsentStore({ device: "test-mac", home: tempHome() });
    const engine = new ComputerEngine({ driver: async () => driver, consent });

    const listed = await engine.call("computer_list", { app: "Calculator" }, autoCaller);
    expect(listed.status).toBe("ok");
    if (listed.status === "ok") {
      const title = (listed.result as { apps: Array<{ windows: Array<{ title: string }> }> })
        .apps[0]!.windows[0]!.title;
      expect(title).not.toContain("supersecrettoken123456");
      expect(title).toContain("[REDACTED]");
    }
  });

  it("resolves element_token bounds to window-local cursor coordinates and animates every visible step", async () => {
    const cursorEvents: Array<{
      windowId: number;
      x?: number;
      y?: number;
      action?: string;
      label?: string;
    }> = [];
    const overlay = {
      attach: () => undefined,
      cursor: (p: { windowId: number; x?: number; y?: number; action?: string; label?: string }) =>
        cursorEvents.push(p),
      note: () => undefined,
      handoff: () => undefined,
      detach: () => undefined,
      detachAll: () => undefined,
      onAction: () => () => undefined,
      close: () => undefined,
    };

    const { driver } = fakeDriver({
      list_windows: () => ({
        isError: false,
        data: {
          windows: [
            {
              window_id: 999,
              pid: 100,
              app_name: "Calculator",
              title: "",
              layer: 0,
              bounds: { x: 400, y: 500, width: 400, height: 80 },
              is_on_screen: true,
            },
            {
              window_id: 101,
              pid: 100,
              app_name: "Calculator",
              title: "Calculator",
              layer: 0,
              bounds: { x: 400, y: 500, width: 600, height: 400 },
              is_on_screen: true,
            },
          ],
        },
        text: "",
      }),
      get_window_state: () => ({
        isError: false,
        data: {
          snapshot_id: "s1",
          tree_markdown: '- [1] AXButton "5"\n- [2] AXButton "Equals"',
          elements: [
            {
              element_token: "s1:1",
              role: "AXButton",
              label: "5",
              frame: { x: 500, y: 600, w: 60, h: 40 },
            },
            {
              element_token: "s1:2",
              role: "AXButton",
              label: "Equals",
              frame: { x: 700, y: 700, w: 60, h: 40 },
            },
          ],
        },
        text: "raw fallback",
      }),
    });

    const consent = new ConsentStore({ device: "test-mac", home: tempHome() });
    const engine = new ComputerEngine({ driver: async () => driver, consent, overlay });

    // Window ranking must pick titled window 101 over untitled helper 999
    const obs = await engine.call("computer_observe", { app: "Calculator" }, autoCaller);
    expect(obs.status).toBe("ok");
    if (obs.status === "ok") {
      expect((obs.result as { window_id: number }).window_id).toBe(101);
      expect((obs.result as { screen_text: string }).screen_text).toContain('AXButton "5"');
    }

    const act = await engine.call(
      "computer_act",
      {
        app: "Calculator",
        steps: [
          { tool: "click", args: { element_token: "s1:1" } },
          { tool: "click", args: { element_token: "s1:2" } },
        ],
      },
      autoCaller,
    );
    expect(act.status).toBe("ok");
    // Both steps must emit exact window-local centers: (500+30-400=130, 600+20-500=120) and (330, 220)
    expect(cursorEvents).toEqual([
      { windowId: 101, x: 130, y: 120, action: "click", label: "Clicking 5" },
      { windowId: 101, x: 330, y: 220, action: "click", label: "Clicking Equals" },
    ]);
  });
});
