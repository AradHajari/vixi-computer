// The client of "Vixi Computer Use.app" (native/app), which knows what the user is doing, and sends the input that the driver
// cannot. One connection per request: closing it is what stops the pen.
import * as NodeNet from "node:net";

import type { GuardedApp, Hold, Holds, KeepBackEvents } from "./frontGuard.ts";
import { UserActiveError, type Front } from "./leases.ts";
import type { WindowPoint } from "./overlay.ts";
import type { RawElement } from "./passwords.ts";
import type { AppIdentity } from "./policy.ts";
import type { CameraRequest, Shot } from "./views.ts";
import { PenError, type Click, type Pen, type PenJob, type Presses } from "./pen.ts";

const MAX_LINE = 64 * 1024;
/** One with a picture in it. */
const MAX_PICTURE = 8 * 1024 * 1024;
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
  /** Whether nothing in the app has it, as in a new LibreOffice document. */
  readonly nowhere?: boolean;
  /** Whether it is in a cell of a spreadsheet, and not in the text of one. */
  readonly cell?: boolean;
  /** Whether it is in an Open or Save dialog of macOS. */
  readonly fileDialog?: boolean;
  /** Where typed text goes, in the window's own points: its centre, or the insertion point in a text area. */
  readonly at?: WindowPoint;
}

/** Live native check of a macOS window's title, document, blankness and optional privacy-relevant controls. */
export interface WindowProbe {
  readonly blank: boolean;
  readonly complete?: boolean;
  readonly documentKnown?: boolean;
  readonly cgTitle?: string;
  readonly axTitle?: string;
  readonly document?: string;
  readonly parentDocument?: string;
  readonly elements?: ReadonlyArray<RawElement>;
}

/** What the Dock does for an app that has no window to act on. */
export interface Dock {
  /** As a click on its icon, but behind the user's window: an app without a window opens one or brings one back. */
  reopen(pid: number): Promise<void>;
  /** Asks an app to quit. */
  quit(pid: number): Promise<void>;
}

type Answer = {
  readonly at?: readonly [number, number];
  readonly ok?: boolean;
  readonly password?: boolean;
  readonly here?: boolean;
  readonly nowhere?: boolean;
  /** Whether the keyboard is in one, or the address of the one that was asked for. */
  readonly cell?: boolean | string;
  readonly fileDialog?: boolean;
  readonly frame?: readonly [x: number, y: number, width: number, height: number];
  readonly idleMs?: number;
  readonly locked?: boolean;
  readonly apps?: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  readonly pid?: number;
  readonly windowId?: number;
  readonly blank?: boolean;
  readonly complete?: boolean;
  readonly documentKnown?: boolean;
  readonly clear?: boolean;
  readonly cgTitle?: string;
  readonly axTitle?: string;
  readonly document?: string;
  readonly parentDocument?: string;
  readonly elements?: ReadonlyArray<RawElement>;
  readonly chosen?: { readonly pid?: number; readonly windowId?: number };
  readonly left?: { readonly pid?: number };
  readonly code?: string;
  readonly error?: string;
};

function isDone(answer: Answer): { value: undefined } {
  if (answer.ok) return { value: undefined };
  throw new PenError(answer.code ?? "failed", answer.error ?? "the app could not do it");
}

export class AppClient implements Pen, Holds, Dock {
  private readonly socketPath: string;

  constructor(socketPath: string) {
    this.socketPath = socketPath;
  }

  draw(job: PenJob, signal: AbortSignal, moved: (at: WindowPoint) => void): Promise<void> {
    const strokes = job.strokes.map((stroke) => stroke.flatMap((p) => [p.x, p.y]));
    const request = {
      ...(job.pid === undefined ? {} : { pid: job.pid }),
      windowId: job.windowId,
      strokes,
      ms: job.ms,
    };
    return this.ask(request, { signal, silenceMs: SILENCE_MS }, (answer) => {
      if (answer.at) return void moved({ x: answer.at[0], y: answer.at[1] });
      return isDone(answer);
    });
  }

  click(
    windowId: number,
    { at, ...click }: Click,
    signal: AbortSignal,
    expectedPid?: number,
  ): Promise<void> {
    const request = {
      ...(expectedPid === undefined ? {} : { pid: expectedPid }),
      windowId,
      click: { ...click, at: [at.x, at.y] },
    };
    return this.ask(request, { signal, silenceMs: SILENCE_MS }, isDone);
  }

  press(
    windowId: number,
    { keys, mouse }: Presses,
    signal: AbortSignal,
    expectedPid?: number,
  ): Promise<void> {
    const silenceMs = SILENCE_MS + keys.length * KEY_MS;
    const request = {
      ...(expectedPid === undefined ? {} : { pid: expectedPid }),
      windowId,
      keys,
      ...(mouse ? { mouse: [mouse.x, mouse.y] } : {}),
    };
    return this.ask(request, { signal, silenceMs }, isDone);
  }

  focus(window: { pid: number; windowId: number }): Promise<Focus> {
    return this.ask({ focus: window }, { silenceMs: ANSWER_MS }, (answer) => {
      const { password, here, nowhere, cell, fileDialog, frame } = answer;
      const [x, y, width, height] = frame ?? [];
      return {
        value: {
          ...(password === undefined ? {} : { password }),
          ...(here ? { here } : {}),
          ...(nowhere ? { nowhere } : {}),
          ...(cell === true ? { cell } : {}),
          ...(fileDialog ? { fileDialog } : {}),
          ...(frame ? { at: { x: x! + width! / 2, y: y! + height! / 2 } } : {}),
        },
      };
    }).catch(() => ({}));
  }

  /** Live check of a window's title, document, blankness and optional bounded privacy controls. */
  windowState(
    window: { pid: number; windowId: number; inspect?: boolean; skipTableCells?: boolean },
    signal?: AbortSignal,
  ): Promise<WindowProbe | undefined> {
    return this.ask(
      { windowState: window },
      { ...(signal ? { signal } : {}), silenceMs: ANSWER_MS },
      (answer) => {
        if (typeof answer.blank !== "boolean") return { value: undefined };
        return {
          value: {
            blank: answer.blank,
            ...(typeof answer.complete === "boolean" ? { complete: answer.complete } : {}),
            documentKnown: answer.documentKnown === true,
            ...(typeof answer.cgTitle === "string" ? { cgTitle: answer.cgTitle } : {}),
            ...(typeof answer.axTitle === "string" ? { axTitle: answer.axTitle } : {}),
            ...(typeof answer.document === "string" ? { document: answer.document } : {}),
            ...(typeof answer.parentDocument === "string"
              ? { parentDocument: answer.parentDocument }
              : {}),
            ...(Array.isArray(answer.elements) ? { elements: answer.elements } : {}),
          },
        };
      },
    ).catch((error: unknown) => {
      if (signal?.aborted) throw error;
      return undefined;
    });
  }

  /** Whether a window-local point is free of covering windows (ignoring only Vixi's overlay). */
  coverAt(
    window: {
      pid: number;
      windowId: number;
      at: WindowPoint;
      ignorePid?: number;
      anyAbove?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<boolean> {
    const { pid, windowId, at, ignorePid, anyAbove } = window;
    const request = {
      coverAt: {
        pid,
        windowId,
        at: [at.x, at.y],
        ...(ignorePid === undefined ? {} : { ignorePid }),
        ...(anyAbove ? { anyAbove: true } : {}),
      },
    };
    return this.ask(request, { ...(signal ? { signal } : {}), silenceMs: ANSWER_MS }, (answer) => ({
      value: answer.clear === true,
    })).catch((error: unknown) => {
      if (signal?.aborted) throw error;
      return false;
    });
  }

  /** Lightweight lock-screen check. Retries once on transient error, then fails closed (`true`). */
  async isLocked(): Promise<boolean> {
    const query = () =>
      this.ask({ lock: true }, { silenceMs: ANSWER_MS }, ({ locked }) => ({
        value: typeof locked === "boolean" ? locked : undefined,
      })).catch(() => undefined);
    const first = await query();
    if (first !== undefined) return first;
    const second = await query();
    return second ?? true;
  }

  /** The address of the spreadsheet cell at a point of a window, if its app says so. */
  cellAt(
    window: { pid: number; windowId: number },
    { x, y }: WindowPoint,
  ): Promise<string | undefined> {
    const { pid, windowId } = window;
    const request = { cell: { pid, windowId, at: [x, y] } };
    const read = ({ cell }: Answer) => ({ value: typeof cell === "string" ? cell : undefined });
    return this.ask(request, { silenceMs: ANSWER_MS }, read).catch(() => undefined);
  }

  /** The window the user is in, and how long ago they last did something. */
  async user(): Promise<{ idleMs: number; isLocked?: boolean; front?: Front }> {
    const read = ({ idleMs = 0, locked, pid, windowId }: Answer) => ({
      value: {
        idleMs,
        ...(locked ? { isLocked: true } : {}),
        ...(pid === undefined ? {} : { front: { pid, windowId } }),
      },
    });
    // Unknown counts as now, so that nothing barges in.
    return this.ask({ user: true }, { silenceMs: ANSWER_MS }, read).catch(() => ({ idleMs: 0 }));
  }

  /** The apps with something on the screen, on every layer: also a password prompt, which the driver does not list. */
  screen(): Promise<AppIdentity[]> {
    return this.ask({ screen: true }, { silenceMs: ANSWER_MS }, ({ apps }) => {
      if (!apps) throw new PenError("unavailable", "macOS does not say what is on the screen");
      return { value: apps.map(({ id, name }) => ({ appId: id, name })) };
    });
  }

  /** Puts a window in front, as a click of the user's would. */
  bringForward(window: Front): Promise<void> {
    return this.ask({ bringForward: window }, { silenceMs: ANSWER_MS }, isDone);
  }

  /** Moves the keyboard of an app to one of its windows, behind the one the user is in. `again` also if it is there already. */
  makeKey(window: { pid: number; windowId: number; again?: boolean }): Promise<void> {
    return this.ask({ makeKey: window }, { silenceMs: SILENCE_MS }, isDone).catch(
      (error: unknown) => {
        if (error instanceof PenError && error.code === "user_active") {
          throw new UserActiveError(error.message);
        }
        return undefined;
      },
    );
  }

  look(look: CameraRequest, signal?: AbortSignal): Promise<Shot> {
    const options = {
      silenceMs: look.ms + ANSWER_MS,
      maxLine: MAX_PICTURE,
      ...(signal ? { signal } : {}),
    };
    return this.ask({ look }, options, (answer) => ({ value: answer as Shot }));
  }

  reopen(pid: number): Promise<void> {
    return this.ask({ reopen: pid }, { silenceMs: ANSWER_MS }, isDone);
  }

  quit(pid: number): Promise<void> {
    return this.ask({ quit: pid }, { silenceMs: ANSWER_MS }, isDone);
  }

  keepBack({ appId, pid }: GuardedApp, events?: KeepBackEvents): Promise<Hold> {
    return this.hold({ keepBack: { id: appId, pid } }, events, false);
  }

  letForward(holdsKeys: boolean): Promise<Hold> {
    return this.hold({ letForward: { holdsKeys } }, undefined, holdsKeys);
  }

  /**
   * Lasts as long as its connection. When `strict` is true (keyboard hold for foreground work), requires a verified
   * `{ ok: true }` acknowledgement before resolving and rejects with `UserActiveError` on failure, timeout or close.
   */
  private hold(request: unknown, events?: KeepBackEvents, strict = false): Promise<Hold> {
    const socket = NodeNet.createConnection(this.socketPath);
    socket.unref();
    socket.setEncoding("utf8");
    const closed = new Promise<void>((resolve) => {
      socket.on("error", () => undefined);
      socket.on("close", () => {
        hold.isOver = true;
        resolve();
      });
    });
    const hold = {
      isOver: false,
      end: () => {
        socket.end();
        return Promise.race([
          closed,
          new Promise<void>((resolve) => {
            setTimeout(() => {
              socket.destroy();
              resolve();
            }, ANSWER_MS).unref();
          }),
        ]);
      },
    };
    socket.write(`${JSON.stringify(request)}\n`);
    return new Promise((resolve, reject) => {
      let settled = false;
      let buffer = "";
      const succeed = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(hold);
      };
      const failHold = (message: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (strict) {
          socket.destroy();
          reject(new UserActiveError(message));
        } else {
          // Leave non-strict keepBack sockets open on slow acks so FrontGuard stays active.
          resolve(hold);
        }
      };
      // Keep the socket flowing so unread response chunks can never stall socket "close".
      socket.on("data", (chunk: string) => {
        const lines = (buffer + chunk).split("\n");
        buffer = lines.pop() ?? "";
        if (buffer.length > MAX_LINE) buffer = "";
        for (const line of lines) {
          if (!line || line.length > MAX_LINE) continue;
          try {
            const answer = JSON.parse(line) as Answer;
            if (!settled) {
              if (answer.ok === true) succeed();
              else if (answer.ok === false || answer.error !== undefined) {
                failHold(answer.error ?? "could not hold user keyboard");
                return;
              }
            }
            if (!events?.onChosen && !events?.onLeft) continue;
            if (typeof answer.chosen?.pid === "number") {
              events.onChosen?.({
                pid: answer.chosen.pid,
                ...(typeof answer.chosen.windowId === "number"
                  ? { windowId: answer.chosen.windowId }
                  : {}),
              });
            }
            if (typeof answer.left?.pid === "number") {
              events.onLeft?.(answer.left.pid);
            }
          } catch {
            // Ignore malformed notification lines on a hold socket.
          }
        }
      });
      const timer = setTimeout(() => failHold("timed out waiting for keyboard hold"), ANSWER_MS);
      timer.unref();
      void closed.then(() => failHold("native helper closed before confirming keyboard hold"));
    });
  }

  /** Sends one request and hands on each line of the answer until one of them settles it. */
  private ask<T>(
    request: unknown,
    {
      signal,
      silenceMs,
      maxLine = MAX_LINE,
    }: { signal?: AbortSignal; silenceMs: number; maxLine?: number },
    read: (answer: Answer) => { value: T } | void,
  ): Promise<T> {
    if (signal?.aborted) return Promise.reject(new PenError("stopped", "stopped"));
    return new Promise((resolve, reject) => {
      const socket = NodeNet.createConnection(this.socketPath);
      const end = () => {
        signal?.removeEventListener("abort", stop);
        socket.destroy();
      };
      const fail = (error: unknown) => (end(), reject(error));
      const lost = (message: string) => () => fail(new PenError("unavailable", message));
      const stop = () => fail(new PenError("stopped", "stopped"));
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
          if (buffer.length > maxLine || lines.some((l) => l.length > maxLine)) {
            throw new PenError("unavailable", "bad answer");
          }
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
