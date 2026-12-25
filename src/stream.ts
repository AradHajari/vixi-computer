// On-demand live view of ONE window. Captures only while someone watches, with per-subscriber pacing.
import * as NodeCrypto from "node:crypto";

import type { StreamFrame } from "./protocol.ts";

export interface CapturedFrame {
  readonly pid?: number;
  readonly mime: StreamFrame["mime"];
  /** base64 */
  readonly data: string;
  readonly width: number;
  readonly height: number;
}

export interface Scheduler {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface StreamSink {
  frame(frame: StreamFrame): void;
  ended(): void;
}

interface Subscriber {
  readonly streamId: string;
  readonly sink: StreamSink;
  readonly minIntervalMs: number;
  seq: number;
  acked: number;
  lastHash: string | undefined;
  lastCursorKey: string | undefined;
  nextDueAt: number;
}

interface WindowLoop {
  readonly windowId: number;
  pid?: number;
  readonly subscribers: Map<string, Subscriber>;
  intervalMs: number;
  timer: unknown;
  running: boolean;
  stopped: boolean;
}

const MAX_IDLE_INTERVAL_MS = 2000;
const MAX_IN_FLIGHT = 2;

export function frameHash(data: string): string {
  return NodeCrypto.createHash("sha256").update(data).digest("hex");
}

export class StreamHub {
  private readonly loops = new Map<number, WindowLoop>();
  private readonly byStream = new Map<string, WindowLoop>();
  private readonly capture: (windowId: number) => Promise<CapturedFrame | undefined>;
  private readonly cursorFor: (windowId: number) => StreamFrame["cursor"] | undefined;
  private readonly scheduler: Scheduler;
  private readonly now: () => number;

  constructor(options: {
    readonly capture: (windowId: number) => Promise<CapturedFrame | undefined>;
    readonly cursorFor?: (windowId: number) => StreamFrame["cursor"] | undefined;
    readonly scheduler?: Scheduler;
    readonly now?: () => number;
  }) {
    this.capture = options.capture;
    this.cursorFor = options.cursorFor ?? (() => undefined);
    this.scheduler = options.scheduler ?? {
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    };
    this.now = options.now ?? Date.now;
  }

  get activeWindows(): ReadonlyArray<number> {
    return [...this.loops.keys()];
  }

  isWatching(windowId: number): boolean {
    const loop = this.loops.get(windowId);
    return loop !== undefined && loop.subscribers.size > 0;
  }

  subscribe(windowId: number, sink: StreamSink, maxFps = 8): string {
    const streamId = NodeCrypto.randomUUID();
    let loop = this.loops.get(windowId);
    if (!loop) {
      loop = {
        windowId,
        subscribers: new Map(),
        intervalMs: 0,
        timer: undefined,
        running: false,
        stopped: false,
      };
      this.loops.set(windowId, loop);
    }
    const clampedFps = Number.isFinite(maxFps) ? Math.max(0.5, Math.min(maxFps, 30)) : 8;
    const minIntervalMs = 1000 / clampedFps;
    loop.subscribers.set(streamId, {
      streamId,
      sink,
      minIntervalMs,
      seq: 0,
      acked: 0,
      lastHash: undefined,
      lastCursorKey: undefined,
      nextDueAt: 0,
    });
    this.byStream.set(streamId, loop);
    this.schedule(loop, 0);
    return streamId;
  }

  unsubscribe(streamId: string): void {
    const loop = this.byStream.get(streamId);
    if (!loop) return;
    this.byStream.delete(streamId);
    loop.subscribers.delete(streamId);
    if (loop.subscribers.size === 0) this.stopLoop(loop);
  }

  ack(streamId: string, seq: number): void {
    const loop = this.byStream.get(streamId);
    const sub = loop?.subscribers.get(streamId);
    if (!loop || !sub || !Number.isInteger(seq)) return;
    // Cap ack at the last sent sequence so future acks cannot bypass MAX_IN_FLIGHT.
    const clamped = Math.min(seq, sub.seq);
    if (clamped > sub.acked) {
      const wasFull = sub.seq - sub.acked >= MAX_IN_FLIGHT;
      sub.acked = clamped;
      if (wasFull && sub.seq - sub.acked < MAX_IN_FLIGHT) {
        loop.intervalMs = sub.minIntervalMs;
        this.schedule(loop, 0);
      }
    }
  }

  /** After an action: capture soon, at full speed. */
  bump(windowId: number): void {
    const loop = this.loops.get(windowId);
    if (!loop) return;
    loop.intervalMs = 0;
    this.schedule(loop, 0);
  }

  stopAll(): void {
    for (const loop of [...this.loops.values()]) {
      const subs = [...loop.subscribers.values()];
      this.endLoop(loop);
      for (const sub of subs) {
        try {
          sub.sink.ended();
        } catch {
          // Isolate sink callback errors.
        }
      }
    }
  }

  private stopLoop(loop: WindowLoop): void {
    loop.stopped = true;
    this.scheduler.clearTimeout(loop.timer);
    loop.timer = undefined;
    this.loops.delete(loop.windowId);
  }

  private endLoop(loop: WindowLoop): void {
    for (const id of loop.subscribers.keys()) this.byStream.delete(id);
    loop.subscribers.clear();
    this.stopLoop(loop);
  }

  private schedule(loop: WindowLoop, ms: number): void {
    if (loop.stopped || loop.running) return;
    this.scheduler.clearTimeout(loop.timer);
    loop.timer = this.scheduler.setTimeout(() => void this.tick(loop), ms);
  }

  private async tick(loop: WindowLoop): Promise<void> {
    loop.timer = undefined;
    if (loop.stopped) return;
    loop.running = true;
    let frame: CapturedFrame | undefined;
    try {
      frame = await this.capture(loop.windowId);
    } catch {
      frame = undefined;
    }
    loop.running = false;
    if (loop.stopped) return;
    // A reused window number must never move a viewer into another process.
    if (!frame || (loop.pid !== undefined && loop.pid !== frame.pid)) {
      const subs = [...loop.subscribers.values()];
      this.endLoop(loop);
      for (const sub of subs) {
        try {
          sub.sink.ended();
        } catch {
          // Isolate sink callback errors.
        }
      }
      return;
    }
    if (frame.pid !== undefined) loop.pid = frame.pid;
    const now = this.now();
    const hash = frameHash(frame.data);
    const cursor = this.cursorFor(loop.windowId);
    const cursorKey = cursor
      ? `${cursor.seq ?? ""}|${cursor.x ?? ""}|${cursor.y ?? ""}|${cursor.action ?? ""}|${cursor.label}`
      : "";
    let changed = false;
    for (const sub of loop.subscribers.values()) {
      if (now < sub.nextDueAt) continue;
      if (
        (sub.lastHash === hash && sub.lastCursorKey === cursorKey) ||
        sub.seq - sub.acked >= MAX_IN_FLIGHT
      )
        continue;
      changed ||= sub.lastHash !== undefined || sub.seq === 0;
      sub.lastHash = hash;
      sub.lastCursorKey = cursorKey;
      sub.seq++;
      sub.nextDueAt = now + sub.minIntervalMs;
      sub.sink.frame({
        streamId: sub.streamId,
        seq: sub.seq,
        windowId: loop.windowId,
        width: frame.width,
        height: frame.height,
        mime: frame.mime,
        data: frame.data,
        ...(cursor ? { cursor } : {}),
        at: now,
      });
    }
    if (loop.subscribers.size === 0 || loop.stopped) return;
    const fastest = Math.min(...[...loop.subscribers.values()].map((s) => s.minIntervalMs));
    loop.intervalMs = changed
      ? fastest
      : Math.min(MAX_IDLE_INTERVAL_MS, Math.max(fastest, loop.intervalMs * 1.5));
    this.schedule(loop, loop.intervalMs);
  }
}
