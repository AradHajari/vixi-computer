// Input that Vixi sends itself, and not through the driver. A pen draws a whole stroke as one press, a move for every point and
// one release. Clicks and keys are for windows whose app does not say what is in them.
import type { WindowPoint } from "./overlay.ts";

const MAX_POINTS = 2000;
/** One point per this many pixels of path: closer than an app can tell apart. The pen leaves out what makes no difference. */
const SPACING = 4;

export interface PenJob {
  readonly windowId: number;
  readonly pid?: number | undefined;
  /** In the window's own points. */
  readonly strokes: ReadonlyArray<ReadonlyArray<WindowPoint>>;
  /** From press to release of each stroke, by default as long as its length asks for. An app that is slow to follow takes longer. */
  readonly ms?: number | undefined;
}

/** A click, or without a count only a move of the mouse. */
export interface Click {
  readonly at: WindowPoint;
  readonly count: 0 | 1 | 2 | 3;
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

export interface PenCapabilities {
  readonly draw?: boolean;
  readonly click?: boolean;
  readonly press?: boolean;
}

/** Each of them rejects with a PenError. */
export interface Pen {
  /** Which operations this pen supports (omitted means all). */
  readonly capabilities?: PenCapabilities;
  /** An abort lifts the pen where it is. */
  draw(job: PenJob, signal: AbortSignal, moved: (at: WindowPoint) => void): Promise<void>;
  click(windowId: number, click: Click, signal: AbortSignal, expectedPid?: number): Promise<void>;
  press(
    windowId: number,
    presses: Presses,
    signal: AbortSignal,
    expectedPid?: number,
  ): Promise<void>;
}

export class PenError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** The points a stroke passes through, those given included. Smooth: on a Catmull-Rom spline through every one of them. */
export function drawPath(points: ReadonlyArray<WindowPoint>, smooth = false): WindowPoint[] {
  const lengths = points.slice(1).map((p, i) => Math.hypot(p.x - points[i]!.x, p.y - points[i]!.y));
  const total = lengths.reduce((a, b) => a + b, 0);
  const count = Math.max(lengths.length, Math.min(MAX_POINTS, total / SPACING));
  const last = points.length - 1;
  // A stroke that ends where it began has no corner there: a circle goes round.
  const isClosed =
    last > 2 && Math.hypot(points[last]!.x - points[0]!.x, points[last]!.y - points[0]!.y) < 1;
  const out: WindowPoint[] = [points[0]!];
  for (const [i, length] of lengths.entries()) {
    const p1 = points[i]!;
    const p2 = points[i + 1]!;
    const p0 = points[i - 1] ?? (isClosed ? points[last - 1]! : p1);
    const p3 = points[i + 2] ?? (isClosed ? points[1]! : p2);
    const n = Math.max(1, Math.round(total > 0 ? (count * length) / total : 1));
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
