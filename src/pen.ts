// Input that Vixi sends itself, and not through the driver: the path of a pen stroke, and the client of "Vixi Computer Use.app"
// (native/app). Its pen draws a whole stroke as one press, a move for every point and one release. Its clicks and keys are for
// windows whose app does not say what is in them. All of it goes to the target window only.
import * as NodeNet from "node:net";

import type { WindowPoint } from "./overlay.ts";

const MAX_MOVES = 2000;
/** One point per this many pixels of path: closer than an app can tell apart, and still smooth. */
const SPACING = 4;
/** How often the pen moves: as often as a good mouse. */
const MOVE_MS = 1000 / 120;
const MAX_LINE = 64 * 1024;
/** Longer than any stroke, or the wait for another agent's: a pen this quiet is not going to answer. */
const SILENCE_MS = 30_000;
/** More than one key takes. */
const KEY_MS = 50;
/** The app asks another one, which may be busy. */
const ANSWER_MS = 1500;

export interface PenJob {
  readonly windowId: number;
  /** In the window's own points. */
  readonly strokes: ReadonlyArray<ReadonlyArray<WindowPoint>>;
  /** From press to release of each stroke. */
  readonly ms: number;
}

/** A click, or without a count only a move of the mouse. */
export interface Click {
  readonly at: WindowPoint;
  readonly count: 0 | 1 | 2;
  readonly isRight: boolean;
  readonly modifiers: ReadonlyArray<string>;
}

/** A key by its name or its character, and what is held with it. */
export interface KeyPress {
  readonly key: string;
  readonly modifiers: ReadonlyArray<string>;
}

/** Each of them rejects with a PenError. */
export interface Pen {
  /** An abort lifts the pen where it is. */
  draw(job: PenJob, signal: AbortSignal, moved: (at: WindowPoint) => void): Promise<void>;
  click(windowId: number, click: Click, signal: AbortSignal): Promise<void>;
  press(windowId: number, keys: ReadonlyArray<KeyPress>, signal: AbortSignal): Promise<void>;
}

/** What has the keyboard in a window, as far as its app says. */
export interface Focus {
  readonly password?: boolean;
  /** Where typed text goes, in the window's own points: its centre, or the insertion point in a text area. */
  readonly at?: WindowPoint;
}

export class PenError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * The points a stroke of `ms` passes through, those given included. Linear: straight segments. Smooth: a Catmull-Rom spline
 * through every point.
 */
export function drawPath(
  points: ReadonlyArray<WindowPoint>,
  { smooth = false, ms = Infinity } = {},
): WindowPoint[] {
  const lengths = points.slice(1).map((p, i) => Math.hypot(p.x - points[i]!.x, p.y - points[i]!.y));
  const total = lengths.reduce((a, b) => a + b, 0);
  const moves = Math.max(lengths.length, Math.min(MAX_MOVES, total / SPACING, ms / MOVE_MS));
  const out: WindowPoint[] = [points[0]!];
  for (const [i, length] of lengths.entries()) {
    const p1 = points[i]!;
    const p2 = points[i + 1]!;
    const p0 = points[i - 1] ?? p1;
    const p3 = points[i + 2] ?? p2;
    const n = Math.max(1, Math.round(total > 0 ? (moves * length) / total : 1));
    for (let k = 1; k < n; k++) {
      const t = k / n;
      const at = (a: number, b: number, c: number, d: number) =>
        smooth
          ? 0.5 *
            (2 * b +
              (c - a) * t +
              (2 * a - 5 * b + 4 * c - d) * t ** 2 +
              (3 * b - a - 3 * c + d) * t ** 3)
          : b + (c - b) * t;
      out.push({ x: at(p0.x, p1.x, p2.x, p3.x), y: at(p0.y, p1.y, p2.y, p3.y) });
    }
    out.push(p2);
  }
  return out;
}

type Answer = {
  readonly at?: readonly [number, number];
  readonly ok?: boolean;
  readonly password?: boolean;
  readonly frame?: readonly [x: number, y: number, width: number, height: number];
  readonly code?: string;
  readonly error?: string;
};

function isDone(answer: Answer): { value: undefined } {
  if (answer.ok) return { value: undefined };
  throw new PenError(answer.code ?? "failed", answer.error ?? "the app could not do it");
}

/** The client of the app's own socket. One connection per request: closing it is what stops the pen. */
export class AppPen implements Pen {
  private readonly socketPath: string;

  constructor(socketPath: string) {
    this.socketPath = socketPath;
  }

  draw(job: PenJob, signal: AbortSignal, moved: (at: WindowPoint) => void): Promise<void> {
    const strokes = job.strokes.map((stroke) => stroke.flatMap((p) => [p.x, p.y]));
    const request = { windowId: job.windowId, strokes, ms: job.ms };
    return this.ask(request, { signal, silenceMs: SILENCE_MS }, (answer) => {
      if (answer.at) return void moved({ x: answer.at[0], y: answer.at[1] });
      return isDone(answer);
    });
  }

  click(windowId: number, { at, ...click }: Click, signal: AbortSignal): Promise<void> {
    const request = { windowId, click: { ...click, at: [at.x, at.y] } };
    return this.ask(request, { signal, silenceMs: SILENCE_MS }, isDone);
  }

  press(windowId: number, keys: ReadonlyArray<KeyPress>, signal: AbortSignal): Promise<void> {
    const silenceMs = SILENCE_MS + keys.length * KEY_MS;
    return this.ask({ windowId, keys }, { signal, silenceMs }, isDone);
  }

  focus(window: { pid: number; windowId: number }): Promise<Focus> {
    return this.ask({ focus: window }, { silenceMs: ANSWER_MS }, ({ password, frame }) => {
      const [x, y, width, height] = frame ?? [];
      const at = frame && { x: x! + width! / 2, y: y! + height! / 2 };
      return { value: { ...(password === undefined ? {} : { password }), ...(at ? { at } : {}) } };
    }).catch(() => ({}));
  }

  /** Sends one request and hands on each line of the answer until one of them settles it. */
  private ask<T>(
    request: unknown,
    { signal, silenceMs }: { signal?: AbortSignal; silenceMs: number },
    read: (answer: Answer) => { value: T } | void,
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      const socket = NodeNet.createConnection(this.socketPath);
      const end = () => {
        signal?.removeEventListener("abort", stop);
        socket.destroy();
      };
      const fail = (error: unknown) => (end(), reject(error));
      const lost = (message: string) => () => fail(new PenError("unavailable", message));
      const stop = () => fail(new PenError("stopped", "stopped"));
      if (signal?.aborted) return stop();
      signal?.addEventListener("abort", stop, { once: true });
      socket.setEncoding("utf8");
      socket.setTimeout(silenceMs, lost("the pen went quiet"));
      socket.on("error", lost("the pen did not answer"));
      socket.on("close", lost("the pen went away"));
      socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
      let buffer = "";
      socket.on("data", (chunk: string) => {
        const lines = (buffer + chunk).split("\n");
        buffer = lines.pop() ?? "";
        try {
          if (buffer.length > MAX_LINE) throw new PenError("unavailable", "bad answer");
          for (const line of lines) {
            const settled = read(JSON.parse(line) as Answer);
            if (settled) return (end(), resolve(settled.value));
          }
        } catch (error) {
          fail(error);
        }
      });
    });
  }
}
