// Input that Vixi sends itself, and not through the driver. A pen draws a whole stroke as one press, a move for every point and
// one release. Clicks and keys are for windows whose app does not say what is in them.
import type { WindowPoint } from "./overlay.ts";

const MAX_MOVES = 2000;
/** One point per this many pixels of path: closer than an app can tell apart, and still smooth. */
const SPACING = 4;
/** On a curve no two are further apart, however little time it has: a fast circle would become a polygon. */
const CURVE_SPACING = 8;
/** How often the pen moves: as often as a good mouse. */
const MOVE_MS = 1000 / 120;

export interface PenJob {
  readonly windowId: number;
  /** In the window's own points. */
  readonly strokes: ReadonlyArray<ReadonlyArray<WindowPoint>>;
  /** From press to release of each stroke. One of more moves than fit in takes longer. */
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

export interface Presses {
  readonly keys: ReadonlyArray<KeyPress>;
  /** Where the agent's mouse was last: the apps this is for send keys to what is there. */
  readonly mouse?: WindowPoint | undefined;
}

/** Each of them rejects with a PenError. */
export interface Pen {
  /** An abort lifts the pen where it is. */
  draw(job: PenJob, signal: AbortSignal, moved: (at: WindowPoint) => void): Promise<void>;
  click(windowId: number, click: Click, signal: AbortSignal): Promise<void>;
  press(windowId: number, presses: Presses, signal: AbortSignal): Promise<void>;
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
  const inTime = Math.max(ms / MOVE_MS, smooth && lengths.length > 1 ? total / CURVE_SPACING : 0);
  const moves = Math.max(lengths.length, Math.min(MAX_MOVES, total / SPACING, inTime));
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
