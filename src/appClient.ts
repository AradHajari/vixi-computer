// The client of "Vixi Computer Use.app" (native/app), which knows what the user is doing, and sends the input that the driver
// cannot. One connection per request: closing it is what stops the pen.
import * as NodeNet from "node:net";

import type { GuardedApp, Hold, Holds } from "./frontGuard.ts";
import type { Front } from "./leases.ts";
import type { WindowPoint } from "./overlay.ts";
import { PenError, type Click, type Pen, type PenJob, type Presses } from "./pen.ts";

const MAX_LINE = 64 * 1024;
/** Longer than any stroke, or the wait for another agent's: a pen this quiet is not going to answer. */
const SILENCE_MS = 30_000;
/** More than one key takes. */
const KEY_MS = 50;
/** The app asks another one, which may be busy. */
const ANSWER_MS = 1500;

/** What has the keyboard in a window, as far as its app says. */
export interface Focus {
  readonly password?: boolean;
  /** Whether it is in that window, and not in another one of the app. */
  readonly here?: boolean;
  /** Where typed text goes, in the window's own points: its centre, or the insertion point in a text area. */
  readonly at?: WindowPoint;
}

type Answer = {
  readonly at?: readonly [number, number];
  readonly ok?: boolean;
  readonly password?: boolean;
  readonly here?: boolean;
  readonly frame?: readonly [x: number, y: number, width: number, height: number];
  readonly idleMs?: number;
  readonly pid?: number;
  readonly windowId?: number;
  readonly code?: string;
  readonly error?: string;
};

function isDone(answer: Answer): { value: undefined } {
  if (answer.ok) return { value: undefined };
  throw new PenError(answer.code ?? "failed", answer.error ?? "the app could not do it");
}

export class AppClient implements Pen, Holds {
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

  press(windowId: number, { keys, mouse }: Presses, signal: AbortSignal): Promise<void> {
    const silenceMs = SILENCE_MS + keys.length * KEY_MS;
    const request = { windowId, keys, ...(mouse ? { mouse: [mouse.x, mouse.y] } : {}) };
    return this.ask(request, { signal, silenceMs }, isDone);
  }

  focus(window: { pid: number; windowId: number }): Promise<Focus> {
    return this.ask({ focus: window }, { silenceMs: ANSWER_MS }, ({ password, here, frame }) => {
      const [x, y, width, height] = frame ?? [];
      const at = frame && { x: x! + width! / 2, y: y! + height! / 2 };
      return {
        value: {
          ...(password === undefined ? {} : { password }),
          ...(here ? { here } : {}),
          ...(at ? { at } : {}),
        },
      };
    }).catch(() => ({}));
  }

  /** The window the user is in, and how long ago they last did something. */
  async user(): Promise<{ idleMs: number; front?: Front }> {
    const read = ({ idleMs = 0, pid, windowId }: Answer) => ({
      value: { idleMs, ...(pid === undefined ? {} : { front: { pid, windowId } }) },
    });
    // Unknown counts as now, so that nothing barges in.
    return this.ask({ user: true }, { silenceMs: ANSWER_MS }, read).catch(() => ({ idleMs: 0 }));
  }

  /** Puts a window in front, as a click of the user's would. */
  bringForward(window: Front): Promise<void> {
    return this.ask({ bringForward: window }, { silenceMs: ANSWER_MS }, isDone);
  }

  /** Moves the keyboard of an app to one of its windows, behind the one the user is in. `again` also if it is there already. */
  makeKey(window: { pid: number; windowId: number; again?: boolean }): Promise<void> {
    return this.ask({ makeKey: window }, { silenceMs: SILENCE_MS }, isDone).catch(() => undefined);
  }

  keepBack({ appId, pid }: GuardedApp): Promise<Hold> {
    return this.hold({ keepBack: { id: appId, pid } });
  }

  letForward(): Promise<Hold> {
    return this.hold({ letForward: true });
  }

  /** Lasts as long as its connection. Without an answer the native app does not do it, and nothing else is different. */
  private hold(request: unknown): Promise<Hold> {
    const socket = NodeNet.createConnection(this.socketPath);
    socket.unref();
    const hold = { isOver: false, end: () => (socket.end(), closed) };
    const closed = new Promise<void>((resolve) => {
      socket.on("error", () => undefined);
      socket.on("close", () => {
        hold.isOver = true;
        resolve();
      });
    });
    socket.write(`${JSON.stringify(request)}\n`);
    return new Promise((resolve) => {
      const done = () => resolve(hold);
      socket.once("data", done);
      setTimeout(done, ANSWER_MS).unref();
      void closed.then(done);
    });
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
      socket.setTimeout(silenceMs, lost("the app went quiet"));
      socket.on("error", lost("the app did not answer"));
      socket.on("close", lost("the app went away"));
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
