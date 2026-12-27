// Client for the Windows native helper (`vixi-helper.exe`) over private inherited stdio NDJSON.
// Implements the same desktop safety, focus, privacy, FrontGuard, KeyHold, and Pen contracts as macOS AppClient.
import * as NodeChildProcess from "node:child_process";

import type { Dock, Focus, WindowProbe } from "./appClient.ts";
import type { ChildLike } from "./driver/mcpStdio.ts";
import type { GuardedApp, Hold, Holds, KeepBackEvents } from "./frontGuard.ts";
import { UserActiveError, type Front } from "./leases.ts";
import type { WindowPoint } from "./overlay.ts";
import type { RawElement } from "./passwords.ts";
import {
  PenError,
  type Click,
  type Pen,
  type PenCapabilities,
  type PenJob,
  type Presses,
} from "./pen.ts";
import { bundledFile } from "./paths.ts";
import type { AppIdentity } from "./policy.ts";
import type { CameraRequest, Shot } from "./views.ts";

const MAX_LINE = 512 * 1024;
const MAX_PICTURE = 8 * 1024 * 1024;
const ANSWER_MS = 2000;
const INPUT_MS = 35_000;
const START_MS = 5000;

interface Pending {
  maxLine: number;
  resolve(value: Record<string, unknown>): void;
  reject(error: Error): void;
  onProgress?: ((at: WindowPoint) => void) | undefined;
}

export interface WinHelperOptions {
  readonly spawn?: () => ChildLike | undefined;
  readonly capabilities?: PenCapabilities;
  readonly backgroundDraw?: boolean;
}

export class WinHelperClient implements Pen, Holds, Dock {
  readonly capabilities: PenCapabilities;
  readonly backgroundDraw: boolean;
  private readonly spawnFn: () => ChildLike | undefined;
  private child: ChildLike | undefined;
  private starting: Promise<ChildLike> | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly holdEvents = new Map<number, KeepBackEvents>();
  private closed = false;

  constructor(options: WinHelperOptions = {}) {
    this.spawnFn = options.spawn ?? spawnWinHelper;
    // By default on Windows, let cua-driver handle UIA clicks/typing and use background child-HWND draw
    // (or app bridges like Krita/Calc) so Vixi never steals the user's cursor or keyboard.
    this.capabilities = options.capabilities ?? { draw: true, click: false, press: false };
    this.backgroundDraw = options.backgroundDraw ?? true;
  }

  private async ensureStarted(): Promise<ChildLike> {
    if (this.closed) throw new PenError("unavailable", "Windows helper closed");
    if (this.child) return this.child;
    if (this.starting) return this.starting;
    this.starting = new Promise<ChildLike>((resolve, reject) => {
      const child = this.spawnFn();
      if (!child || !child.stdin || !child.stdout) {
        reject(new PenError("unavailable", "vixi-helper.exe is not built or missing"));
        return;
      }
      let ready = false;
      let parts: string[] = [];
      let length = 0;
      const timer = setTimeout(() => {
        if (!ready) {
          child.kill();
          reject(new PenError("unavailable", "vixi-helper.exe timed out starting"));
        }
      }, START_MS);
      timer.unref();

      const onGone = () => {
        clearTimeout(timer);
        if (this.child === child) this.child = undefined;
        this.holdEvents.clear();
        for (const entry of this.pending.values()) {
          entry.reject(new PenError("unavailable", "vixi-helper.exe exited"));
        }
        this.pending.clear();
        if (!ready) reject(new PenError("unavailable", "vixi-helper.exe exited before ready"));
      };

      child.once("exit", onGone);
      child.once("error", onGone);
      child.stdin.on("error", onGone);
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        // Accumulate a picture once. Discard an oversized line through its newline,
        // keeping any replies to other questions that share the same read.
        const lines = chunk.split("\n");
        for (const [index, part] of lines.entries()) {
          length += part.length;
          if (length <= MAX_PICTURE) parts.push(part);
          if (index === lines.length - 1) break;
          const line = length <= MAX_PICTURE ? parts.join("") : "";
          parts = [];
          length = 0;
          if (!line) continue;
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(line) as Record<string, unknown>;
          } catch {
            continue;
          }
          if (
            line.length > MAX_LINE &&
            (typeof msg.id !== "number" || this.pending.get(msg.id)?.maxLine !== MAX_PICTURE)
          )
            continue;
          if (!ready && msg.event === "ready") {
            ready = true;
            clearTimeout(timer);
            this.child = child;
            resolve(child);
            continue;
          }
          if (typeof msg.progressId === "number" && Array.isArray(msg.at) && msg.at.length === 2) {
            const p = this.pending.get(msg.progressId);
            p?.onProgress?.({ x: Number(msg.at[0]), y: Number(msg.at[1]) });
            continue;
          }
          if (msg.event === "keepBack" && typeof msg.holdId === "number") {
            const ev = this.holdEvents.get(msg.holdId);
            const chosen = msg.chosen as { pid?: number; windowId?: number } | undefined;
            const left = msg.left as { pid?: number } | undefined;
            if (chosen && typeof chosen.pid === "number") {
              ev?.onChosen?.({
                pid: chosen.pid,
                ...(typeof chosen.windowId === "number" ? { windowId: chosen.windowId } : {}),
              });
            }
            if (left && typeof left.pid === "number") {
              ev?.onLeft?.(left.pid);
            }
            continue;
          }
          if (typeof msg.id === "number") {
            const entry = this.pending.get(msg.id);
            if (!entry) continue;
            this.pending.delete(msg.id);
            if (msg.ok === false) {
              entry.reject(
                new PenError(
                  typeof msg.code === "string" ? msg.code : "failed",
                  typeof msg.error === "string" ? msg.error : "helper failed",
                ),
              );
            } else {
              entry.resolve((msg.value as Record<string, unknown> | undefined) ?? {});
            }
          }
        }
      });
    }).finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  private async request(
    payload: Record<string, unknown>,
    options: {
      signal?: AbortSignal;
      timeoutMs?: number;
      onProgress?: (at: WindowPoint) => void;
    } = {},
  ): Promise<Record<string, unknown>> {
    const { signal, timeoutMs = ANSWER_MS, onProgress } = options;
    if (signal?.aborted) throw new PenError("stopped", "stopped");
    const child = await this.ensureStarted();
    if (signal?.aborted) throw new PenError("stopped", "stopped");
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.pending.delete(id);
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new PenError("unavailable", "vixi-helper.exe timed out"));
      }, timeoutMs);
      timer.unref();
      const onAbort = () => {
        cleanup();
        this.sendFireAndForget({ id: this.nextId++, op: "cancel", requestId: id });
        reject(new PenError("stopped", "stopped"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, {
        maxLine: payload.op === "look" ? MAX_PICTURE : MAX_LINE,
        resolve: (val) => {
          cleanup();
          resolve(val);
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
        onProgress,
      });
      try {
        child.stdin?.write(`${JSON.stringify({ id, ...payload })}\n`);
      } catch (error) {
        cleanup();
        reject(new PenError("unavailable", String(error)));
      }
    });
  }

  private sendFireAndForget(payload: Record<string, unknown>): void {
    try {
      this.child?.stdin?.write(`${JSON.stringify(payload)}\n`);
    } catch {
      // Ignore broken pipe during shutdown.
    }
  }

  look(request: CameraRequest, signal?: AbortSignal): Promise<Shot> {
    return this.request(
      { op: "look", ...request },
      { timeoutMs: request.ms + ANSWER_MS, ...(signal ? { signal } : {}) },
    );
  }

  async isLocked(): Promise<boolean> {
    const query = () =>
      this.request({ op: "lock" })
        .then((v) => (typeof v.locked === "boolean" ? v.locked : undefined))
        .catch(() => undefined);
    const first = await query();
    if (first !== undefined) return first;
    const second = await query();
    return second ?? true;
  }

  async user(): Promise<{ idleMs: number; isLocked?: boolean; front?: Front }> {
    return this.request({ op: "user" })
      .then((v) => ({
        idleMs: typeof v.idleMs === "number" ? v.idleMs : 0,
        ...(v.locked === true ? { isLocked: true } : {}),
        ...(typeof v.pid === "number"
          ? {
              front: {
                pid: v.pid,
                ...(typeof v.windowId === "number" ? { windowId: v.windowId } : {}),
              },
            }
          : {}),
      }))
      .catch(() => ({ idleMs: 0 }));
  }

  async screen(): Promise<AppIdentity[]> {
    const res = await this.request({ op: "screen" });
    const apps = res.apps as ReadonlyArray<{ id: string; name: string }> | undefined;
    if (!Array.isArray(apps)) {
      throw new PenError("unavailable", "Windows helper did not report visible apps");
    }
    return apps.map(({ id, name }) => ({ appId: id, name }));
  }

  async focus(window: { pid: number; windowId: number }): Promise<Focus> {
    return this.request({ op: "focus", window })
      .then((v) => {
        const frame =
          Array.isArray(v.frame) && v.frame.length === 4 ? (v.frame as number[]) : undefined;
        return {
          ...(typeof v.password === "boolean" ? { password: v.password } : {}),
          ...(v.here === true ? { here: true } : {}),
          ...(v.nowhere === true ? { nowhere: true } : {}),
          ...(v.cell === true ? { cell: true } : {}),
          ...(v.fileDialog === true ? { fileDialog: true } : {}),
          ...(frame ? { at: { x: frame[0]! + frame[2]! / 2, y: frame[1]! + frame[3]! / 2 } } : {}),
        };
      })
      .catch(() => ({}));
  }

  async windowState(
    window: { pid: number; windowId: number; inspect?: boolean; skipTableCells?: boolean },
    signal?: AbortSignal,
  ): Promise<WindowProbe | undefined> {
    return this.request({ op: "windowState", window }, signal ? { signal } : {})
      .then((v) => {
        if (typeof v.blank !== "boolean") return undefined;
        return {
          blank: v.blank,
          ...(typeof v.complete === "boolean" ? { complete: v.complete } : {}),
          documentKnown: v.documentKnown === true,
          ...(typeof v.cgTitle === "string" ? { cgTitle: v.cgTitle } : {}),
          ...(typeof v.axTitle === "string" ? { axTitle: v.axTitle } : {}),
          ...(typeof v.document === "string" ? { document: v.document } : {}),
          ...(Array.isArray(v.elements) ? { elements: v.elements as RawElement[] } : {}),
        };
      })
      .catch((error: unknown) => {
        if (signal?.aborted) throw error;
        return undefined;
      });
  }

  async coverAt(
    window: {
      pid: number;
      windowId: number;
      at: WindowPoint;
      ignorePid?: number;
      anyAbove?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<boolean> {
    return this.request(
      {
        op: "coverAt",
        window: {
          pid: window.pid,
          windowId: window.windowId,
          at: [window.at.x, window.at.y],
          ...(window.ignorePid === undefined ? {} : { ignorePid: window.ignorePid }),
          ...(window.anyAbove ? { anyAbove: true } : {}),
        },
      },
      signal ? { signal } : {},
    )
      .then((v) => v.clear === true)
      .catch((error: unknown) => {
        if (signal?.aborted) throw error;
        return false;
      });
  }

  async cellAt(
    window: { pid: number; windowId: number },
    at: WindowPoint,
  ): Promise<string | undefined> {
    return this.request({
      op: "cell",
      window: { pid: window.pid, windowId: window.windowId, at: [at.x, at.y] },
    })
      .then((v) => (typeof v.cell === "string" ? v.cell : undefined))
      .catch(() => undefined);
  }

  async bringForward(window: Front): Promise<void> {
    if (window.pid === undefined) return;
    await this.request({
      op: "bringForward",
      window: {
        pid: window.pid,
        ...(window.windowId === undefined ? {} : { windowId: window.windowId }),
      },
    });
  }

  async makeKey(window: { pid: number; windowId: number; again?: boolean }): Promise<void> {
    await this.request({ op: "makeKey", window }).catch(() => undefined);
  }

  async keepBack(app: GuardedApp, events?: KeepBackEvents): Promise<Hold> {
    const res = await this.request({
      op: "keepBack",
      app: { id: app.appId, ...(app.pid === undefined ? {} : { pid: app.pid }) },
    });
    const holdId = Number(res.holdId ?? 0);
    if (events && holdId > 0) this.holdEvents.set(holdId, events);
    const hold = {
      isOver: false,
      end: async () => {
        if (hold.isOver) return;
        hold.isOver = true;
        this.holdEvents.delete(holdId);
        if (holdId > 0) await this.request({ op: "endHold", holdId }).catch(() => undefined);
      },
    };
    return hold;
  }

  async letForward(holdsKeys: boolean): Promise<Hold> {
    let res: Record<string, unknown>;
    try {
      res = await this.request({ op: "letForward", forward: { holdsKeys } });
    } catch (error) {
      if (holdsKeys) {
        throw new UserActiveError(
          error instanceof Error ? error.message : "could not hold user keyboard",
        );
      }
      return { isOver: true, end: async () => undefined };
    }
    const holdId = Number(res.holdId ?? 0);
    const hold = {
      isOver: false,
      end: async () => {
        if (hold.isOver) return;
        hold.isOver = true;
        if (holdId > 0) await this.request({ op: "endHold", holdId }).catch(() => undefined);
      },
    };
    return hold;
  }

  async draw(job: PenJob, signal: AbortSignal, moved: (at: WindowPoint) => void): Promise<void> {
    const strokes = job.strokes.map((stroke) => stroke.flatMap((p) => [p.x, p.y]));
    await this.request(
      {
        op: "draw",
        ...(job.pid === undefined ? {} : { pid: job.pid }),
        windowId: job.windowId,
        strokes,
        ...(job.ms === undefined ? {} : { ms: job.ms }),
        background: this.backgroundDraw,
      },
      { signal, timeoutMs: INPUT_MS, onProgress: moved },
    );
  }

  async click(
    windowId: number,
    { at, ...click }: Click,
    signal: AbortSignal,
    expectedPid?: number,
  ): Promise<void> {
    await this.request(
      {
        op: "click",
        ...(expectedPid === undefined ? {} : { pid: expectedPid }),
        windowId,
        click: { ...click, at: [at.x, at.y] },
      },
      { signal, timeoutMs: INPUT_MS },
    );
  }

  async press(
    windowId: number,
    { keys, mouse }: Presses,
    signal: AbortSignal,
    expectedPid?: number,
  ): Promise<void> {
    await this.request(
      {
        op: "keys",
        ...(expectedPid === undefined ? {} : { pid: expectedPid }),
        windowId,
        keys,
        ...(mouse ? { mouse: [mouse.x, mouse.y] } : {}),
      },
      { signal, timeoutMs: INPUT_MS },
    );
  }

  async reopen(_pid: number): Promise<void> {
    throw new PenError("unsupported", "reopen is not supported on Windows");
  }

  async quit(pid: number): Promise<void> {
    await this.request({ op: "quit", pid });
  }

  close(): void {
    this.closed = true;
    const child = this.child;
    this.child = undefined;
    this.holdEvents.clear();
    for (const entry of this.pending.values()) {
      entry.reject(new PenError("unavailable", "Windows helper closed"));
    }
    this.pending.clear();
    child?.stdin?.end();
  }
}

export function hasWinHelper(): boolean {
  return bundledFile("vixi-helper.exe") !== undefined;
}

function spawnWinHelper(): ChildLike | undefined {
  const binary = bundledFile("vixi-helper.exe");
  return binary
    ? NodeChildProcess.spawn(binary, [], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true })
    : undefined;
}
