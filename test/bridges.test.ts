import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";

import { formatCalcBridgeSection, type CalcInfo } from "../src/bridges/calc.ts";
import { isBridgeRef, tryBridgeDraw, tryBridgeStep } from "../src/bridges/index.ts";
import { formatKritaBridgeSection, hasKritaBridge, type KritaInfo } from "../src/bridges/krita.ts";
import { LinuxHelperClient } from "../src/linuxHelper.ts";
import { outlineOf } from "../src/outline.ts";
import { WinHelperClient } from "../src/winHelper.ts";
import type { AppWindow } from "../src/windows.ts";
import { answer, world } from "./helpers.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

describe("Cross-platform zero-interference bridges & helpers", () => {
  it("defaults WinHelperClient to backgroundDraw=true (zero cursor/keyboard steal)", () => {
    const client = new WinHelperClient({ spawn: () => undefined });
    expect(client.backgroundDraw).toBe(true);
    expect(client.capabilities.draw).toBe(true);
    expect(client.capabilities.click).toBe(false);
    expect(client.capabilities.press).toBe(false);
  });

  it("recognizes Krita and Calc bridge synthetic refs", () => {
    expect(isBridgeRef("vixi_krita_color")).toBe(true);
    expect(isBridgeRef("vixi_krita_size")).toBe(true);
    expect(isBridgeRef("vixi_calc_namebox")).toBe(true);
    expect(isBridgeRef("vixi_calc_chart")).toBe(true);
    expect(isBridgeRef("e1")).toBe(false);
    expect(isBridgeRef(undefined)).toBe(false);
  });

  it("formats Krita and Calc bridge observation sections cleanly", () => {
    const kInfo: KritaInfo = {
      ok: true,
      pid: 123,
      fileName: "Night.png",
      name: "Night",
      width: 1280,
      height: 1014,
      layer: "Background",
      color: "#1d4ed8",
      brushSize: 40,
      opacity: 0.85,
      geom: {
        dpr: 1,
        window_logical: [0, 0, 1200, 900],
        window_physical: [0, 0, 1200, 900],
        canvas_in_window: [60, 100, 900, 750],
        doc_in_window: [100, 120, 800, 640],
        doc_size: [1280, 1014],
        zoom: 0.625,
        resolution: 72,
      },
    };
    const kText = formatKritaBridgeSection(kInfo, 1200, 900, 1200, 900);
    expect(kText).toContain("x=100..900, y=120..760");
    expect(kText).toContain("vixi_krita_color");
    expect(kText).toContain("vixi_krita_size");

    const cInfo: CalcInfo = {
      ok: true,
      title: "Untitled 1 — LibreOffice Calc",
      url: "",
      sheet: "Sheet1",
      sheets: ["Sheet1"],
      selection: "A1",
      inputLine: "Product",
      usedRange: "A1:B2",
      rows: [{ row: 1, startCol: "A", values: ["Product", "Profit"] }],
      charts: [{ name: "ProfitChart", title: "Q3 Profit" }],
    };
    const cText = formatCalcBridgeSection(cInfo);
    expect(cText).toContain("Row 1 (from A): Product | Profit");
    expect(cText).toContain('ProfitChart "Q3 Profit"');
    expect(cText).toContain("vixi_calc_namebox");
    expect(cText).toContain("vixi_calc_chart");
  });

  it("authenticates and routes Krita bridge color, brush, stroke, and save calls", async () => {
    const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vixi-krita-test-"));
    const prevHome = process.env.VIXI_COMPUTER_HOME;
    process.env.VIXI_COMPUTER_HOME = home;
    cleanups.push(() => {
      if (prevHome === undefined) delete process.env.VIXI_COMPUTER_HOME;
      else process.env.VIXI_COMPUTER_HOME = prevHome;
      NodeFS.rmSync(home, { recursive: true, force: true });
    });

    const received: Array<Record<string, unknown>> = [];
    const token = "a".repeat(64);
    const server = NodeNet.createServer((sock) => {
      let buf = "";
      sock.setEncoding("utf8");
      sock.on("data", (d) => {
        buf += d;
        const idx = buf.indexOf("\n");
        if (idx < 0) return;
        const req = JSON.parse(buf.slice(0, idx)) as Record<string, unknown>;
        received.push(req);
        if (req.token !== token) {
          sock.end(`${JSON.stringify({ ok: false, error: "unauthorized" })}\n`);
          return;
        }
        if (req.op === "set_color") sock.end(`${JSON.stringify({ ok: true, color: req.color })}\n`);
        else if (req.op === "set_brush")
          sock.end(
            `${JSON.stringify({ ok: true, brushSize: req.size ?? 40, opacity: req.opacity ?? 1 })}\n`,
          );
        else if (req.op === "paint_strokes")
          sock.end(`${JSON.stringify({ ok: true, painted: 1 })}\n`);
        else if (req.op === "save") sock.end(`${JSON.stringify({ ok: true })}\n`);
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    cleanups.push(() => server.close());
    const port = (server.address() as NodeNet.AddressInfo).port;
    const pid = 42424;
    NodeFS.mkdirSync(NodePath.join(home, "bridges"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(home, "bridges", `krita-${pid}.json`),
      JSON.stringify({ pid, port, token }),
    );

    expect(hasKritaBridge(pid, home)).toBe(true);
    const win: AppWindow = {
      appId: "krita.exe",
      name: "krita.exe",
      pid,
      windowId: 99,
      title: "Night.png - Krita",
      layer: 0,
      isShown: true,
      closings: 0,
      bounds: { x: 0, y: 0, width: 1000, height: 800 },
    };
    const ac = new AbortController();

    expect(
      await tryBridgeStep(
        win,
        "set_value",
        { ref: "vixi_krita_color", value: "#facc15" },
        ac.signal,
      ),
    ).toEqual({ handled: true });
    expect(
      await tryBridgeStep(win, "set_value", { ref: "vixi_krita_size", value: "36" }, ac.signal),
    ).toEqual({ handled: true });
    expect(await tryBridgeStep(win, "press", { key: "ctrl+s" }, ac.signal)).toEqual({
      handled: true,
    });

    const moved: Array<{ x: number; y: number }> = [];
    const drew = await tryBridgeDraw(
      win,
      [
        [
          { x: 100, y: 100 },
          { x: 200, y: 150 },
          { x: 300, y: 120 },
        ],
      ],
      (p) => moved.push(p),
      ac.signal,
    );
    expect(drew).toBe(true);
    expect(moved.length).toBeGreaterThanOrEqual(2);
    expect(received.map((r) => r.op)).toEqual(["set_color", "set_brush", "save", "paint_strokes"]);
  });

  it("communicates with LinuxHelperClient over NDJSON and fails closed on errors", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const child = Object.assign(new EventEmitter(), {
      stdin,
      stdout,
      pid: 777,
      kill: () => true,
    });
    stdin.setEncoding("utf8");
    stdin.on("data", (chunk: string) => {
      for (const line of chunk.split("\n")) {
        if (!line.trim()) continue;
        const req = JSON.parse(line) as { id: number; op: string };
        if (req.op === "lock") {
          stdout.write(`${JSON.stringify({ id: req.id, ok: true, value: { locked: false } })}\n`);
        } else if (req.op === "focus") {
          stdout.write(
            `${JSON.stringify({ id: req.id, ok: true, value: { password: true, here: true } })}\n`,
          );
        } else if (req.op === "coverAt") {
          stdout.write(`${JSON.stringify({ id: req.id, ok: true, value: { clear: true } })}\n`);
        }
      }
    });

    const client = new LinuxHelperClient(() => {
      queueMicrotask(() => stdout.write(`${JSON.stringify({ event: "ready", pid: 777 })}\n`));
      return child;
    });
    cleanups.push(() => client.close());

    expect(await client.isLocked()).toBe(false);
    expect(await client.focus({ pid: 10, windowId: 20 })).toEqual({ password: true, here: true });
    expect(await client.coverAt({ pid: 10, windowId: 20, at: { x: 5, y: 5 } })).toBe(true);

    // Fail-closed when helper cannot start
    const broken = new LinuxHelperClient(() => undefined);
    expect(await broken.isLocked()).toBe(true);
    expect(await broken.coverAt({ pid: 10, windowId: 20, at: { x: 5, y: 5 } })).toBe(false);
  });

  it("propagates password protection when a password Edit is collapsed into a ComboBox", () => {
    const out = outlineOf(
      {
        window_title: "Login",
        elements: [
          {
            element_index: 0,
            parent_index: null,
            role: "ComboBox",
            label: "Account",
            frame: { x: 10, y: 10, w: 200, h: 30 },
          },
          {
            element_index: 1,
            parent_index: 0,
            role: "Edit",
            label: "Account",
            value: "top-secret",
            is_password: true,
            frame: { x: 10, y: 10, w: 200, h: 30 },
          },
        ],
      },
      { x: 0, y: 0, width: 400, height: 300 },
    );
    expect(out.nodes).toHaveLength(1);
    expect(out.nodes[0]?.password).toBe(true);
    expect(out.nodes[0]?.value).toBeUndefined();
    expect(out.nodes[0]?.notes).toContain("password");
  });

  it("refuses computer_app focus when canForeground is false (strict zero-steal)", async () => {
    const { call, of } = world({
      engine: {
        platform: "win32",
        canForeground: false,
        foreground: {
          idleMs: async () => 5000,
          frontmost: async () => ({ pid: 999, windowId: 999 }),
        },
      },
    });
    const res = await call("computer_app", { action: "focus", window_id: 21 });
    expect(res.status).not.toBe("ok");
    expect(of("bring_to_front")).toHaveLength(0);
  });

  it("keeps Linux single-window safety even when windowState helper is present", async () => {
    const { call, of } = world({
      engine: {
        platform: "linux",
        linuxDisplay: async () => "x11",
        windowState: async () => ({ blank: true, complete: true, documentKnown: true }),
      },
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
    expect((await call("computer_observe", { window_id: 11 })).status).toBe("blocked");
    expect(of("get_window_state")).toHaveLength(0);
  });
});
