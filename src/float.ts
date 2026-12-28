// The floating window: what an agent works in, small and on top of everything, for when the user can see neither its chat nor
// the real window. As long as there is work, each MCP server says what its agent is in, and sends pictures when asked for
// them. Whether the window shows, and whose work, is for the overlay to say: it knows what is on the screen.
import { randomUUID } from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { FloatMessage, Overlay } from "./overlay.ts";
import { computerHome, ensurePrivateDir } from "./paths.ts";
import type { Ask, Glance, Picture, PreviewSession } from "./preview/session.ts";
import type { Views } from "./views.ts";

/** What a session has to show at the moment. */
export interface FloatState extends Glance {
  readonly threadId: string;
  /** The MCP server's process: the app with the chat is one of its parents. */
  readonly from: number;
  /** The chat can show the preview itself. */
  readonly hasCard: boolean;
  /** There has been no new picture for a while, though there should be. */
  readonly isLost: boolean;
  /** The user has what it was about before, or it is not Vixi's any more: no picture of it may stay until the next one. */
  readonly mustClear?: boolean;
  /** The view it was about, if that has been closed and the agent may be about to open another: its picture stays so long. */
  readonly kept?: string;
  /** What the agent is doing in the tab. Of a window the daemon knows better. */
  readonly doing?: string;
  /** A new picture of the view, once `wants` has been answered. */
  readonly picture?: Picture;
}

export interface FloatAnswer {
  /** The window is this session's: it needs pictures. */
  readonly wants: boolean;
  /** The picture came too late to be shown: there has to be another one. */
  readonly isPast?: true;
  /** The tab whose picture the user has clicked on, to have the real one. */
  readonly opened?: string;
  /** The user wants no window for this card. There is nothing to say until the agent starts something else. */
  readonly isClosed?: true;
}

/** How often a session says what it has: with a new picture sooner, and while nobody wants one less often. */
const TICK_MS = 250;
const REST_MS = 500;
/** It is up to 348 points wide, on displays with two pixels to the point. */
const PX = 700;

const switchPath = () => NodePath.join(computerHome(), "no-floating-window");
/** Whether the user has turned it off. */
export const isFloatOff = () => NodeFS.existsSync(switchPath());
export function setFloat(on: boolean): void {
  if (on) return NodeFS.rmSync(switchPath(), { force: true });
  ensurePrivateDir(computerHome());
  NodeFS.writeFileSync(switchPath(), "");
}

/** The daemon's side: passes on what the sessions say, except for those the user has sent away. */
export class Floats {
  private readonly overlay: Overlay;
  private readonly views: Pick<
    Views,
    "shown" | "show" | "doing" | "isPrivate" | "eraOf" | "hasClosed"
  >;
  /** The card of each session whose window the user has closed: it stays away until the next one. */
  private readonly closed = new Map<string, number>();
  private readonly opened = new Map<string, string>();
  /** The sessions the overlay knows of: what it heard last, and whether it has a picture of theirs. */
  private readonly told = new Map<string, { message: FloatMessage; hasPicture: boolean }>();

  constructor(overlay: Overlay, views: Floats["views"]) {
    this.overlay = overlay;
    this.views = views;
    overlay.onEvent((event) => {
      if (event.event !== "float_button") return;
      const { chat, card, view, action } = event;
      if (action !== "open") this.closed.set(chat, card);
      // A tab is for the browser to show.
      else if (!views.show(chat, view)) this.opened.set(chat, view);
      if (action === "off") setFloat(false);
    });
  }

  async say(state: FloatState): Promise<FloatAnswer> {
    const { threadId, from, card, isOver, isWatched, isLost, hasCard, view, picture } = state;
    const opened = this.opened.get(threadId);
    this.opened.delete(threadId);
    const isClosed = isFloatOff() || this.closed.get(threadId) === card;
    const answer = { ...(opened ? { opened } : {}), ...(isClosed ? { isClosed } : {}) };
    const window = view?.kind === "window" ? this.views.shown(threadId, view.id) : undefined;
    const last = this.told.get(threadId);
    // The server may not know yet that it has been closed.
    const kept = state.kept ?? (view && !window && this.views.hasClosed(view.id) ? view.id : "");
    const isKept = last?.message.view === kept && last.message.card === card;
    if (isKept && !isClosed && !state.mustClear)
      return {
        wants: await this.overlay.float(threadId, { ...last.message, isWatched }),
        ...answer,
      };
    // Meanwhile the user may have taken the window.
    const isShown = view && (view.kind === "tab" || window);
    if (isOver || isClosed || !isShown) {
      this.clear(threadId);
      return { wants: false, ...answer };
    }
    const { id, state: _, ...about } = view;
    // Something private has been found in it. The last picture goes, and only a new look can say that there is none any more.
    const isPrivate = !!window && this.views.isPrivate(id);
    // Meanwhile the window may have changed hands, or something else be open in it.
    const isPast = !!window && !!picture && (isPrivate || picture.era !== this.views.eraOf(id));
    const { pid, windowId } = window ?? {};
    const who = { from, card, hasCard, isWatched };
    const shown = isPast ? undefined : picture;
    // Also when there is another picture: the overlay may not show that one yet.
    if ((isPrivate || state.mustClear) && last?.hasPicture) this.clear(threadId);
    // There is room for one line, and the picture shows which tab or window it is.
    const doing = window ? this.views.doing(threadId, id) : state.doing;
    const title = (!isPrivate && doing) || about.title;
    const message = { ...who, ...about, view: id, isLost, pid, windowId };
    const hasPicture = !isPrivate && (!!shown || !!this.told.get(threadId)?.hasPicture);
    this.told.set(threadId, { message, hasPicture });
    const wants = await this.overlay.float(threadId, { ...message, title, picture: shown });
    return { wants, ...answer, ...(isPast ? { isPast } : {}) };
  }

  end(threadId: string): void {
    this.clear(threadId);
    for (const map of [this.closed, this.opened]) map.delete(threadId);
  }

  private clear(threadId: string): void {
    if (this.told.delete(threadId)) void this.overlay.float(threadId);
  }
}

/** The MCP server's side. Call what it returns whenever the agent starts something. */
export function floatFor(
  session: PreviewSession,
  say: (state: Omit<FloatState, "threadId" | "from" | "hasCard">) => Promise<FloatAnswer>,
): () => void {
  const viewer = randomUUID();
  let isRunning = false;
  let starts = 0;
  /** It has been closed, and the agent may be about to open something else: the card in the chat stays for as long. */
  const isIdle = async (id: string) => {
    const { state, closed } = await session.look({ viewer, has: [id], ms: 0 });
    return state === "idle" && !!closed?.includes(id);
  };
  const run = async () => {
    let wants = false;
    let hasSaid = false;
    let card: number | undefined;
    /** What the window has already. */
    let has: Pick<Ask, "version" | "seen"> = {};
    /** The view whose picture it has. */
    let shown: string | undefined;
    for (;;) {
      const started = starts;
      // Of the view the agent is in, whichever that is by then.
      const ask = { viewer, ...has, has: shown ? [shown] : [], ms: TICK_MS, px: PX };
      const look = wants ? await session.look(ask) : undefined;
      const now = await session.glance();
      if (now.isOver && !hasSaid) return;
      const kept = !now.view && shown && (await isIdle(shown)) ? shown : undefined;
      const isSame = look !== undefined && look.view === now.view?.id && card === now.card;
      ({ card } = now);
      const picture = isSame ? look.picture : undefined;
      const isLost = look?.state === "lost";
      const mustClear = shown !== undefined && shown !== now.view?.id && !session.mayKeep(shown);
      const doing = isSame && !isLost ? look.doing : undefined;
      const state = { ...now, isLost, mustClear, ...(kept ? { kept } : {}) };
      const news = { ...(doing ? { doing } : {}), ...(picture ? { picture } : {}) };
      const answer = await say({ ...state, ...news });
      hasSaid = true;
      if (answer.opened) void session.show(answer.opened).catch(() => undefined);
      // Unless the agent has started something else just now.
      if ((now.isOver || answer.isClosed) && started === starts) return;
      ({ wants } = answer);
      const { isPast } = answer;
      if (picture && wants && !isPast) shown = now.view!.id;
      else if (mustClear) shown = undefined;
      has = wants && isSame && !isPast ? { version: look.version, seen: look.seen } : {};
      if (!wants || isPast || kept) await sleep(wants ? TICK_MS : REST_MS);
    }
  };
  return () => {
    starts++;
    if (isRunning) return;
    isRunning = true;
    void run()
      // Without a daemon there is no window either, until the next time.
      .catch(() => undefined)
      .finally(() => (isRunning = false));
  };
}

const sleep = (ms: number) => new Promise<void>((resolve) => void setTimeout(resolve, ms));
