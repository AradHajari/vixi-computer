// computer_draw: one continuous pen stroke per call, as ONE run_steps batch (no lifted-pen gaps).
import type { DriverResult } from "./driver/mcpStdio.ts";
import type { ToolOutcome } from "./protocol.ts";

export interface Point {
  readonly x: number;
  readonly y: number;
}

const MAX_RESAMPLED_POINTS = 2000;
const MAX_DRAG_STEPS = 16;

const dist = (a: Point, b: Point) => Math.hypot(b.x - a.x, b.y - a.y);

/** Points along the polyline every `step` px of arc length (bounded to MAX_RESAMPLED_POINTS). */
export function resample(points: ReadonlyArray<Point>, step = 2): Point[] {
  const first = points[0];
  if (!first) return [];
  let total = 0;
  for (let i = 1; i < points.length; i++) total += dist(points[i - 1]!, points[i]!);
  const effectiveStep = Math.max(step, total / Math.max(1, MAX_RESAMPLED_POINTS - 2));
  const out: Point[] = [first];
  let carry = 0;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!;
    const b = points[i]!;
    const length = dist(a, b);
    if (length === 0) continue;
    let t = effectiveStep - carry;
    while (t <= length && out.length < MAX_RESAMPLED_POINTS - 1) {
      out.push({ x: a.x + ((b.x - a.x) * t) / length, y: a.y + ((b.y - a.y) * t) / length });
      t += effectiveStep;
    }
    carry = length - (t - effectiveStep);
  }
  const last = points[points.length - 1]!;
  const tail = out[out.length - 1]!;
  if (dist(tail, last) > 1e-6) out.push(last);
  return out;
}

function bezierPoint(control: ReadonlyArray<Point>, t: number): Point {
  let pts = [...control];
  while (pts.length > 1) {
    const next: Point[] = [];
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i]!;
      const b = pts[i + 1]!;
      next.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
    }
    pts = next;
  }
  return pts[0]!;
}

/**
 * Control points as a chain of cubic segments (p0 c1 c2 p1 c3 c4 p2 ...: 3n+1 points), or, for
 * up to 16 points, one Bézier curve of that degree. Sampled densely, then resampled to `step` px.
 */
export function sampleBezier(control: ReadonlyArray<Point>, step = 2): Point[] {
  if (control.length < 2) return [...control];
  const segments: Point[][] = [];
  if (control.length >= 4 && (control.length - 1) % 3 === 0) {
    for (let i = 0; i + 3 < control.length; i += 3) segments.push(control.slice(i, i + 4));
  } else {
    segments.push([...control]);
  }
  const dense: Point[] = [];
  for (const segment of segments) {
    let hull = 0;
    for (let i = 1; i < segment.length; i++) hull += dist(segment[i - 1]!, segment[i]!);
    const samples = Math.min(512, Math.max(8, Math.ceil(hull / (step / 4))));
    for (let s = dense.length === 0 ? 0 : 1; s <= samples; s++)
      dense.push(bezierPoint(segment, s / samples));
  }
  return resample(dense, step);
}

export interface StrokeTarget {
  readonly pid?: number;
  readonly windowId?: number;
}

export function strokeBatch(
  path: ReadonlyArray<Point>,
  target: StrokeTarget,
  options: { readonly penTools: boolean; readonly foreground?: boolean },
): Record<string, unknown> {
  const base = {
    ...(target.pid !== undefined ? { pid: target.pid } : {}),
    ...(target.windowId !== undefined ? { window_id: target.windowId } : {}),
    ...(options.foreground ? { foreground_fallback: true } : {}),
  };
  const first = path[0];
  if (!first) return { ...base, steps: [] };
  if (options.penTools) {
    return {
      ...base,
      steps: [
        { tool: "mouse_button_down", args: { x: first.x, y: first.y } },
        ...path.slice(1).map((p) => ({ tool: "move_cursor", args: { x: p.x, y: p.y } })),
        { tool: "mouse_button_up", args: {} },
      ],
    };
  }
  const per = Math.max(1, Math.ceil((path.length - 1) / MAX_DRAG_STEPS));
  const steps: Array<{ tool: string; args: Record<string, unknown> }> = [];
  for (let i = 0; i < path.length - 1; i += per) {
    const a = path[i]!;
    const b = path[Math.min(i + per, path.length - 1)]!;
    const segLen = dist(a, b);
    steps.push({
      tool: "drag",
      args: {
        from_x: a.x,
        from_y: a.y,
        to_x: b.x,
        to_y: b.y,
        steps: Math.min(20, Math.max(3, Math.round(segLen / 4))),
        duration_ms: Math.min(60, Math.max(15, Math.round(segLen * 0.5))),
        post_action_wait: "none",
      },
    });
  }
  return { ...base, steps };
}

export interface DrawSegment {
  readonly from: Point;
  readonly to: Point;
  readonly durationMs: number;
  readonly index: number;
  readonly total: number;
}

export interface DrawContext {
  readonly penTools: boolean;
  runSteps(args: Record<string, unknown>): Promise<DriverResult>;
  fingerprint(): Promise<string | undefined>;
  foreground<T>(fn: () => Promise<T>): Promise<T>;
  /** Optional lockstep cursor hook fired immediately before each executed drag segment. */
  onSegment?(segment: DrawSegment): void;
}

/** Return the 0-based failed step index when a run_steps result reports a failure, or undefined. */
export function failedStepIndex(result: DriverResult): number | undefined {
  if (typeof result.data.failed_step === "number" && Number.isInteger(result.data.failed_step)) {
    return result.data.failed_step;
  }
  const steps = Array.isArray(result.data.steps)
    ? (result.data.steps as ReadonlyArray<{ ok?: boolean; index?: number }>)
    : [];
  const badIdx = steps.findIndex((s) => s.ok === false);
  return badIdx >= 0 ? (steps[badIdx]?.index ?? badIdx) : undefined;
}

/**
 * True ONLY when the driver returned a structured `background_unavailable` error/refusal —
 * never triggered by arbitrary screen text inside an observation.
 */
export function isBackgroundUnavailable(result: DriverResult): boolean {
  const failed = result.isError || failedStepIndex(result) !== undefined;
  if (!failed) return false;
  const code =
    (typeof result.data.code === "string" ? result.data.code : undefined) ??
    (result.data.refusal as { code?: string } | undefined)?.code;
  if (code === "background_unavailable") return true;
  const steps = Array.isArray(result.data.steps)
    ? (result.data.steps as ReadonlyArray<{ ok?: boolean; code?: string; error?: string }>)
    : [];
  if (
    steps.some(
      (s) =>
        s.ok === false &&
        (s.code === "background_unavailable" ||
          (typeof s.error === "string" && s.error.includes("background_unavailable"))),
    )
  ) {
    return true;
  }
  return result.isError && /\bbackground_unavailable\b/.test(result.text);
}

export async function drawStroke(
  ctx: DrawContext,
  path: ReadonlyArray<Point>,
  target: StrokeTarget,
): Promise<ToolOutcome<{ points: number; foreground: boolean }>> {
  if (path.length < 2)
    return { status: "error", code: "invalid", message: "a stroke needs at least two points" };
  const before = await ctx.fingerprint();
  let foreground = false;
  let result: DriverResult = { isError: false, data: {}, text: "" };

  const fullBatch = strokeBatch(path, target, { penTools: ctx.penTools });
  const batchSteps = Array.isArray(fullBatch.steps)
    ? (fullBatch.steps as Array<{ tool: string; args: Record<string, unknown> }>)
    : [];

  if (!ctx.penTools && ctx.onSegment && batchSteps.length > 0) {
    // Execute each drag segment in lockstep with the cursor hook so the visual cursor never outruns the ink.
    const base = {
      ...(target.pid !== undefined ? { pid: target.pid } : {}),
      ...(target.windowId !== undefined ? { window_id: target.windowId } : {}),
    };
    const emitSeg = (step: { args: Record<string, unknown> }, index: number) => {
      const fx = Number(step.args.from_x);
      const fy = Number(step.args.from_y);
      const tx = Number(step.args.to_x);
      const ty = Number(step.args.to_y);
      const dur = Number(step.args.duration_ms ?? 60);
      if (
        Number.isFinite(fx) &&
        Number.isFinite(fy) &&
        Number.isFinite(tx) &&
        Number.isFinite(ty)
      ) {
        ctx.onSegment?.({
          from: { x: fx, y: fy },
          to: { x: tx, y: ty },
          durationMs: dur,
          index,
          total: batchSteps.length,
        });
      }
    };

    for (let i = 0; i < batchSteps.length; i++) {
      const step = batchSteps[i]!;
      emitSeg(step, i);
      result = await ctx.runSteps({ ...base, steps: [step] });
      if (isBackgroundUnavailable(result)) {
        foreground = true;
        result = await ctx.foreground(async () => {
          let fgRes: DriverResult = { isError: false, data: {}, text: "" };
          for (let j = i; j < batchSteps.length; j++) {
            const rem = batchSteps[j]!;
            emitSeg(rem, j);
            fgRes = await ctx.runSteps({ ...base, steps: [rem], foreground_fallback: true });
            if (fgRes.isError || failedStepIndex(fgRes) !== undefined) return fgRes;
          }
          return fgRes;
        });
        break;
      }
      if (result.isError || failedStepIndex(result) !== undefined) break;
    }
  } else {
    result = await ctx.runSteps(fullBatch);
    if (isBackgroundUnavailable(result)) {
      foreground = true;
      result = await ctx.foreground(() =>
        ctx.runSteps(strokeBatch(path, target, { penTools: ctx.penTools, foreground: true })),
      );
    }
  }
  if (result.isError || failedStepIndex(result) !== undefined)
    return { status: "error", code: "driver_error", message: result.text || "the stroke failed" };
  const after = await ctx.fingerprint();
  if (before !== undefined && before === after) {
    return {
      status: "error",
      code: "no_visible_change",
      message:
        "the window looks the same after the stroke: check the tool, the canvas position, or try again",
    };
  }
  return { status: "ok", result: { points: path.length, foreground } };
}
