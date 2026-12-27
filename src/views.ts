// The live preview's windows: which ones each agent works in, and what they look like. A picture leaves the daemon only when
// Vixi, and not the user, has the window, and when the window has been checked for private files under the title it has in it.
import { randomUUID } from "node:crypto";

import type { Desk } from "./desk.ts";
import type { Handoffs } from "./handoff.ts";
import { isBlockedApp, isProtectedApp } from "./policy.ts";
import type { Look, Picture, Seen, View } from "./preview/session.ts";
import { privateInTitle } from "./private.ts";
import { Refused } from "./protocol.ts";
import type { Reader } from "./reader.ts";
import type { AppWindow } from "./windows.ts";

export interface CameraRequest extends Partial<Seen> {
  readonly pid: number;
  readonly windowId: number;
  /** The process of Vixi's own overlay: its panels belong in the picture. */
  readonly overlay?: number;
  readonly ms: number;
}

/** What the native helper sees. Without `hash` it could not look. */
export interface Shot extends Partial<Seen>, Partial<Picture> {
  readonly gone?: true;
  readonly title?: string;
}

/** Answers when the window no longer looks as in the request, at the latest after `ms`. */
export type Camera = (request: CameraRequest, signal?: AbortSignal) => Promise<Shot>;

/** A window that was checked is checked again while it is looked at: in the background after a while, and before more later. */
const FRESH_MS = 5000;
const VALID_MS = 15_000;

type Verdict = "live" | "private" | "busy";

/** A title that counts or spins is still the same one. */
const wordsOf = (title: string) => title.replace(/[^\p{L}]+/gu, " ").trim();

export class Views {
  private readonly desk: Desk;
  private readonly reader: Reader;
  private readonly handoffs: Handoffs;
  private readonly camera: Camera | undefined;
  /** Window numbers are used again, by this daemon and the next. */
  private readonly run = randomUUID();
  /** What each view was called while Vixi had it. */
  private readonly titles = new Map<string, string>();
  /** Under which title each view was last found to have nothing private in it, and when. */
  private readonly checked = new Map<string, { readonly words: string; readonly at: number }>();
  private readonly checking = new Map<string, Promise<Verdict>>();

  constructor(desk: Desk, reader: Reader, handoffs: Handoffs, camera: Camera | undefined) {
    this.desk = desk;
    this.reader = reader;
    this.handoffs = handoffs;
    this.camera = camera;
  }

  list(threadId: string): View[] {
    if (!this.camera) return [];
    const views = this.desk.control.usedBy(threadId).flatMap(({ windowId, at }): View[] => {
      const window = this.desk.windows.known(windowId);
      if (!window) return [];
      const id = this.idOf(window);
      const state = this.standing(window);
      // While the user has the window, what they open in it is theirs.
      if (state === "live") this.name(id, window, window.title);
      return [{ id, kind: "window", title: this.titles.get(id) ?? window.name, at, state }];
    });
    return views;
  }

  /** What a view looks like once that is no longer as in `seen`. */
  async look(threadId: string, id: string, seen: Seen | undefined, ms: number): Promise<Look> {
    const { overlay } = this.desk;
    const end = performance.now() + ms;
    for (;;) {
      const window = this.find(threadId, id);
      if (!window || !this.camera) return { state: "gone" };
      const state = this.standing(window);
      if (state !== "live") return { state };
      const { turns } = this;
      const { pid, windowId } = window;
      const shot = await this.camera({
        pid,
        windowId,
        ...(overlay.pid === undefined ? {} : { overlay: overlay.pid }),
        ...seen,
        ms: Math.max(0, end - performance.now()),
      });
      if (shot.gone) return { state: "gone" };
      const { hash, sharp = false, title = "", mime, data, corner } = shot;
      // The user may have had the window while the picture was made. Then it is of no use, whoever has it now.
      if (hash === undefined || turns !== this.turns || !this.find(threadId, id))
        return { state: "busy" };
      if (privateInTitle(window, title) !== undefined) return { state: "private" };
      const words = wordsOf(title);
      const check = this.checked.get(id);
      const age = check?.words === words ? performance.now() - check.at : Infinity;
      if (age > FRESH_MS) {
        const verdict = this.check(id, window, words);
        // What was in the window when it was checked is not what is in this picture: the next one is.
        if (age > VALID_MS) {
          const is = await verdict;
          if (is !== "live") return { state: is };
          continue;
        }
      }
      this.name(id, window, title);
      const picture =
        data !== undefined && mime ? { mime, data, ...(corner ? { corner } : {}) } : undefined;
      return { state: "live", hash, sharp, ...(picture ? { picture } : {}) };
    }
  }

  show(threadId: string, id: string): void {
    const window = this.find(threadId, id);
    if (window) this.desk.bringForward(window.windowId);
  }

  /** Counts up when the user takes any window. */
  private get turns(): number {
    return this.desk.control.turns + this.handoffs.turns;
  }

  private idOf({ pid, windowId }: AppWindow): string {
    return `${this.run}-${pid}-${windowId}`;
  }

  private find(threadId: string, id: string): AppWindow | undefined {
    return this.desk.control
      .usedBy(threadId)
      .flatMap(({ windowId }) => this.desk.windows.known(windowId) ?? [])
      .find((window) => this.idOf(window) === id);
  }

  private standing(window: AppWindow): View["state"] {
    const { windowId } = window;
    if (this.desk.control.refusal(windowId) || this.handoffs.waitingFor(windowId)) return "held";
    return isBlockedApp(window) || isProtectedApp(window) ? "private" : "live";
  }

  private name(id: string, window: AppWindow, title: string): void {
    const isPrivate = privateInTitle(window, title) !== undefined;
    this.titles.set(id, (!isPrivate && title.trim().slice(0, 200)) || window.name);
  }

  /** Whether there is a private file in the window, also where its title does not say so. */
  private check(id: string, window: AppWindow, words: string): Promise<Verdict> {
    const running = this.checking.get(id);
    if (running) return running;
    const check = this.reader
      .checkBeforeStep(window, { structured: true })
      .then(
        (): Verdict => {
          this.checked.set(id, { words, at: performance.now() });
          return "live";
        },
        (error: unknown): Verdict => {
          this.checked.delete(id);
          return error instanceof Refused && error.outcome.status === "blocked"
            ? "private"
            : "busy";
        },
      )
      .finally(() => this.checking.delete(id));
    this.checking.set(id, check);
    return check;
  }
}
