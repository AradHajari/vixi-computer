// computer_draw's pen: the path of a stroke, and the client of the pen in "Vixi Computer Use.app" (native/app), which draws
// a whole stroke as one press, a move for every point and one release, in the target window only.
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

export interface PenJob {
  readonly windowId: number;
  /** In the window's own points. */
  readonly strokes: ReadonlyArray<ReadonlyArray<WindowPoint>>;
  /** From press to release of each stroke. */
  readonly ms: number;
}

export interface Pen {
  /** Rejects with a PenError; an abort lifts the pen where it is. */
  draw(job: PenJob, signal: AbortSignal, moved: (at: WindowPoint) => void): Promise<void>;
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

/** One connection per job: closing it is what stops the pen. */
export class AppPen implements Pen {
  private readonly socketPath: string;

  constructor(socketPath: string) {
    this.socketPath = socketPath;
  }

  draw(job: PenJob, signal: AbortSignal, moved: (at: WindowPoint) => void): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = NodeNet.createConnection(this.socketPath);
      const settle = (error?: PenError) => {
        signal.removeEventListener("abort", stop);
        socket.destroy();
        if (error) reject(error);
        else resolve();
      };
      const stop = () => settle(new PenError("stopped", "stopped"));
      if (signal.aborted) return stop();
      signal.addEventListener("abort", stop, { once: true });
      socket.setEncoding("utf8");
      socket.setTimeout(SILENCE_MS, () =>
        settle(new PenError("unavailable", "the pen went quiet")),
      );
      socket.on("error", () => settle(new PenError("unavailable", "the pen did not answer")));
      socket.on("close", () => settle(new PenError("unavailable", "the pen went away")));
      socket.on("connect", () => {
        const strokes = job.strokes.map((stroke) => stroke.flatMap((p) => [p.x, p.y]));
        socket.write(`${JSON.stringify({ windowId: job.windowId, strokes, ms: job.ms })}\n`);
      });
      let buffer = "";
      socket.on("data", (chunk: string) => {
        const lines = (buffer + chunk).split("\n");
        buffer = lines.pop() ?? "";
        if (buffer.length > MAX_LINE) return settle(new PenError("unavailable", "bad answer"));
        for (const line of lines) {
          const answer = JSON.parse(line) as {
            at?: [number, number];
            ok?: boolean;
            code?: string;
            error?: string;
          };
          if (answer.at) moved({ x: answer.at[0], y: answer.at[1] });
          else if (answer.ok) settle();
          else settle(new PenError(answer.code ?? "failed", answer.error ?? "the stroke failed"));
        }
      });
    });
  }
}
