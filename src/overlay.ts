// Native macOS Space-bound, z-ordered Vixi overlay client (NDJSON over stdin/stdout).
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { BRANDED_MAC_APP_NAME, driverInstallDir } from "./driver/fetch.ts";

const MAX_OVERLAY_LINE_BYTES = 256 * 1024;

export interface OverlayAttachParams {
  readonly windowId: number;
  readonly app: string;
  readonly note?: string;
  readonly threadId?: string;
}

export interface OverlayCursorParams {
  readonly windowId: number;
  readonly x?: number;
  readonly y?: number;
  readonly toX?: number;
  readonly toY?: number;
  readonly action?: string;
  readonly label?: string;
  readonly dir?: "up" | "down";
  readonly live?: boolean;
  readonly durationMs?: number;
}

export interface OverlayNoteParams {
  readonly windowId: number;
  readonly note: string;
}

export interface OverlayStateParams {
  readonly windowId: number;
  readonly state: "active" | "idle" | "takeover" | "stopped";
}

export interface OverlayHandoffParams {
  readonly windowId: number;
  readonly open: boolean;
  readonly message?: string;
}

export type OverlayEvent =
  | {
      readonly event: "action";
      readonly action: "stop" | "take_control" | "handoff_continue";
      readonly windowId: number;
      readonly threadId?: string;
    }
  | {
      readonly event: "window_closed";
      readonly windowId: number;
    }
  | {
      readonly event: "disconnected";
    };

export interface ComputerOverlay {
  attach(params: OverlayAttachParams): void;
  cursor(params: OverlayCursorParams): void;
  note(params: OverlayNoteParams): void;
  state?(params: OverlayStateParams): void;
  handoff?(params: OverlayHandoffParams): void;
  detach(windowId: number): void;
  detachAll(): void;
  onAction(listener: (event: OverlayEvent) => void): () => void;
  close(): void;
}

export function noopOverlay(): ComputerOverlay {
  return {
    attach: () => undefined,
    cursor: () => undefined,
    note: () => undefined,
    state: () => undefined,
    handoff: () => undefined,
    detach: () => undefined,
    detachAll: () => undefined,
    onAction: () => () => undefined,
    close: () => undefined,
  };
}

function isExecutable(filePath: string): boolean {
  try {
    NodeFS.accessSync(filePath, NodeFS.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveOverlayBinaryPath(): string | undefined {
  const override = process.env.VIXI_OVERLAY_BIN;
  if (override && isExecutable(override)) return override;
  const candidates: string[] = [];
  for (const url of [
    new URL("./vixi-overlay", import.meta.url),
    new URL("../assets/vixi-overlay", import.meta.url),
    new URL("../../assets/vixi-overlay", import.meta.url),
  ]) {
    candidates.push(NodeURL.fileURLToPath(url));
  }
  candidates.push(
    NodePath.join(driverInstallDir(), BRANDED_MAC_APP_NAME, "Contents", "MacOS", "vixi-overlay"),
    NodePath.join("/Applications", BRANDED_MAC_APP_NAME, "Contents", "MacOS", "vixi-overlay"),
  );
  return candidates.find(isExecutable);
}

export interface OverlayChildLike {
  readonly stdin: NodeJS.WritableStream | null;
  readonly stdout: NodeJS.ReadableStream | null;
  kill(signal?: NodeJS.Signals): boolean;
  once(event: "exit" | "error", listener: () => void): unknown;
}

export interface NativeMacOverlayOptions {
  readonly binaryPath?: () => string | undefined;
  readonly spawn?: (command: string) => OverlayChildLike;
}

export class NativeMacOverlay implements ComputerOverlay {
  private readonly resolveBinary: () => string | undefined;
  private readonly spawnChild: (command: string) => OverlayChildLike;
  private readonly listeners = new Set<(event: OverlayEvent) => void>();
  private child: OverlayChildLike | undefined;
  private buffer = "";
  private closed = false;

  constructor(options: NativeMacOverlayOptions = {}) {
    this.resolveBinary = options.binaryPath ?? resolveOverlayBinaryPath;
    this.spawnChild =
      options.spawn ??
      ((command) =>
        NodeChildProcess.spawn(command, [], {
          stdio: ["pipe", "pipe", "ignore"],
        }));
  }

  private emit(event: OverlayEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  private ensureProcess(): OverlayChildLike | undefined {
    if (this.closed) return undefined;
    if (this.child) return this.child;
    const binary = this.resolveBinary();
    if (!binary) return undefined;
    let proc: OverlayChildLike;
    try {
      proc = this.spawnChild(binary);
    } catch {
      return undefined;
    }
    this.child = proc;
    this.buffer = "";
    const clear = () => {
      if (this.child === proc) {
        this.child = undefined;
        if (!this.closed) this.emit({ event: "disconnected" });
      }
    };
    proc.once("exit", clear);
    proc.once("error", clear);
    proc.stdin?.on("error", clear);
    proc.stdout?.setEncoding("utf8");
    proc.stdout?.on("data", (chunk: string) => {
      this.buffer += chunk;
      if (Buffer.byteLength(this.buffer, "utf8") > MAX_OVERLAY_LINE_BYTES) {
        this.buffer = "";
        proc.kill("SIGTERM");
        clear();
        return;
      }
      let nl: number;
      while ((nl = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, nl).trim();
        this.buffer = this.buffer.slice(nl + 1);
        if (!line) continue;
        try {
          const parsed = JSON.parse(line) as unknown;
          if (typeof parsed !== "object" || parsed === null) continue;
          const ev = parsed as OverlayEvent;
          if (
            (ev.event === "action" &&
              (ev.action === "stop" ||
                ev.action === "take_control" ||
                ev.action === "handoff_continue") &&
              typeof ev.windowId === "number") ||
            (ev.event === "window_closed" && typeof ev.windowId === "number")
          ) {
            this.emit(ev);
          }
        } catch {
          // Ignore malformed stdout lines.
        }
      }
    });
    return proc;
  }

  private send(payload: Record<string, unknown>, launchIfStopped = false): void {
    const proc = launchIfStopped ? this.ensureProcess() : this.child;
    if (!proc?.stdin) return;
    try {
      proc.stdin.write(`${JSON.stringify(payload)}\n`);
    } catch {
      this.child = undefined;
      if (!this.closed) this.emit({ event: "disconnected" });
    }
  }

  attach(params: OverlayAttachParams): void {
    this.send(
      {
        op: "attach",
        windowId: params.windowId,
        app: params.app,
        ...(params.note !== undefined ? { note: params.note } : {}),
        ...(params.threadId !== undefined ? { threadId: params.threadId } : {}),
      },
      true,
    );
  }

  cursor(params: OverlayCursorParams): void {
    this.send({
      op: "cursor",
      windowId: params.windowId,
      ...(params.x !== undefined ? { x: params.x } : {}),
      ...(params.y !== undefined ? { y: params.y } : {}),
      ...(params.toX !== undefined ? { toX: params.toX } : {}),
      ...(params.toY !== undefined ? { toY: params.toY } : {}),
      ...(params.action !== undefined ? { action: params.action } : {}),
      ...(params.label !== undefined ? { label: params.label } : {}),
      ...(params.dir !== undefined ? { dir: params.dir } : {}),
      ...(params.live !== undefined ? { live: params.live } : {}),
      ...(params.durationMs !== undefined ? { durationMs: params.durationMs } : {}),
    });
  }

  note(params: OverlayNoteParams): void {
    this.send({
      op: "note",
      windowId: params.windowId,
      note: params.note,
    });
  }

  state(params: OverlayStateParams): void {
    this.send({
      op: "state",
      windowId: params.windowId,
      state: params.state,
    });
  }

  handoff(params: OverlayHandoffParams): void {
    this.send({
      op: "handoff",
      windowId: params.windowId,
      open: params.open,
      ...(params.message !== undefined ? { message: params.message } : {}),
    });
  }

  detach(windowId: number): void {
    this.send({ op: "detach", windowId });
  }

  detachAll(): void {
    this.send({ op: "detach_all" });
  }

  onAction(listener: (event: OverlayEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  close(): void {
    this.closed = true;
    const proc = this.child;
    this.child = undefined;
    if (!proc) return;
    try {
      proc.stdin?.end();
    } catch {
      proc.kill("SIGTERM");
    }
  }
}
