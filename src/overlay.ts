// The client of vixi-overlay (native/overlay), which draws the outline, the cursor and the bar over the agent's windows.
// Newline-delimited JSON over its stdin and stdout: docs/PROTOCOL.md "Overlay".
import * as NodeChildProcess from "node:child_process";

import type { ChildLike } from "./driver/mcpStdio.ts";
import { bundledFile } from "./paths.ts";
import type { Language } from "./words.ts";

const MAX_LINE = 64 * 1024;
/** An overlay that does not answer in this long is treated as absent: the cursor is decoration, never a dependency. */
const ANSWER_MS = 1500;
/** An overlay that dies at once is not started again and again. */
const RESTART_MS = 1000;

export type OverlayState = "active" | "idle" | "takeover" | "stopped";
export type OverlayButton = "takeover" | "stop" | "handback" | "dismiss" | "handoff_continue";
export type CursorAction =
  "move" | "click" | "dblclick" | "rightclick" | "type" | "scroll" | "hover" | "drag";

/** A point in the window's own points, from its top-left corner. */
export interface WindowPoint {
  readonly x: number;
  readonly y: number;
}

export interface CursorMessage {
  readonly action: CursorAction;
  readonly label: string;
  /** What the step acts on. Without it the cursor rests in the corner and shows the label as a status. */
  readonly at?: WindowPoint;
  /** Where a drag ends. */
  readonly to?: WindowPoint;
  /** How long a drag takes, so that the cursor moves with it. */
  readonly ms?: number;
  /** Which way a scroll goes. */
  readonly up?: boolean;
  /** The pen is moving: follow it. */
  readonly live?: boolean;
}

export interface Arrival {
  /** Milliseconds until the pointer is at its target. */
  readonly ms: number;
  /** Whether the window is on screen, so that somebody could be watching. */
  readonly visible: boolean;
}

export type OverlayEvent =
  | { readonly event: "button"; readonly windowId: number; readonly action: OverlayButton }
  | { readonly event: "window_closed"; readonly windowId: number }
  | { readonly event: "disconnected" };

export interface Overlay {
  readonly pid?: number | undefined;
  set(windowId: number, state: OverlayState, app: string): void;
  cursor(windowId: number, message: CursorMessage): Promise<Arrival>;
  follow(windowId: number, message: CursorMessage): void;
  /** Shows the "Your turn" banner; without a message it goes away. Returns whether there is an overlay to show it. */
  handoff(windowId: number, message?: string): boolean;
  /** Off while real clicks are sent, so that one can never land on the bar. */
  interactive(on: boolean): void;
  remove(windowId: number): void;
  onEvent(listener: (event: OverlayEvent) => void): void;
  close(): void;
}

const UNSEEN: Arrival = { ms: 0, visible: false };

export const noOverlay: Overlay = {
  set: () => undefined,
  cursor: async () => UNSEEN,
  follow: () => undefined,
  handoff: () => false,
  interactive: () => undefined,
  remove: () => undefined,
  onEvent: () => undefined,
  close: () => undefined,
};

export class NativeOverlay implements Overlay {
  private readonly spawn: () => ChildLike | undefined;
  private readonly language: Language | undefined;
  private readonly listeners: Array<(event: OverlayEvent) => void> = [];
  private readonly waiting = new Map<number, (arrival: Arrival) => void>();
  private child: ChildLike | undefined;
  private startedAt = -Infinity;
  private nextId = 1;

  /** Without a language the overlay speaks English. */
  constructor(language?: Language, spawn: () => ChildLike | undefined = spawnOverlay) {
    this.language = language;
    this.spawn = spawn;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  set(windowId: number, state: OverlayState, app: string): void {
    if (!this.child) {
      this.child = this.start();
      const { words, rtl } = this.language ?? {};
      if (words) this.send({ op: "strings", strings: { ...words, rtl } });
    }
    this.send({ op: "set", windowId, state, app });
  }

  cursor(windowId: number, cursor: CursorMessage): Promise<Arrival> {
    if (!this.child) return Promise.resolve(UNSEEN);
    const id = this.nextId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => settle(UNSEEN), ANSWER_MS);
      timer.unref();
      const settle = (arrival: Arrival) => {
        clearTimeout(timer);
        this.waiting.delete(id);
        resolve(arrival);
      };
      this.waiting.set(id, settle);
      this.send({ op: "cursor", windowId, id, cursor });
    });
  }

  follow(windowId: number, cursor: CursorMessage): void {
    this.send({ op: "cursor", windowId, cursor });
  }

  handoff(windowId: number, message?: string): boolean {
    this.send({ op: "handoff", windowId, open: message !== undefined, message });
    return this.child !== undefined;
  }

  interactive(on: boolean): void {
    this.send({ op: "interactive", on });
  }

  remove(windowId: number): void {
    this.send({ op: "remove", windowId });
  }

  onEvent(listener: (event: OverlayEvent) => void): void {
    this.listeners.push(listener);
  }

  /** The overlay takes everything down and exits when its input ends. */
  close(): void {
    const child = this.child;
    this.child = undefined;
    for (const settle of [...this.waiting.values()]) settle(UNSEEN);
    this.waiting.clear();
    child?.stdin?.end();
  }

  private start(): ChildLike | undefined {
    if (performance.now() - this.startedAt < RESTART_MS) return undefined;
    this.startedAt = performance.now();
    const child = this.spawn();
    if (!child) return undefined;
    const gone = () => {
      if (this.child !== child) return;
      this.child = undefined;
      for (const settle of [...this.waiting.values()]) settle(UNSEEN);
      this.waiting.clear();
      this.emit({ event: "disconnected" });
    };
    child.once("exit", gone);
    child.once("error", gone);
    child.stdin?.on("error", () => {
      child.kill();
      gone();
    });
    let buffer = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      const lines = (buffer + chunk).split("\n");
      buffer = lines.pop() ?? "";
      if (buffer.length > MAX_LINE || lines.some((l) => l.length > MAX_LINE)) {
        buffer = "";
        child.kill();
        return;
      }
      for (const line of lines) this.receive(line);
    });
    return child;
  }

  private receive(line: string): void {
    let message: { event?: string; id?: number; ms?: number; visible?: boolean };
    try {
      message = JSON.parse(line) as typeof message;
    } catch {
      return;
    }
    if (message.event === "cursor") {
      this.waiting.get(message.id ?? 0)?.({
        ms: message.ms ?? 0,
        visible: message.visible === true,
      });
    } else if (message.event === "button" || message.event === "window_closed") {
      this.emit(message as OverlayEvent);
    }
  }

  private emit(event: OverlayEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  private send(message: Record<string, unknown>): void {
    this.child?.stdin?.write(`${JSON.stringify(message)}\n`);
  }
}

function spawnOverlay(): ChildLike | undefined {
  if (process.platform === "linux") {
    const script = bundledFile("vixi_linux_overlay.py");
    return script
      ? NodeChildProcess.spawn("/usr/bin/python3", ["-I", "-B", script], {
          stdio: ["pipe", "pipe", "ignore"],
        })
      : undefined;
  }
  const name = process.platform === "win32" ? "vixi-overlay.exe" : "vixi-overlay";
  const binary = bundledFile(name);
  return binary
    ? NodeChildProcess.spawn(binary, [], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true })
    : undefined;
}
