// The client of vixi-overlay (native/overlay), which draws the outline, the cursor and the bar over the agent's windows.
// Newline-delimited JSON over its stdin and stdout: docs/PROTOCOL.md "Overlay".
import * as NodeChildProcess from "node:child_process";

import type { ChildLike } from "./driver/mcpStdio.ts";
import { bundledFile } from "./paths.ts";
import type { Bounds, Picture } from "./preview/session.ts";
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

/** What the floating window shows of one session. The overlay decides whether it does (docs/PROTOCOL.md). */
export interface FloatMessage {
  /** The MCP server's process: the app with the chat has started it, or a process that did. */
  readonly from: number;
  /** The reply it belongs to. */
  readonly card: number;
  /** The chat can have a card, and somebody has it before them. */
  readonly hasCard: boolean;
  readonly isWatched: boolean;
  readonly view: string;
  readonly kind: "tab" | "window";
  readonly title: string;
  /** When the agent last used it. */
  readonly at: number;
  readonly place: number;
  readonly count: number;
  readonly isLost: boolean;
  /** Where the browser window with the tab is, if the tab is the one on top in it. */
  readonly bounds?: Bounds | undefined;
  readonly pid?: number | undefined;
  readonly windowId?: number | undefined;
  readonly picture?: Picture | undefined;
}

export type OverlayEvent =
  | {
      readonly event: "float_button";
      readonly chat: string;
      readonly card: number;
      readonly view: string;
      readonly action: "open" | "close" | "off";
    }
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
  /** Says what `chat` has for the floating window, nothing if it has none. Resolves with whether that needs pictures now. */
  float(chat: string, message?: FloatMessage): Promise<boolean>;
  onEvent(listener: (event: OverlayEvent) => void): void;
  close(): void;
}

/** What it says to a question: `cursor` or `float`. */
interface Answer {
  readonly ms?: number;
  readonly visible?: boolean;
  readonly wants?: boolean;
}

const EVENTS = new Set(["button", "window_closed", "float_button"]);

const UNSEEN: Arrival = { ms: 0, visible: false };

export const noOverlay: Overlay = {
  set: () => undefined,
  cursor: async () => UNSEEN,
  follow: () => undefined,
  handoff: () => false,
  interactive: () => undefined,
  remove: () => undefined,
  float: async () => false,
  onEvent: () => undefined,
  close: () => undefined,
};

export class NativeOverlay implements Overlay {
  private readonly spawn: () => ChildLike | undefined;
  private readonly language: Language | undefined;
  private readonly listeners: Array<(event: OverlayEvent) => void> = [];
  private readonly waiting = new Map<number, (answer: Answer | undefined) => void>();
  private child: ChildLike | undefined;
  private startedAt = -Infinity;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private nextId = 1;
  private isInteractive = true;

  /** Without a language the overlay speaks English. */
  constructor(language?: Language, spawn: () => ChildLike | undefined = spawnOverlay) {
    this.language = language;
    this.spawn = spawn;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  set(windowId: number, state: OverlayState, app: string): void {
    this.ready();
    this.send({ op: "set", windowId, state, app });
  }

  async cursor(windowId: number, cursor: CursorMessage): Promise<Arrival> {
    const answer = await this.ask({ op: "cursor", windowId, cursor });
    return answer ? { ms: answer.ms ?? 0, visible: answer.visible === true } : UNSEEN;
  }

  async float(chat: string, message?: FloatMessage): Promise<boolean> {
    if (message) this.ready();
    else this.send({ op: "float", chat });
    return !!message && (await this.ask({ op: "float", chat, ...message }))?.wants === true;
  }

  /** Starts it if it isn't running. */
  private ready(): void {
    if (this.child) return;
    this.child = this.start();
    const { words, rtl } = this.language ?? {};
    if (words) this.send({ op: "strings", strings: { ...words, rtl } });
    if (!this.isInteractive) this.interactive(false);
  }

  private ask(message: Record<string, unknown>): Promise<Answer | undefined> {
    if (!this.child) return Promise.resolve(undefined);
    const id = this.nextId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => settle(undefined), ANSWER_MS);
      timer.unref();
      const settle = (answer: Answer | undefined) => {
        clearTimeout(timer);
        this.waiting.delete(id);
        resolve(answer);
      };
      this.waiting.set(id, settle);
      this.send({ ...message, id });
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
    this.isInteractive = on;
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
    for (const settle of [...this.waiting.values()]) settle(undefined);
    this.waiting.clear();
    child?.stdin?.end();
  }

  private start(): ChildLike | undefined {
    const rest = this.startedAt + RESTART_MS - performance.now();
    if (rest > 0) {
      // Once it may, all that there is has to be drawn, not only what happens to come next.
      this.retry ??= setTimeout(() => {
        this.retry = undefined;
        this.emit({ event: "disconnected" });
      }, rest).unref();
      return undefined;
    }
    this.startedAt = performance.now();
    const child = this.spawn();
    if (!child) return undefined;
    const gone = () => {
      if (this.child !== child) return;
      this.child = undefined;
      for (const settle of [...this.waiting.values()]) settle(undefined);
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
    let message: Answer & { event?: string; id?: number };
    try {
      message = JSON.parse(line) as typeof message;
    } catch {
      return;
    }
    if (message.event === "cursor" || message.event === "float") {
      this.waiting.get(message.id ?? 0)?.(message);
    } else if (EVENTS.has(message.event ?? "")) {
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
