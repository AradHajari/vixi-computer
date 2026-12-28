// The live preview's windows: which ones each agent works in, and what they look like. A picture leaves the daemon only when
// Vixi, and not the user, has the window, and when the window has been checked for private files under the title it has in it.
import { randomUUID } from "node:crypto";

import type { Desk } from "./desk.ts";
import type { Handoffs } from "./handoff.ts";
import { isBlockedApp, isProtectedApp } from "./policy.ts";
import type { Listing, Look, Picture, Seen, View, Wish } from "./preview/session.ts";
import { privateIn } from "./private.ts";
import { Refused } from "./protocol.ts";
import type { Reader } from "./reader.ts";
import type { AppWindow } from "./windows.ts";

export interface CameraRequest extends Partial<Seen> {
  readonly pid: number;
  readonly windowId: number;
  /** The process of Vixi's own overlay: its panels belong in the picture. */
  readonly overlay?: number;
  readonly ms: number;
  /** The most pixels across that a picture has while things move. */
  readonly px: number;
  /** When it differs from the last request's, nothing seen before this one counts. */
  readonly era: string;
}

/** What the native helper sees. Without `hash` it could not look. */
export interface Shot extends Partial<Seen>, Partial<Picture> {
  readonly gone?: true;
  /** Behind the lock screen there is nothing to see, and nobody to say that it may be shown. */
  readonly locked?: true;
  readonly title?: string;
  /** What the window says is open in it, empty if nothing. Missing when it could not be asked. */
  readonly document?: string;
}

/** Answers when the window no longer looks as in the request, at the latest after `ms`. */
export type Camera = (request: CameraRequest, signal?: AbortSignal) => Promise<Shot>;

/**
 * A window that goes on changing is checked again this long after the last time. When that was over three times as long ago,
 * because nobody looked, the check comes before the picture.
 */
const FRESH_MS = 1000;
const VALID = 3;
/** Checking takes up to this part of the time: longer checks, as of an app made of web pages, are made less often. */
const SHARE = 1 / 4;
/** The longest a look takes while a check is under way, so that a private window is gone as soon as it is known. */
const SOON_MS = 150;
/** Somebody who has just looked is still there. */
const WATCHED_MS = 2000;
const MOST_CLOSED = 100;

type Verdict = "live" | "private" | "busy";

/** What a check was about: the window with one title and document, in one turn of Vixi's. */
interface About {
  readonly words: string;
  readonly turns: number;
}
const isSame = (a: About, b: About) => a.words === b.words && a.turns === b.turns;

interface Known {
  /** Another one after the window has been closed: its app may open it again with something else in it. */
  readonly id: string;
  /** What it was called while Vixi had it. */
  title?: string;
  /** It is one that says what is open in it. */
  tells?: boolean;
  /** What it looked like last, and since when. */
  hash?: string;
  since: number;
  watchedAt: number;
  check?:
    | (About & {
        readonly at: number;
        readonly took: number;
        readonly isPrivate: boolean;
        /** The window has said to it what is open in there. */
        readonly isSure: boolean;
      })
    | undefined;
  checking?: { readonly about: About; readonly verdict: Promise<Verdict> } | undefined;
  /** Something private has been found in it, and it has not been seen without that since. */
  isPrivate?: boolean;
  /** Another number each time a picture that was taken before may not be shown. */
  era: number;
}

/** A title that begins with a sign that spins, or says how far something has come, is still the same one. */
const wordsOf = (title: string) =>
  title.replace(/^[\u2800-\u28ff\u25d0-\u25d3\u2722-\u273d·*]\s+|\d+(?:[.,]\d+)?\s?%/gu, "").trim();

export class Views {
  private readonly desk: Desk;
  private readonly reader: Reader;
  private readonly handoffs: Handoffs;
  private readonly camera: Camera | undefined;
  /** Reads again which apps the user has blocked, and fails when nobody can tell. */
  private readonly reloadBlocked: () => void;
  private readonly run = randomUUID();
  private count = 0;
  /** By window. */
  private readonly known = new Map<number, Known>();
  /** The views whose windows have been closed. Of any other that is no more, nobody can tell. */
  private readonly closed = new Set<string>();
  /** The looks under way, by what ends them, and the view of each. */
  private readonly waiting = new Map<() => void, string>();
  private eras = 0;

  constructor(
    desk: Desk,
    reader: Reader,
    handoffs: Handoffs,
    camera: Camera | undefined,
    reloadBlocked: () => void = () => undefined,
  ) {
    this.desk = desk;
    this.reader = reader;
    this.handoffs = handoffs;
    this.camera = camera;
    this.reloadBlocked = reloadBlocked;
    desk.onEnd.add((windowId, isClosed) => this.end(windowId, isClosed));
  }

  list(threadId: string): Listing {
    if (!this.camera) return { views: [], closed: [] };
    const views = this.windowsOf(threadId).map(({ window, known, at }): View => {
      const state = this.standing(known, window);
      // While the user has the window, what they open in it is theirs.
      if (state === "live") this.name(known, window, window.title);
      return { id: known.id, kind: "window", title: known.title ?? window.name, at, state };
    });
    return { views, closed: [...this.closed] };
  }

  /** What a view looks like once that is no longer as in `seen`. */
  async look(threadId: string, id: string, wish: Wish, signal?: AbortSignal): Promise<Look> {
    // Whoever still has a picture hears it first: the next one may take long, or not come at all.
    if (wish.seen && this.isPrivate(id)) return { state: "private" };
    let stop = () => {};
    const found = new Promise<Look>((resolve) => (stop = () => resolve({ state: "private" })));
    this.waiting.set(stop, id);
    try {
      const look = await Promise.race([this.see(threadId, id, wish, signal), found]);
      const known = this.knownBy(id);
      if (look.state === "private" && known) this.hide(known);
      // Whoever found it, until there is a picture without it, it is still there.
      return look.state === "busy" && this.isPrivate(id) ? { state: "private" } : look;
    } catch (error) {
      if (this.isPrivate(id)) return { state: "private" };
      throw error;
    } finally {
      this.waiting.delete(stop);
    }
  }

  /** Something private has been found in it: nobody waits for a picture any longer, or keeps one. */
  private hide(known: Known): void {
    known.isPrivate = true;
    for (const [windowId, one] of this.known) if (one === known) this.desk.pointer.hush(windowId);
    for (const [stop, id] of this.waiting) if (id === known.id) stop();
  }

  private async see(
    threadId: string,
    id: string,
    { seen, ms, px }: Wish,
    signal?: AbortSignal,
  ): Promise<Look> {
    const { overlay } = this.desk;
    const end = performance.now() + ms;
    /** The check that had to be made for the picture before. */
    let passed: Known["check"];
    // Again when the window had to be checked: what was in it then is not what is in the picture, but in the next one.
    // It says what is open in it only once a check has found it.
    for (let tries = 0; tries < 3; tries++) {
      const found = this.find(threadId, id);
      if (!found || !this.camera) return { state: this.closed.has(id) ? "gone" : "busy" };
      const { window, known } = found;
      const before = this.standing(known, window);
      if (before !== "live") return { state: before };
      const { turns } = this;
      const era = this.eraOf(id);
      known.watchedAt = performance.now();
      const left = Math.max(0, end - performance.now());
      const { pid, windowId } = window;
      // Of a new era everybody needs a picture, though the window may look as before.
      const had = seen?.hash.startsWith(`${era}.`) ? seen.hash.slice(era.length + 1) : undefined;
      const shot = await this.camera(
        {
          pid,
          windowId,
          ...(overlay.pid === undefined ? {} : { overlay: overlay.pid }),
          ...(had === undefined ? {} : { ...seen, hash: had }),
          px,
          era,
          ms: known.checking ? Math.min(left, SOON_MS) : left,
        },
        signal,
      );
      if (shot.gone && this.knownBy(id)) this.desk.forget(window);
      // Meanwhile the user may have taken the window or blocked its app.
      if (!this.find(threadId, id)) return { state: this.closed.has(id) ? "gone" : "busy" };
      if (shot.locked) this.forget(known);
      const after = shot.locked ? "private" : this.standing(known, window);
      if (after !== "live") return { state: after };
      const { hash, sharp = false, title = "", mime, data, width, corner } = shot;
      // If they have had it, or something private was found, the picture is of no use, whatever is in the window now.
      if (hash === undefined || era !== this.eraOf(id)) return { state: "busy" };
      const { document } = shot;
      if (document !== undefined) known.tells = true;
      if (privateIn(window, { window_title: title, document: document ?? "" }) !== undefined) {
        this.forget(known);
        return { state: "private" };
      }
      if (hash !== known.hash) [known.hash, known.since] = [hash, performance.now()];
      const about = { words: `${wordsOf(title)}\n${document ?? "?"}`, turns };
      // A window that has not said this time what is open in it may have something else in it than the last time. Then only
      // the picture that comes right after a check may be shown.
      const isUnsaid = document === undefined && !!known.tells;
      const isKnown = !isUnsaid || (!!passed && passed === known.check);
      const verdict = await this.judge(window, known, about, isKnown, hash !== had);
      if (verdict === "again") {
        known.era = ++this.eras;
        passed = known.check;
        // Nor does another try.
        if (isUnsaid && !passed?.isSure) return { state: "busy" };
        continue;
      }
      if (verdict !== "live") return { state: verdict };
      if (era !== this.eraOf(id)) return { state: "busy" };
      known.isPrivate = false;
      this.name(known, window, title);
      const picture = data !== undefined &&
        mime && { mime, data, era, ...(width ? { width } : {}), ...(corner ? { corner } : {}) };
      const doing = this.desk.pointer.doing(windowId, threadId);
      return {
        state: "live",
        hash: `${era}.${hash}`,
        sharp,
        ...(picture ? { picture } : {}),
        ...(doing ? { doing } : {}),
      };
    }
    return { state: "busy" };
  }

  /** Whoever works in the window next has another view. */
  private end(windowId: number, isClosed: boolean): void {
    const known = this.known.get(windowId);
    this.known.delete(windowId);
    // Of one that the user had, or that was private, no picture may stay, though it has been closed.
    if (!known || !isClosed || known.isPrivate || this.isHeld(windowId)) return;
    this.closed.add(known.id);
    // Nobody asks for those from long ago.
    if (this.closed.size > MOST_CLOSED) this.closed.delete(this.closed.values().next().value!);
  }

  /** Whether its window has been closed. Not so if the user had it then, or something private was in it. */
  hasClosed(id: string): boolean {
    return this.closed.has(id);
  }

  /** What the agent is doing in the window just now, whatever the last picture was made of. */
  doing(threadId: string, id: string): string | undefined {
    const found = this.find(threadId, id);
    return found && this.desk.pointer.doing(found.window.windowId, threadId);
  }

  /** Brings its window to the front. Whether there is one. */
  show(threadId: string, id: string): boolean {
    const found = this.find(threadId, id);
    if (found) void this.desk.bringForward(found.window.windowId);
    return found !== undefined;
  }

  isWatching(windowId: number): boolean {
    const { watchedAt = -Infinity } = this.known.get(windowId) ?? {};
    return performance.now() - watchedAt < WATCHED_MS;
  }

  /** Counts up when any window changes hands. */
  private get turns(): number {
    return this.desk.control.turns + this.handoffs.turns;
  }

  private windowsOf(threadId: string): { window: AppWindow; known: Known; at: number }[] {
    return this.desk.control.usedBy(threadId).flatMap(({ windowId, pid, at }) => {
      const window = this.desk.windows.itself(windowId);
      return window?.pid === pid ? [{ window, known: this.knownOf(windowId), at }] : [];
    });
  }

  private find(threadId: string, id: string): { window: AppWindow; known: Known } | undefined {
    return this.windowsOf(threadId).find(({ known }) => known.id === id);
  }

  /** Its window, as long as that may be shown. */
  shown(threadId: string, id: string): AppWindow | undefined {
    const { window, known } = this.find(threadId, id) ?? {};
    return window && this.standing(known!, window) === "live" ? window : undefined;
  }

  /** Whether the last look or check has found something private in it. */
  isPrivate(id: string): boolean {
    return this.knownBy(id)?.isPrivate === true;
  }

  /** Only a picture of the present one may be shown. */
  eraOf(id: string): string {
    return `${this.turns}.${this.knownBy(id)?.era}`;
  }

  private knownBy(id: string): Known | undefined {
    return [...this.known.values()].find((known) => known.id === id);
  }

  private knownOf(windowId: number): Known {
    let known = this.known.get(windowId);
    if (!known) {
      const id = `${this.run}-${++this.count}`;
      known = { id, since: 0, watchedAt: -Infinity, era: ++this.eras };
      this.known.set(windowId, known);
    }
    return known;
  }

  /** What has been found out about a window, or is about to be, counts no more. */
  private forget(known: Known): void {
    known.check = known.checking = undefined;
    known.era = ++this.eras;
  }

  /** Whether it may be shown at all. Once it may not, what a check has found before counts no more. */
  private standing(known: Known, window: AppWindow): View["state"] {
    const state = this.stateOf(window);
    if (state !== "live") this.forget(known);
    if (state === "private") this.hide(known);
    return state;
  }

  private isHeld(windowId: number): boolean {
    return this.desk.refusal(windowId) !== undefined || this.handoffs.waitingFor(windowId);
  }

  private stateOf(window: AppWindow): View["state"] {
    if (this.isHeld(window.windowId)) return "held";
    try {
      this.reloadBlocked();
    } catch {
      return "private";
    }
    return isBlockedApp(window) || isProtectedApp(window) ? "private" : "live";
  }

  private name(known: Known, window: AppWindow, title: string): void {
    const isPrivate = privateIn(window, { window_title: title }) !== undefined;
    known.title = (!isPrivate && title.trim().slice(0, 200)) || window.name;
  }

  /**
   * Whether a picture may be shown. Its window was checked just before, and now that it has changed is checked again.
   * "again": it had to be checked first, and the next picture is the one that may be shown.
   */
  private async judge(
    window: AppWindow,
    known: Known,
    about: About,
    isKnown: boolean,
    isNew: boolean,
  ): Promise<Verdict | "again"> {
    const { check, since } = known;
    if (check && isKnown && isSame(check, about)) {
      const age = performance.now() - check.at;
      const pause = Math.max(FRESH_MS, check.took / SHARE);
      if (check.isPrivate && age < pause) return "private";
      if (!check.isPrivate && (!isNew || age < VALID * pause)) {
        if (since > check.at && age > pause) void this.check(window, known, about);
        return "live";
      }
    }
    const verdict = await this.check(window, known, about);
    return verdict === "live" ? "again" : verdict;
  }

  /** Whether there is a private file in the window, also where its title does not say so. */
  private check(window: AppWindow, known: Known, about: About): Promise<Verdict> {
    if (known.checking && isSame(known.checking.about, about)) return known.checking.verdict;
    const at = performance.now();
    const settle = (isPrivate: boolean, isSure = true): Verdict => {
      // Meanwhile something has happened that this check knows nothing of.
      if (known.checking !== checking) return "busy";
      known.checking = undefined;
      known.check = { ...about, at, took: performance.now() - at, isPrivate, isSure };
      // Nor may a picture be shown that was taken before this was found.
      if (isPrivate) {
        known.era = ++this.eras;
        this.hide(known);
      }
      return isPrivate ? "private" : "live";
    };
    const verdict = this.reader.checkBeforeStep(window, { structured: true }).then(
      (isSure) => settle(false, isSure),
      (error: unknown): Verdict => {
        if (error instanceof Refused && error.outcome.status === "blocked") return settle(true);
        if (known.checking === checking) known.checking = undefined;
        return "busy";
      },
    );
    const checking = { about, verdict };
    known.checking = checking;
    return verdict;
  }
}
