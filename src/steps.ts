// Runs the steps of computer_act, one after another and each in its window. Before a step acts, the cursor the user sees has
// arrived at what it acts on.
import type { Focus } from "./appClient.ts";
import { isBridgeRef, isCalcWindow, isKritaWindow, tryBridgeStep } from "./bridges/index.ts";
import type { Canvas } from "./canvas.ts";
import { fail, num, windowArgs, type Args, type Desk, type Run } from "./desk.ts";
import { linuxInputSafe } from "./driver/linux.ts";
import {
  NOT_THERE,
  busyWindow,
  failureOf,
  isAddressRefused,
  isElsewhere,
  isOutside,
  isIgnored,
  isShort,
  isStale,
  isUnanswered,
  isTakenForHidden,
  isUnverified,
  isUntyped,
  menuItems,
  missOf,
  needsForeground,
  notSent,
  tidy,
  type Failure,
} from "./driver/results.ts";
import { describeStep } from "./labels.ts";
import { UserActiveError } from "./leases.ts";
import {
  ADDRESS,
  contains,
  everyNode,
  hasNew,
  isBlank,
  listAround,
  isPressedAt,
  middleOf,
  type Node,
} from "./outline.ts";
import type { CursorMessage, WindowPoint } from "./overlay.ts";
import { isPasswordField, spansFields, usesKeyboard, type RawElement } from "./passwords.ts";
import { PenError, type Click, type KeyPress } from "./pen.ts";
import { pause } from "./presence.ts";
import { kindOf } from "./private.ts";
import { Refused } from "./protocol.ts";
import {
  WindowGone,
  checkReadable,
  isAbortError,
  isGone,
  isUnread,
  type Reader,
} from "./reader.ts";
import { isWithinReach, keysOf, rangeOf, type Step } from "./tools.ts";
import { isDialog, type AppWindow } from "./windows.ts";

const DRAG_MS = 400;
const FOLLOW_MS = 60;
/** How long something that was not there at the last read gets to appear. */
const APPEAR_MS = 1500;
const DIALOG_MS = 600;
/** What a window gets to show what the last step did, as the driver gives it. */
const SETTLE_MS = 300;
/** What an app may take to say that a click or a key has moved its keyboard. */
const FOCUS_MS = 100;
const CLOSE_MS = 500;
/** What a sheet may take to close a chart. */
const LEAVE_MS = 1000;
const WAIT_MS = 10_000;

export const PASSWORD_FIELD = "password_field";
const PASSWORD_ADVICE =
  "This goes to a password field, or the window has one and does not say what has the keyboard. Passwords are for the user to type: call computer_handoff. If you mean another field, name it with ref.";
const NO_SCREENSHOT: Failure = {
  code: "stale_observation",
  message:
    "x and y are pixels of the last screenshot you got of this window, and there is none or the window has another size now: call computer_observe with screenshot first",
};

/** That the user is busy stops the steps where they are, and the agent hears how many ran. */
function asFailure(error: unknown): Failure {
  if (!(error instanceof UserActiveError)) throw error;
  return { code: "user_active", message: error.message };
}

const GONE: Failure = { code: NOT_THERE, message: "the window is gone" };
/** A step that only works in front, and another app stays there. */
const COVERED: Failure = { code: "", message: "the window did not come to the front" };
/** Another window is in front of the one a step was meant for. */
const MOVED: Failure = { code: "", message: "another window opened" };

export interface StepsOutcome {
  /** The user's front window was changed for a moment. */
  readonly foreground: boolean;
  /** The windows the steps were in, the last one last. */
  readonly used: ReadonlyArray<AppWindow>;
  /** The windows the steps opened that are still there. */
  readonly opened: ReadonlyArray<AppWindow>;
  /** The windows that have opened since. */
  readonly later: () => Promise<ReadonlyArray<AppWindow>>;
  /** The window under one that is closing, once it has closed. */
  readonly under: () => Promise<AppWindow | undefined>;
  /** Original step indices sent without readback verification (`unverifiable` / `suspected_noop`). */
  readonly unverified: ReadonlyArray<number>;
  readonly failure?: Failure & { readonly index: number };
}

/** The text field that the last click was on, for as long as the keyboard should be in it. */
interface Field {
  readonly windowId: number;
  readonly ref: string;
}

/** A step to do, and which of the agent's it belongs to. */
interface Task {
  readonly index: number;
  readonly step: Step;
  /** How many ways to do it have been given up for this one. */
  readonly ways: number;
}

interface Circumstances {
  /** No step comes after it. */
  readonly last: boolean;
  /** Resolves as soon as it can be sent, to whether its window is still the one steps go to. */
  readonly still: () => Promise<boolean>;
  /** The window steps go to by now. */
  readonly latest: () => Promise<AppWindow | undefined>;
  /** Not by the driver, even if that could do it. */
  readonly byHand: boolean;
  /** Marks the current original step as sent without readback verification. */
  readonly markUnverified?: () => void;
}

/** By convention: a menu item that ends in an ellipsis, and the keys for Open, Print and Save. */
const opensDialog = ({ tool, args }: Step) =>
  tool === "menu"
    ? Array.isArray(args.path) && /(\.\.\.|…)$/.test(String(args.path.at(-1)))
    : tool === "press" && /^(cmd|command|ctrl|control)\+(shift\+)?[ops]$/i.test(String(args.key));

/** A menu item without the dots that say it opens a dialog, which are easily left out or added. */
const plain = (item = "") => item.replace(/\s*(\.\.\.|…)$/, "").toLowerCase();

const byPixel = ({ args }: Step) => args.x !== undefined || args.y !== undefined;
const onPicture = (step: Step) => byPixel(step) || step.tool === "draw";
const named = ({ args }: Step) => (args.ref ?? args.name ?? args.role) !== undefined;

const KEPT =
  "the keyboard did not go there: something else in the app keeps it. In a sheet that is a chart being edited: click an empty cell in the picture first";

const NO_PIXELS =
  "this app takes clicks on x and y only in front. Use a ref, keys or a menu, or try again when they stop";

const IS_REF = /^e\d+$/;
/** LibreOffice and its kin take no click from behind. The driver knows, and asks for the front. */
const ONLY_IN_FRONT = /libreoffice|openoffice|collabora|soffice|scalc/i;
const holdsShift = ({ modifiers }: Args) =>
  Array.isArray(modifiers) && modifiers.some((key) => /^shift$/i.test(String(key)));
/**
 * Whether a click says where the next one, which holds Shift, starts from. Soon after a click of its own the driver presses once
 * more, at no place in the window, and a page then forgets the start.
 */
const startsSpan = (step: Step, next: Step | undefined) =>
  step.tool === "click" && next?.tool === "click" && holdsShift(next.args);
/** Whether a step writes some text, alone or among other text. */
const writes = ({ args }: Step, text: unknown) =>
  String(args.text ?? args.value ?? "").includes(String(text));
const TAKES_TEXT = /^(text(field|area|box)?|edit|entry|searchfield|combobox)$/;
const MOST_TIMES = 50;
/** How often a list is scrolled for something in it, and how far one notch of the wheel goes. */
const MOST_SCROLLS = 10;
const NOTCH = 60;
/** The toolbars F6 may go through on its way to the address box. */
const MOST_BARS = 12;
/** One way to do a step may lead to the next, but not on and on. */
const MOST_WAYS = 3;

/**
 * A spreadsheet takes text into the cell that is selected, and no other way. More cells are selected from the first one on,
 * with the keys any spreadsheet has for it.
 */
function selecting(step: Step): Step[] {
  const { ref, ...args } = step.args;
  if (step.tool === "type" && ref !== undefined) {
    const { window_id } = args;
    return [
      { tool: "click", args: { ref, ...(window_id === undefined ? {} : { window_id }) } },
      { ...step, args },
    ];
  }
  const cells = step.tool === "click" ? rangeOf(ref) : undefined;
  if (!cells) return [step];
  const keys = (key: string, times: number): Step[] =>
    times > 0
      ? [
          { tool: "press", args: { key, times: Math.min(times, MOST_TIMES) } },
          ...keys(key, times - MOST_TIMES),
        ]
      : [];
  return [
    { ...step, args: { ...args, ref: cells.first } },
    ...keys("shift+right", cells.right),
    ...keys("shift+down", cells.down),
  ];
}

/**
 * What the steps come down to. Text for a cell is entered, unless more keys for that cell come next: while a formula is
 * open, a click on another cell writes that cell's address into it.
 */
function partsOf(
  steps: ReadonlyArray<Step>,
  isCell: (step: Step) => boolean,
): Array<{ index: number; step: Step }> {
  let inCell = false;
  let windowId: unknown;
  return steps.flatMap((step, index) => {
    const { tool, args } = step;
    const isLeft = args.window_id !== undefined && args.window_id !== windowId;
    windowId = args.window_id ?? windowId;
    if (named(step) || byPixel(step)) inCell = isCell(step);
    // What is typed next is for a dialog or another window, where a line break may be one too many.
    else if (isLeft || tool === "menu" || tool === "draw" || opensDialog(step)) inCell = false;
    const next = steps[index + 1];
    const goesOn =
      next !== undefined &&
      /^(type|press)$/.test(next.tool) &&
      !named(next) &&
      !opensDialog(next) &&
      (next.args.window_id ?? args.window_id) === args.window_id;
    const isOpen = inCell && !goesOn && tool === "type" && /[^\t\n]$/.test(String(args.text));
    const whole = isOpen ? { tool, args: { ...args, text: `${args.text}\n` } } : step;
    return (inCell ? selecting(whole) : [whole]).map((part) => ({ index, step: part }));
  });
}

/** How a step is sent: whether it is the last one, whether the window is in front, and whether Vixi has to type itself. */
interface How {
  readonly last: boolean;
  readonly inForeground?: boolean;
  readonly directForeground?: boolean;
  readonly byHand?: boolean;
  readonly markUnverified?: () => void;
}

/** Follows the steps from window to window: a dialog on top of the window it belongs to, and back when it closes. */
class Trail {
  /** The windows that have opened, in order. */
  readonly opened = new Set<number>();
  /** Window ids, the one the steps are in last. */
  private stack: number[];
  /** The window that pixels are of: the last one the agent named, as it has no picture of what opened since. */
  private pictured: number;
  /** The windows that were on the screen at the last look. */
  private readonly shown = new Set<number>();
  /** Windows of the app that already existed when the trail began (never newly opened dialogs after a Space switch). */
  private readonly initial = new Set<number>();
  /** Whose each window was when the steps first had to do with it. */
  private readonly owners = new Map<number, number>();
  /** Whether the current top window was on screen at the last look (to detect Space switches). */
  private topShown: boolean;
  private readonly desk: Desk;

  /** `named`: the windows that steps name. */
  constructor(desk: Desk, start: AppWindow, named: ReadonlyArray<number>) {
    this.desk = desk;
    this.owners.set(start.windowId, start.pid);
    for (const id of named) this.known(id);
    this.pictured = start.windowId;
    this.topShown = start.isShown;
    // Only put the app's main window underneath `start` if it shares the same Space (not another Space's window).
    const peers = desk.windows.ofApp(start);
    const sameSpace = (w: AppWindow) =>
      !start.spaceIds?.length ||
      !w.spaceIds?.length ||
      w.spaceIds.some((id) => start.spaceIds!.includes(id));
    const main = peers.find((w) => sameSpace(w)) ?? start;
    this.stack = [...new Set([main.windowId, start.windowId])];
    this.know(start, true);
  }

  /** The window with a number, unless that is another app's by now: then the one that was meant is gone. */
  known(windowId: number): AppWindow | undefined {
    const window = this.desk.windows.known(windowId);
    if (window && !this.owners.has(windowId)) this.owners.set(windowId, window.pid);
    return window?.pid === this.owners.get(windowId) ? window : undefined;
  }

  /** The windows that have opened and are still there. */
  get left(): AppWindow[] {
    return [...this.opened].flatMap((id) => this.known(id) ?? []).filter(({ isShown }) => isShown);
  }

  /** The window a step goes to: the one it names and no other, or else the one that is on top. */
  top(step?: Step, named?: number): AppWindow | undefined {
    if (named !== undefined) return this.known(named);
    if (step && onPicture(step)) return this.known(this.pictured);
    return this.stack.flatMap((id) => this.known(id) ?? []).at(-1);
  }

  goTo(windowId: number): void {
    this.pictured = windowId;
    const at = this.stack.indexOf(windowId);
    this.stack = at < 0 ? [windowId] : this.stack.slice(0, at + 1);
    const window = this.known(windowId);
    if (window) {
      this.topShown = window.isShown;
      if (at < 0) this.know(window, true);
    }
  }

  /** An app's windows are not news. */
  private know(window: AppWindow, seedInitial = false): void {
    for (const { windowId, isShown } of this.desk.windows.ofApp(window)) {
      this.known(windowId);
      if (seedInitial) this.initial.add(windowId);
      if (isShown) this.shown.add(windowId);
    }
  }

  /** Looks for windows that came and went. Returns whether the next step has another window now. */
  async update(): Promise<boolean> {
    const { windows } = this.desk;
    const before = this.stack.at(-1);
    const app = this.top();
    await windows.listWindows();
    const appNow = app && this.known(app.windowId);
    // An app may keep a dialog it has closed off the screen, to show it again.
    const closed = [...this.shown].filter((id) => !this.known(id)?.isShown);
    for (const id of closed) this.shown.delete(id);
    // Drop a hidden window from the stack only when the window beneath it is still on screen (so leaving a Space
    // does not pop the active window or a dialog back to another window).
    this.stack = this.stack.filter((id, at) => {
      if (!this.known(id)) return false;
      if (at === 0) return true;
      if (!closed.includes(id)) return true;
      return this.known(this.stack[at - 1]!)?.isShown !== true;
    });
    // Keep any on-screen window still in the stack tracked in `shown` (so a dialog surviving a Space round-trip
    // is properly popped when it later closes, and the active window returning to view is never re-opened).
    for (const id of this.stack) {
      if (this.known(id)?.isShown) this.shown.add(id);
    }
    const current = appNow ?? app;
    const peers = current ? windows.ofApp(current) : [];
    // All before the app is asked anything: by the time it answers, their numbers may be other windows'.
    for (const { windowId } of peers) this.known(windowId);
    const isDarwin = this.desk.platform === "darwin";
    for (const window of peers) {
      if (this.shown.has(window.windowId) || !window.isShown || !isDialog(window, peers, isDarwin))
        continue;
      // Ignore pre-existing windows on other Spaces that appear during a Space switch, while still detecting
      // genuine newly-opened dialogs even if macOS places them on the user's active Space.
      if (
        this.initial.has(window.windowId) &&
        current?.spaceIds?.length &&
        window.spaceIds?.length &&
        !window.spaceIds.some((id) => current.spaceIds!.includes(id))
      ) {
        continue;
      }
      if (!window.title && current && (await this.hasKeyboard(current))) continue;
      this.shown.add(window.windowId);
      this.stack.push(window.windowId);
      this.opened.add(window.windowId);
    }
    const nextTop = this.top();
    if (nextTop) this.topShown = nextTop.isShown;
    return this.stack.at(-1) !== before;
  }

  /** Whether the keyboard is still in a window: what has opened then is no dialog, but suggestions under a field. */
  private async hasKeyboard({ pid, windowId }: AppWindow): Promise<boolean> {
    // An Open or Save dialog in the window belongs to another process.
    const { here, fileDialog } = await this.desk.focus({ pid, windowId });
    return here === true || fileDialog === true;
  }

  async updateWithin(ms: number, signal: AbortSignal): Promise<boolean> {
    for (const until = this.desk.now() + ms; ;) {
      if (await this.update()) return true;
      if (this.desk.now() >= until) return false;
      await pause(40, signal);
    }
  }

  /** Whether the window steps are in is on top of another one, and may close. */
  get mayClose(): boolean {
    return this.stack.length > 1;
  }
}

export class StepRunner {
  private readonly desk: Desk;
  private readonly reader: Reader;
  private readonly canvas: Canvas;

  constructor(desk: Desk, reader: Reader, canvas: Canvas) {
    this.desk = desk;
    this.reader = reader;
    this.canvas = canvas;
  }

  /** The windows some steps name themselves, by id or by the ref of something in them. */
  windowsOf(run: Run, steps: ReadonlyArray<Step>): number[] {
    return steps.flatMap((step) => this.windowOf(run, step) ?? []);
  }

  windowOf(run: Run, { args: { window_id, ref } }: Step): number | undefined {
    if (typeof window_id === "number") return window_id;
    return typeof ref === "string" ? this.desk.memory(run).windowOf(ref) : undefined;
  }

  /** Why the steps cannot run, as far as that can be known before the first one does. */
  problem(run: Run, start: AppWindow, steps: ReadonlyArray<Step>): Failure | undefined {
    const memory = this.desk.memory(run);
    let window: AppWindow | undefined = start;
    for (const step of steps) {
      const id = this.windowOf(run, step);
      if (id !== undefined) window = this.desk.windows.known(id);
      if (!window)
        return { code: "not_found", message: `window ${id} is gone: call computer_list` };
      const { windowId, bounds } = window;
      if (onPicture(step) && !memory.shot(windowId, bounds)) return NO_SCREENSHOT;
      const { ref } = step.args;
      // A cell is looked for when its step comes, as it may be in a window that the steps before lead to.
      if (IS_REF.test(String(ref)) && memory.find(windowId, step.args).length === 0) {
        return {
          code: "stale_observation",
          message: `${ref} is not in window ${windowId} at the last read: call computer_observe`,
        };
      }
      if (usesKeyboard(step) && memory.isPassword(windowId, step.args)) {
        return { code: PASSWORD_FIELD, message: PASSWORD_ADVICE };
      }
    }
    return undefined;
  }

  async run(
    run: Run,
    start: AppWindow,
    steps: ReadonlyArray<Step>,
    delayMs: number,
  ): Promise<StepsOutcome> {
    const { windows } = this.desk;
    const trail = new Trail(this.desk, start, this.windowsOf(run, steps));
    const used = new Map<number, AppWindow>();
    const unverified = new Set<number>();
    let foreground = false;
    let moves = false;
    let movedAt = 0;
    let field: Field | undefined;
    const outcome = (failure?: StepsOutcome["failure"]): StepsOutcome => ({
      foreground,
      used: [...used.values()],
      opened: trail.left,
      later: async () => {
        const before = new Set(trail.opened);
        await trail.update();
        return trail.left.filter((window) => !before.has(window.windowId));
      },
      under: async () =>
        (await trail.updateWithin(CLOSE_MS, run.signal)) ? trail.top() : undefined,
      unverified: [...unverified].sort((a, b) => a - b),
      ...(failure ? { failure } : {}),
    });
    const enter = (window: AppWindow | undefined) => {
      if (!window) return undefined;
      this.desk.take(run, [window], "act", true);
      used.delete(window.windowId);
      used.set(window.windowId, window);
      return window;
    };
    const attempt = async (
      window: AppWindow | undefined,
      { step, index }: Task,
      circumstances: Omit<Circumstances, "latest">,
    ) => {
      const wanted = this.windowOf(run, step);
      if (!window) return GONE;
      const latest = async () => {
        if (wanted === undefined) await trail.update();
        return enter(trail.top(undefined, wanted));
      };
      const aimed = await this.aimed(run, window, step, field);
      const done = await this.perform(run, window, aimed, {
        ...circumstances,
        latest,
        markUnverified: () => unverified.add(index),
      }).catch((error: unknown) => {
        if (error instanceof WindowGone) return { failure: GONE, foreground: false };
        return { failure: asFailure(error), foreground: false };
      });
      foreground ||= done.foreground;
      if (!done.failure) {
        run.lastAction = index;
        field = this.fieldAfter(run, window, step, field);
      }
      return done.failure;
    };

    /** What is to be done from one of the agent's steps on, with that one put another way if need be. */
    const tasksFrom = (first: number, step = steps[first]!): Task[] => {
      const rest = [step, ...steps.slice(first + 1)].map((one) => this.rangeInBox(run, start, one));
      return partsOf(rest, (one) => {
        const { ref } = one.args;
        if (ADDRESS.test(rangeOf(ref)?.first ?? String(ref))) return true;
        const windowId = this.windowOf(run, one) ?? start.windowId;
        return this.desk.memory(run).find(windowId, one.args)[0]?.cell === true;
      }).map((part) => ({ ...part, index: first + part.index, ways: 0 }));
    };
    const todo = tasksFrom(0);
    for (let at = 0; at < todo.length; at++) {
      const task = todo[at]!;
      const { index, step, ways } = task;
      run.currentAction = index;
      const isOpen = ways < MOST_WAYS;
      const insert = (steps: ReadonlyArray<Step>) =>
        todo.splice(at + 1, 0, ...steps.map((other) => ({ index, step: other, ways: ways + 1 })));
      const next = todo[at + 1];
      if (delayMs > 0 && index > (todo[at - 1]?.index ?? index)) await pause(delayMs, run.signal);
      const last = !next;
      const wanted = this.windowOf(run, step);
      if (wanted !== undefined) trail.goTo(wanted);
      // The keyboard stays with a dialog that has opened since.
      else if (moves) await trail.update();
      const target = enter(trail.top(step, wanted));
      // Rewrite pixel clicks on spreadsheet cells before privacy inspection so rewritten clicks are checked once right before input.
      const isOnTop = target !== undefined && target.windowId === trail.top()?.windowId;
      const cell = isOnTop && (await this.cellUnder(run, target, step));
      if (cell) {
        const args = { ref: cell, window_id: target.windowId };
        todo.splice(at--, todo.length, ...tasksFrom(index, { tool: "click", args }));
        continue;
      }
      // Run display/lock check in parallel with live per-step privacy inspection, awaiting both before any input.
      const checkPrivacy = async () => {
        if (!target || step.tool === "wait") return;
        const blank = this.desk.memory(run).isBlankWindow(target);
        await this.reader.checkBeforeStep(target, {
          signal: run.signal,
          fast: blank,
          structured: !blank && kindOf(target) === "other",
        });
      };
      try {
        await Promise.all([this.desk.requireDisplay(), checkPrivacy()]);
      } catch (error) {
        if (
          error instanceof WindowGone &&
          wanted === undefined &&
          isOpen &&
          trail.mayClose &&
          (await trail.updateWithin(CLOSE_MS, run.signal)) &&
          (at > 0 || windows.known(start.windowId) !== undefined)
        ) {
          todo[at--] = { ...task, ways: ways + 1 };
          moves = false;
          continue;
        }
        throw error;
      }
      if (target && step.tool !== "wait") {
        const refused = await Promise.all(run.kept.values())
          .then(() => this.desk.checkKeyboard(target))
          .then(() => this.giveKeyboard(run, target, step))
          .then(() => undefined, asFailure);
        if (refused) return outcome({ ...refused, index });
      }
      const clicked = isOpen && (await this.clicked(run, target, step, field));
      if (clicked) {
        insert(clicked);
        continue;
      }
      const kept = await this.isKeptFromSheet(run, target, step).catch(asFailure);
      if (kept === true) {
        return outcome({ code: "", message: KEPT, index });
      }
      if (kept) return outcome({ ...kept, index });
      // What a click, a key or a menu opens has had the time of the cursor's way here to appear.
      const still = async () => {
        if (!moves) return true;
        const isForFocus = usesKeyboard(step) && !named(step);
        if (isForFocus) await pause(movedAt + FOCUS_MS - this.desk.now(), run.signal);
        return wanted !== undefined || !(await trail.update());
      };
      // Else the text of an earlier step would pass for that of this one, if the driver has to be checked on.
      if (
        target &&
        step.tool === "type" &&
        todo.slice(0, at).some((t) => writes(t.step, step.args.text))
      ) {
        await this.reader.refresh(run, target);
      }
      const failure = await attempt(target, task, {
        last,
        still,
        byHand: startsSpan(step, next?.step),
      });
      const meant = trail.top(step, wanted);
      const instead = isOpen && failure && this.instead(run, meant, step, failure, field);
      if (instead) {
        insert(instead);
        continue;
      }
      // Nothing was sent, because a dialog has opened or closed since: the step was meant for the window that is next. Not so
      // when the very window the agent named is gone, or the one its pixels are of.
      const mayMove =
        wanted === undefined && !onPicture(step) && failure !== undefined && notSent(failure);
      const isNext = async () =>
        (await trail.updateWithin(CLOSE_MS, run.signal)) &&
        (at > 0 || windows.known(start.windowId) !== undefined);
      if (failure === MOVED || (isOpen && mayMove && (await isNext()))) {
        // From the start, as the keyboard has to go there too.
        todo[at--] = { ...task, ways: ways + 1 };
        moves = false;
        continue;
      }
      const isDone =
        failure !== undefined &&
        isUnanswered(failure) &&
        (await trail.updateWithin(DIALOG_MS, run.signal));
      if (failure && !isDone) {
        await trail.update();
        return outcome({ ...failure, index });
      }
      if (todo[at + 1]?.index !== index) {
        run.lastAction = index;
        run.completedSteps = Math.max(run.completedSteps, index + 1);
        // Step `index` is now complete; any late throw during post-step window refresh is not a failure of step `index`.
        delete run.currentAction;
      }
      moves = /click|press|menu/.test(step.tool);
      movedAt = this.desk.now();
      if (opensDialog(step)) await trail.updateWithin(DIALOG_MS, run.signal);
      else if (last) await trail.update();
      // Keys do not fail in a window that is closing: they are lost.
      else if (moves && trail.mayClose && /type|press/.test(next.step.tool) && !named(next.step)) {
        await trail.updateWithin(CLOSE_MS, run.signal);
      }
    }
    return outcome();
  }

  /**
   * The cell that a click on the picture is meant for: a sheet takes a click on x and y only in front, and one on an address
   * also behind. Not while text is being edited, where a click writes a cell's address into a formula or moves the caret.
   */
  private async cellUnder(run: Run, window: AppWindow, { tool, args }: Step) {
    const { x, y, window_id: _, count, modifiers, ...more } = args;
    const plainCount = count === undefined || count === 1;
    const plainMods =
      modifiers === undefined || (Array.isArray(modifiers) && modifiers.length === 0);
    const memory = this.desk.memory(run);
    if (tool !== "click" || !plainCount || !plainMods || Object.keys(more).length > 0) {
      return undefined;
    }
    const { windowId, bounds } = window;
    const at = memory.nameBox(windowId) && memory.toPoint(windowId, x, y, bounds);
    if (!at) return undefined;
    const { here, cell } = await this.desk.focus(window);
    return here && !cell ? undefined : this.desk.cellAt(window, at);
  }

  /** A range for the box that takes addresses, as a click on it: the driver takes several steps with the box, and keys none. */
  private rangeInBox(run: Run, start: AppWindow, step: Step): Step {
    const { tool, args } = step;
    const cells = tool === "set_value" ? rangeOf(args.value) : undefined;
    if (!cells || !isWithinReach(cells)) return step;
    const windowId = this.windowOf(run, step) ?? start.windowId;
    const memory = this.desk.memory(run);
    const [box] = memory.find(windowId, args);
    if (!box || box !== memory.nameBox(windowId)) return step;
    return { tool: "click", args: { ref: args.value, window_id: windowId } };
  }

  private fieldAfter(
    run: Run,
    { windowId }: AppWindow,
    step: Step,
    field: Field | undefined,
  ): Field | undefined {
    const { tool, args } = step;
    if (tool === "click") {
      const [node] = this.desk.memory(run).find(windowId, args);
      const isField = node?.ref && !node.cell && TAKES_TEXT.test(node.role);
      return isField ? { windowId, ref: node.ref! } : undefined;
    }
    const stays =
      tool === "wait" ||
      (tool === "type" && !/[\t\n]/.test(String(args.text))) ||
      (tool === "press" && !/tab|return|enter|esc/i.test(String(args.key)));
    return stays ? field : undefined;
  }

  /**
   * Names the field for keys that are meant for it where the keyboard is not in it: some apps take a click on a field and
   * leave the keyboard elsewhere. Then the driver moves it there or sends nothing.
   */
  private async aimed(run: Run, window: AppWindow, step: Step, field?: Field): Promise<Step> {
    const { pid, windowId } = window;
    if (!/^(type|press)$/.test(step.tool) || named(step)) return step;
    if (field?.windowId !== windowId) return step;
    const frame = this.desk.memory(run).find(windowId, { ref: field.ref })[0]?.frame;
    const { at, password } = await this.desk.focus({ pid, windowId });
    if (password || !frame || !at || contains(frame, at)) return step;
    return { ...step, args: { ...step.args, ref: field.ref } };
  }

  /** An app has its keyboard in one window, and its menus act on that one too. A menu or a palette has none of its own. */
  private async giveKeyboard(run: Run, window: AppWindow | undefined, step: Step): Promise<void> {
    if (window?.layer !== 0) return;
    const { tool, args } = step;
    const { pid, windowId } = window;
    const [node] = this.desk.memory(run).find(windowId, args);
    const isField =
      node?.cell || TAKES_TEXT.test(node?.role ?? "") || ADDRESS.test(String(args.ref));
    if (/^(type|press|set_value|menu|draw)$/.test(tool) || (tool === "click" && isField)) {
      await this.desk.makeKey({ pid, windowId });
    }
  }

  /**
   * Whether a step goes to a cell while something else in the sheet, such as a chart that is being edited, has the keyboard:
   * that would get the cell's address and all that is typed after it. An app says what has the keyboard as long as that is a
   * cell.
   */
  private async isKeptFromSheet(run: Run, window: AppWindow | undefined, step: Step) {
    if (!window || this.desk.platform !== "darwin") return false;
    const memory = this.desk.memory(run);
    const box = memory.nameBox(window.windowId);
    if (!box) return false;
    const [node] = memory.find(window.windowId, step.args);
    // Keys that name no cell may well be for the chart.
    const isKeys = /^(type|press)$/.test(step.tool) && !named(step);
    const isForCell =
      step.tool === "click" ? node?.cell : step.tool === "set_value" && node === box;
    if (!(isKeys || isForCell)) return false;
    const { password, nowhere } = await this.desk.focus(window);
    if (password !== undefined || (isKeys && !nowhere)) return false;
    // In a new sheet nothing has the keyboard, and keys are lost, until its window is told once more that it is the key one.
    // Nor does a new chart let go of the keyboard before.
    const { pid, windowId } = window;
    await this.desk.checkKeyboard(window);
    await this.desk.makeKey({ pid, windowId, again: true });
    const isFree = async () => (await this.desk.focus(window)).password !== undefined;
    if ((await this.soon(run, isFree)) || isKeys) return false;
    return !(
      (await this.leaveObject(run, window, box)) && (await this.soon(run, isFree, LEAVE_MS))
    );
  }

  /** Whether an app gets there in the time it may take to say so. */
  private async soon(run: Run, isSo: () => Promise<boolean>, ms = SETTLE_MS): Promise<boolean> {
    for (const until = this.desk.now() + ms; !(await isSo()); await pause(50, run.signal)) {
      if (this.desk.now() >= until) return false;
    }
    return true;
  }

  /**
   * Leaves the chart that is being edited in a sheet, without a click, which would need the front. F6 goes from the chart to
   * one toolbar after another, the address box among them. An address that is entered there takes the keyboard to the sheet,
   * and there Escape closes the chart.
   */
  private async leaveObject(run: Run, window: AppWindow, { frame, value }: Node): Promise<boolean> {
    const { desk } = this;
    const { pen } = desk;
    if (!pen || !frame) return false;
    const press = async (...keys: KeyPress[]) => {
      await desk.usePen(run, window, (signal) =>
        pen.press(window.windowId, { keys }, signal, window.pid),
      );
      await pause(FOCUS_MS, run.signal);
    };
    const key = (key: string, ...modifiers: string[]): KeyPress => ({ key, modifiers });
    const isInBox = async () => {
      const { at } = await desk.focus(window);
      return at !== undefined && contains(frame, at);
    };
    try {
      for (let bars = 0; !(await isInBox()); bars++) {
        if (bars === MOST_BARS) return false;
        await press(key("f6"));
      }
      const address = value !== undefined && ADDRESS.test(value) ? value : "A1";
      await press(key("a", "cmd"), ...[...address].map((letter) => key(letter)), key("return"));
      await press(key("escape"));
      return true;
    } catch (error) {
      if (error instanceof PenError) return false;
      throw error;
    }
  }

  /**
   * Keys for a field of an app that does not say what has its keyboard: a click on the field, and then the keys. The driver
   * would type nothing there, and take a shortcut for a menu command. Not so beside a password field, as nobody could tell
   * which of the two gets the keys.
   */
  private async clicked(
    run: Run,
    window: AppWindow | undefined,
    { tool, args }: Step,
    field: Field | undefined,
  ): Promise<Step[] | undefined> {
    if (window?.layer !== 0 || !/^(type|press)$/.test(tool) || !named({ tool, args }))
      return undefined;
    const memory = this.desk.memory(run);
    const [node] = memory.find(window.windowId, args);
    if (!node?.ref || node.cell || !TAKES_TEXT.test(node.role)) return undefined;
    if (!memory.token(window.windowId, node, true)) return undefined;
    if (memory.hasPassword(window.windowId) || !(await this.isSilent(window))) return undefined;
    const { ref: _ref, name: _name, role: _role, ...keys } = args;
    const isThere = field?.windowId === window.windowId && field.ref === node.ref;
    const click: Step = { tool: "click", args: { ref: node.ref } };
    return [...(isThere ? [] : [click]), { tool, args: keys }];
  }

  /** Another way to do what a step could not, where nothing has happened yet. */
  private instead(
    run: Run,
    window: AppWindow | undefined,
    { tool, args }: Step,
    failure: Failure,
    field: Field | undefined,
  ): Step[] | undefined {
    if (!window) return undefined;
    const memory = this.desk.memory(run);
    const [node] = memory.find(window.windowId, args);
    const isUnset = isIgnored(failure) || isAddressRefused(failure);
    const isField = node !== undefined && TAKES_TEXT.test(node.role);
    if (tool === "type" && isField && isTakenForHidden(failure) && window.isShown) {
      return [
        { tool: "click", args: { ref: node.ref } },
        { tool, args: { text: args.text } },
      ];
    }
    if (tool === "set_value" && isField && isUnset) {
      const all = this.desk.platform === "darwin" ? "cmd+a" : "ctrl+a";
      const cell = rangeOf(args.value)?.first ?? args.value;
      const isNameBox = this.nameBox(run, window, cell) === node.ref;
      // Each names the field: where the keyboard does not go there, nothing is sent to what has it instead.
      const { ref } = node;
      const value = String(args.value);
      return [
        { tool: "click", args: { ref } },
        { tool: "press", args: { ref, key: all } },
        value.length === 0
          ? { tool: "press", args: { ref, key: "backspace" } }
          : { tool: "type", args: { ref, text: value } },
        ...(isNameBox ? [{ tool: "press", args: { ref, key: "return" } } as const] : []),
      ];
    }
    if (tool === "menu") {
      const path = args.path as string[];
      const { at = -1, items = [] } = menuItems(failure) ?? {};
      if (at < 0 || at >= path.length) return undefined;
      const item = items.find((other) => other !== path[at] && plain(other) === plain(path[at]));
      return item === undefined
        ? undefined
        : [{ tool, args: { ...args, path: path.with(at, item) } }];
    }
    const box = (failure.code === NOT_THERE || isUnset) && this.nameBox(run, window, args.ref);
    if (box && tool === "click")
      return [{ tool: "set_value", args: { ref: box, value: args.ref } }];
    const isInField = field?.windowId === window.windowId;
    if (tool === "type" && isInField && !named({ tool, args }) && isUntyped(failure)) {
      return [{ tool, args: { ...args, ref: field.ref } }];
    }
    return undefined;
  }

  /** What went wrong, in words an agent can act on. */
  reason(failure: Failure, window: AppWindow | undefined): string {
    const { code, message } = failure;
    const busy = busyWindow(message);
    if (busy !== undefined && busy !== window?.windowId) {
      return `window ${busy} of the app has its keyboard: finish or close that one first`;
    }
    if (isElsewhere(failure)) return KEPT;
    const others = (window ? this.desk.windows.ofApp(window) : [])
      .map(({ windowId }) => windowId)
      .filter((windowId) => windowId !== window?.windowId);
    return code === NOT_THERE && others.length > 0
      ? `${message}; the app also has window ${others.join(", ")}`
      : tidy(message);
  }

  private async perform(
    run: Run,
    window: AppWindow,
    step: Step,
    { last, still, latest, byHand, markUnverified }: Circumstances,
  ): Promise<{ failure?: Failure | undefined; foreground: boolean }> {
    const { desk } = this;
    const done = (failure?: Failure, foreground = false) => ({ failure, foreground });
    if (step.tool === "wait") return done(await this.wait(run, latest, step.args));
    // The step before may have changed the window's size, and then the pixels of its picture mean nothing. But one that has
    // been closed and opened again since the step began is another window.
    const now = () => {
      const current = desk.windows.known(window.windowId);
      const isIt = current?.windowId === window.windowId && current.pid === window.pid;
      if (!isIt) throw new WindowGone(window);
      const target = { ...current, closings: window.closings };
      desk.checkStillOpen(target);
      return target;
    };
    if (step.tool === "draw") {
      if (!(await still())) return done(MOVED);
      return done(await this.canvas.draw(run, now(), step.args));
    }
    const missing = await this.locate(run, now(), step);
    if (missing) return done(missing);

    const message = await this.message(run, now(), step);
    const seen = await desk.show(run, now(), message);
    if (!(await still())) return done(MOVED);
    const current = now();
    const isBlind = () => !desk.memory(run).shot(current.windowId, current.bounds);
    if (byPixel(step) && isBlind()) return done(NO_SCREENSHOT);
    const watch = seen ? this.accompany(run, current, message, step) : undefined;
    const stepHow = markUnverified ? { last, byHand, markUnverified } : { last, byHand };
    try {
      // Never bypass password checks before routing unqualified keyboard steps to app bridges.
      if ((isKritaWindow(current) || isCalcWindow(current)) && !isBridgeRef(step.args.ref)) {
        const pw = await this.typesPassword(run, current, step);
        if (pw.blocked) return done({ code: PASSWORD_FIELD, message: PASSWORD_ADVICE });
      }
      const bridged = await tryBridgeStep(current, step.tool, step.args, run.signal);
      if (bridged) return done(bridged.failure);
      const failure = await this.send(run, current, step, stepHow);
      if (!failure || !(isElsewhere(failure) || needsForeground(failure))) return done(failure);
      if (!desk.canForeground || step.tool === "menu") return done(failure);
      const isPixelClick =
        needsForeground(failure) &&
        !isElsewhere(failure) &&
        byPixel(step) &&
        !named(step) &&
        /^(click|double_click|right_click)$/.test(step.tool);
      const inFront = async () => {
        // Real clicks are coming: none may land on the bar.
        desk.overlay.interactive(false);
        try {
          const targetNow = now();
          const memory = desk.memory(run);
          const pixelPoint = byPixel(step)
            ? memory.toPoint(targetNow.windowId, step.args.x, step.args.y, targetNow.bounds)
            : undefined;
          const dropPoint =
            step.tool === "drag"
              ? memory.toPoint(targetNow.windowId, step.args.to_x, step.args.to_y, targetNow.bounds)
              : undefined;
          if (step.tool === "drag" && !dropPoint) return NO_SCREENSHOT;
          const checkPoints = [pixelPoint, dropPoint].filter(
            (pt): pt is WindowPoint => pt !== undefined,
          );
          // For pixel clicks where native coverAt proves no higher-layer or same-app window covers the point,
          // let cua-driver's direct foreground delivery activate and click in one operation (~240 ms vs ~1.4 s).
          if (isPixelClick && pixelPoint && desk.coverAt) {
            const clear = await desk.coverAt(
              { pid: targetNow.pid, windowId: targetNow.windowId, at: pixelPoint },
              run.signal,
            );
            if (clear) {
              const direct = await this.send(run, now(), step, {
                last,
                inForeground: true,
                directForeground: true,
                ...(markUnverified ? { markUnverified } : {}),
              });
              if (!direct) return undefined;
              // Never replay if the click may already have been delivered before restore confirmation failed.
              if (/did not confirm the prior foreground window/i.test(direct.message)) {
                return direct;
              }
              if (!/exact target window did not become focused/i.test(direct.message)) {
                return direct;
              }
              // Nothing was sent; fall back once to explicit raise.
            }
          }
          if (!(await desk.raise(run, now(), checkPoints))) return COVERED;
          return await this.send(run, now(), step, {
            last,
            inForeground: true,
            ...(markUnverified ? { markUnverified } : {}),
          });
        } finally {
          desk.overlay.interactive(true);
        }
      };
      const again = await desk.inForeground(run, window, inFront).catch((error: unknown) => {
        throw error instanceof UserActiveError && byPixel(step)
          ? new UserActiveError(NO_PIXELS)
          : error;
      });
      return done(again, true);
    } finally {
      watch?.();
      desk.bump(window.windowId);
    }
  }

  /** Finds what a step names, if anything, in a new read if need be. Returns why it is not to be found. */
  private async locate(run: Run, window: AppWindow, step: Step): Promise<Failure | undefined> {
    if (!named(step)) return undefined;
    const { args } = step;
    if (isBridgeRef(args.ref)) return undefined;
    if (step.tool === "click" && typeof args.ref === "string" && ADDRESS.test(args.ref)) {
      // Allow cell-address clicks to pass through to an active Calc bridge even when UIA omits grid cells.
      if (
        /\b(soffice|scalc|libreoffice)\b/i.test(window.name) ||
        /LibreOffice Calc/i.test(window.title)
      ) {
        return undefined;
      }
    }
    const memory = this.desk.memory(run);
    const find = () => memory.find(window.windowId, args);
    const isCurrent = memory.isCurrent(window.windowId, this.desk.drivers.generation);
    if (!isCurrent) await this.reader.refresh(run, window);
    // Something that had a ref and is gone does not come back with the same one. And a cell that is not in sight does not appear
    // by itself, but there is another way to it.
    const isHopeless = IS_REF.test(String(args.ref)) || this.nameBox(run, window, args.ref);
    let found = find();
    for (const until = this.desk.now() + APPEAR_MS; found.length === 0 && !isHopeless;) {
      await this.reader.refresh(run, window);
      found = find();
      if (this.desk.now() >= until) break;
      if (found.length === 0) await pause(150, run.signal);
    }
    if (found.length === 1) return undefined;
    if (found.length > 1) {
      const refs = found.slice(0, 6).map(({ ref }) => ref);
      return {
        code: "",
        message: `${found.length} things fit, give one's ref: ${refs.join(", ")}`,
      };
    }
    const what = [args.ref, args.role, args.name && JSON.stringify(args.name)].filter(Boolean);
    return { code: NOT_THERE, message: `${what.join(" ")} is not in window ${window.windowId}` };
  }

  /** Where the address of a cell can be typed to get to it. */
  private nameBox(run: Run, { windowId }: AppWindow, cell: unknown): string | undefined {
    if (typeof cell !== "string" || !ADDRESS.test(cell)) return undefined;
    return this.desk.memory(run).nameBox(windowId)?.ref;
  }

  private async send(
    run: Run,
    window: AppWindow,
    step: Step,
    how: How,
    isRetry = false,
  ): Promise<Failure | undefined> {
    const { desk } = this;
    const pw = await this.typesPassword(run, window, step);
    if (pw.blocked) {
      return { code: PASSWORD_FIELD, message: PASSWORD_ADVICE };
    }
    if (desk.platform === "linux" && (step.tool === "press" || usesKeyboard(step))) {
      const memory = desk.memory(run);
      const [node] = memory.find(window.windowId, step.args);
      // A press can reach the system focus even when its ref names another control.
      const targeted = (step.tool === "type" || step.tool === "set_value") && named(step);
      const field =
        node !== undefined &&
        /^(text(field|box|area)?|entry)$/.test(node.role) &&
        !!memory.token(window.windowId, node, step.tool === "type");
      if ((targeted && !field) || !(await linuxInputSafe(window.pid, run.signal, targeted))) {
        return {
          code: PASSWORD_FIELD,
          message:
            "Cannot verify a writable field. Use one window with an editable text field, or let the user type.",
        };
      }
    }
    const byHand = await this.byHand(run, window, step, how.byHand, pw.focus);
    if (byHand) {
      try {
        await desk.usePen(run, window, byHand);
      } catch (error) {
        if (!(error instanceof PenError)) throw error;
        // The driver finds its way to more dialogs that belong to another process.
        if (error.code !== "elsewhere") return { code: "", message: error.message };
        return this.byDriver(run, window, step, how, isRetry);
      }
      if (how.last) await pause(SETTLE_MS, run.signal);
      return undefined;
    }
    return this.byDriver(run, window, step, how, isRetry);
  }

  private async byDriver(
    run: Run,
    window: AppWindow,
    step: Step,
    how: How,
    isRetry: boolean,
  ): Promise<Failure | undefined> {
    const { desk } = this;
    const { inForeground, directForeground } = how;
    if (step.tool === "menu") {
      // Foreground menu commands can outlast the native keyboard hold.
      const args = { path: step.args.path, delivery_mode: "background" };
      return failureOf(await desk.drive(run, "invoke_menu", args, window));
    }
    const memory = desk.memory(run);
    const [node] = memory.find(window.windowId, step.args);
    if (
      named(step) &&
      /^(type|press|set_value)$/.test(step.tool) &&
      (!node || !memory.token(window.windowId, node, step.tool !== "set_value"))
    ) {
      return {
        code: "stale_observation",
        message: "the target element has no live token: observe the window first",
      };
    }
    const result = await desk.drive(
      run,
      "run_steps",
      {
        steps: this.driverSteps(run, window, step, how.last, directForeground === true),
        ...(inForeground && !directForeground ? { foreground_fallback: true } : {}),
      },
      window,
    );
    const failure =
      failureOf(result) ?? (step.tool === "click" && node?.cell ? missOf(result) : undefined);
    if (!failure) {
      if (isUnverified(result)) how.markUnverified?.();
      return undefined;
    }
    if (step.tool === "type" && isShort(failure)) {
      const before = desk.memory(run).outline(window.windowId);
      const after = await this.reader.refresh(run, window);
      if (hasNew(before, after, String(step.args.text))) return undefined;
    }
    if (isRetry) return failure;
    if (step.tool === "type" && !named(step) && isTakenForHidden(failure) && window.isShown) {
      return this.send(run, window, step, { ...how, byHand: true }, true);
    }
    // In front the driver says it did, and no menu opens.
    if (step.tool === "right_click" && named(step) && needsForeground(failure)) {
      return this.send(run, window, step, { ...how, byHand: true }, true);
    }
    if (node && isOutside(failure)) {
      return (await this.reveal(run, window, step))
        ? this.send(run, window, step, how, true)
        : (this.hidden(window, node) ?? failure);
    }
    if (!isStale(failure)) return failure;
    // The driver has read the window since. The refs outlast that, if what they mean is still there.
    await this.reader.refresh(run, window);
    return (
      (await this.locate(run, window, step)) ?? (await this.send(run, window, step, how, true))
    );
  }

  /** Scrolls the list that something is in until it can be seen. A long way off, the agent has to know where it goes. */
  private async reveal(run: Run, window: AppWindow, step: Step): Promise<boolean> {
    const { windowId, bounds } = window;
    const memory = this.desk.memory(run);
    for (let tries = 0; tries < MOST_SCROLLS; tries++) {
      const outline = await this.reader.refresh(run, window);
      const [node] = memory.find(windowId, step.args);
      if (!node) return false;
      if (middleOf(node.frame, bounds)) return true;
      const around = listAround(outline, (other) => other === node, bounds);
      if (!around) return false;
      const { list, direction } = around;
      // Less than a page, or it could be passed over.
      const amount = Math.max(1, Math.floor((list.frame!.height * 0.6) / NOTCH));
      const args = { ref: list.ref, direction, amount };
      const how = { last: true };
      if (await this.byDriver(run, window, { tool: "scroll", args }, how, true)) return false;
    }
    await this.reader.refresh(run, window);
    const [node] = memory.find(windowId, step.args);
    return middleOf(node?.frame, bounds) !== undefined;
  }

  private hidden({ bounds }: AppWindow, { frame, label }: Node): Failure | undefined {
    if (!bounds || middleOf(frame, bounds)) return undefined;
    return { code: "", message: `${JSON.stringify(label)} is out of sight: scroll to it first` };
  }

  /** Whether an app never says what has its keyboard. The driver then cannot check what it types, and types nothing. */
  private async isSilent(window: AppWindow): Promise<boolean> {
    if (!this.desk.pen || this.desk.pen.capabilities?.press === false) return false;
    await this.desk.focus(window);
    return !this.desk.telling.has(window.pid);
  }

  /**
   * How Vixi does a step itself, if it does. Keys, because the driver takes a third of a second for each and turns shortcuts
   * into menu commands, which act on something else than the field with the keyboard. Typing, where the driver cannot check
   * it. And clicks on the picture, because the driver loses them where another window covers the place, says nothing of it,
   * and makes two of three. It keeps those on a button, which it presses without a mouse, and those that hold Shift: from
   * behind, text and lists take them for a click without it, and select nothing up to there.
   */
  private async byHand(
    run: Run,
    window: AppWindow,
    step: Step,
    must = false,
    recentFocus?: Focus,
  ): Promise<((signal: AbortSignal) => Promise<void>) | undefined> {
    const { desk } = this;
    const { pen } = desk;
    const { tool, args } = step;
    if (!pen || !/^(hover|click|double_click|right_click|type|press)$/.test(tool)) return undefined;
    const isClickTool = /^(hover|click|double_click|right_click)$/.test(tool);
    if (isClickTool && pen.capabilities?.click === false) return undefined;
    if (!isClickTool && pen.capabilities?.press === false) return undefined;
    const memory = desk.memory(run);
    const { windowId } = window;
    const at = memory.toPoint(windowId, args.x, args.y, window.bounds);
    const click = (at: WindowPoint, count: Click["count"], isRight = false) => {
      const modifiers = (args.modifiers ?? []) as string[];
      return (signal: AbortSignal) =>
        pen.click(windowId, { at, count, isRight, modifiers }, signal, window.pid);
    };
    if (tool === "hover") return at && click(at, 0);
    if (named(step)) {
      const [node] = memory.find(windowId, args);
      const isInText = must && tool === "right_click" && node && TAKES_TEXT.test(node.role);
      const middle = isInText && middleOf(node.frame, window.bounds);
      return middle ? click(middle, 1, true) : undefined;
    }
    const outline = memory.outline(windowId) ?? (await this.reader.refresh(run, window));
    if (!isBlank(outline)) {
      if (window.layer !== 0) return undefined;
      const isSheet = ONLY_IN_FRONT.test(window.appId) || memory.nameBox(windowId) !== undefined;
      const isMany = tool === "double_click" || (num(args.count) ?? 1) > 1;
      const isDriverClick = (at: WindowPoint) =>
        isSheet || (!isMany && (holdsShift(args) || (!must && isPressedAt(outline, at))));
      if (at && isDriverClick(at)) return undefined;
      const isForDriver = async () => {
        const focus = recentFocus ?? (await desk.focus(window));
        return desk.telling.has(window.pid) && !focus.fileDialog;
      };
      if (tool === "type" && !must && (await isForDriver())) return undefined;
    }
    const count = tool === "double_click" ? 2 : ((args.count ?? 1) as Click["count"]);
    if (at) return click(at, count, tool === "right_click");
    // Never fall through to key presses for click tools if pixel-to-point mapping returned undefined.
    if (tool !== "type" && tool !== "press") return undefined;
    const [key = "", ...held] = keysOf(String(args.key)).reverse();
    const press: KeyPress[] =
      tool === "type"
        ? [...String(args.text)].map((key) => ({ key, modifiers: [] }))
        : Array(num(args.times) ?? 1).fill({
            key: held.length > 0 ? key.toLowerCase() : key,
            modifiers: held.reverse(),
          });
    return (signal) =>
      pen.press(windowId, { keys: press, mouse: memory.mouse(windowId) }, signal, window.pid);
  }

  /** A step in the driver's words. */
  private driverSteps(
    run: Run,
    { windowId }: AppWindow,
    { tool, args }: Step,
    last: boolean,
    directForeground = false,
  ) {
    const memory = this.desk.memory(run);
    const node = memory.find(windowId, args)[0];
    const token = node && memory.token(windowId, node, tool !== "set_value");
    const { ref, name, role, window_id, modifiers, ...rest } = args;
    const where: Args = token ? { element_token: token } : {};
    const held = modifiers === undefined ? {} : { modifier: modifiers };
    // The driver waits about 300 ms after a step for the window to settle. Between steps the next one looks for itself.
    const settles = last || this.desk.platform !== "darwin";
    const one = (name: string, more: Args, waits = settles) => ({
      tool: name,
      args: {
        ...more,
        ...(directForeground ? { delivery_mode: "foreground" } : {}),
        ...(waits || name === "move_cursor" ? {} : { post_action_wait: "none" }),
      },
    });
    switch (tool) {
      case "type":
        return [one("type_text", { ...where, ...rest })];
      case "press": {
        const keys = keysOf(String(args.key));
        const press = keys.length > 1 ? { keys } : { key: keys[0] };
        const times = num(args.times) ?? 1;
        return Array.from({ length: times }, (_, i) =>
          one(
            keys.length > 1 ? "hotkey" : "press_key",
            { ...where, ...press },
            settles && i === times - 1,
          ),
        );
      }
      case "drag": {
        const { x: from_x, y: from_y, duration_ms = DRAG_MS, ...ends } = rest;
        return [one("drag", { from_x, from_y, ...ends, ...held, duration_ms })];
      }
      case "hover":
        return [one("move_cursor", rest)];
      default: {
        // The driver clicks on a cell by giving it the keyboard, which leaves a range that was selected as it is.
        const isPlain =
          tool === "click" && node?.cell && Object.keys({ ...rest, ...held }).length === 0;
        const box = isPlain ? memory.nameBox(windowId) : undefined;
        return box
          ? [one("set_value", { element_token: memory.token(windowId, box), value: node!.label })]
          : [one(tool, { ...where, ...rest, ...held })];
      }
    }
  }

  /** Waits for a time, or until some text is in the window or gone from it. */
  private async wait(
    run: Run,
    latest: Circumstances["latest"],
    args: Args,
  ): Promise<Failure | undefined> {
    const wanted = (args.text ?? args.gone) as string | undefined;
    if (wanted === undefined) {
      await pause(num(args.ms) ?? 1000, run.signal);
      return undefined;
    }
    const { desk } = this;
    const part = wanted.toLowerCase();
    for (const until = desk.now() + (num(args.timeout_ms) ?? WAIT_MS); ;) {
      const window = await latest();
      if (!window) return GONE;
      desk.pointer.follow(run, window.windowId, { action: "move", label: desk.words.working });
      const { title, nodes } = await this.reader.refresh(run, window);
      const texts = [title, ...[...everyNode(nodes)].map((n) => `${n.label} ${n.value ?? ""}`)];
      const there = texts.some((text) => text.toLowerCase().includes(part));
      if (there === (args.gone === undefined)) return undefined;
      if (desk.now() >= until) {
        const what = args.gone === undefined ? "did not appear" : "is still there";
        return { code: "", message: `${JSON.stringify(wanted)} ${what} in time` };
      }
      await pause(200, run.signal);
    }
  }

  // What the user sees

  /**
   * What the cursor shows for a step, and where: at what the step names, or else at what has the keyboard. In a text area it
   * is the insertion point. When the app does not say what has the keyboard, it is probably where the last click went.
   */
  private async message(run: Run, window: AppWindow, step: Step): Promise<CursorMessage> {
    const { pid, windowId, bounds } = window;
    const { tool, args } = step;
    const memory = this.desk.memory(run);
    const [node] = memory.find(windowId, args);
    const { at: named, to, last } = memory.target(windowId, tool, args, bounds);
    const area = tool === "type" && node?.role === "textarea" ? node.frame : undefined;
    const asks =
      (tool === "type" || tool === "press") && !memory.isBlankWindow(window) && (!named || area);
    const focus = asks ? (await this.desk.focus({ pid, windowId })).at : undefined;
    const at = named && !(area && focus && contains(area, focus)) ? named : (focus ?? last);
    return {
      ...describeStep(tool, args, node, this.desk.words),
      ...(at ? { at } : {}),
      ...(to ? { to } : {}),
      ...(tool === "drag" ? { ms: num(args.duration_ms) ?? DRAG_MS } : {}),
    };
  }

  /**
   * Keeps the cursor true while a step runs: along with text that fills one cell or field after another, and otherwise
   * "Still working…" after a while. Returns what ends it.
   */
  private accompany(
    run: Run,
    { pid, windowId }: AppWindow,
    message: CursorMessage,
    { args }: Step,
  ) {
    const { pointer, focus } = this.desk;
    if (!/[\t\n]./s.test(String(args.text ?? ""))) return pointer.stillWorking(run, windowId);
    let { at } = message;
    const ended = new AbortController();
    const follow = async () => {
      for (let quiet = 1; ; quiet++) {
        await pause(FOLLOW_MS, ended.signal);
        const now = (await focus({ pid, windowId })).at ?? at;
        if (ended.signal.aborted || !now) return;
        // Said again now and then, or the cursor would go back to rest.
        if (now.x === at?.x && now.y === at.y && quiet * FOLLOW_MS < 400) continue;
        pointer.follow(run, windowId, { ...message, at: (at = now) });
        quiet = 0;
      }
    };
    follow().catch(() => undefined);
    return () => ended.abort();
  }

  // Passwords

  /**
   * Whether a step would type, or paste, into a password field. Asked as the step is about to run: a click, a Tab or the page
   * itself may have moved the keyboard since the agent last looked.
   */
  private async typesPassword(
    run: Run,
    window: AppWindow,
    step: Step,
  ): Promise<{ readonly blocked: boolean; readonly focus?: Focus }> {
    const { pid, windowId } = window;
    if (!usesKeyboard(step)) return { blocked: false };
    const memory = this.desk.memory(run);
    const [node] = memory.find(windowId, step.args);
    if (node?.password) return { blocked: true };
    if (step.tool === "set_value") return { blocked: false };
    let recentFocus: Focus | undefined;
    if (spansFields(step)) {
      // From a cell a Tab goes to the next one — only when focus is verified not to be a password field.
      if (!named(step)) {
        recentFocus = await this.desk.focus({ pid, windowId });
        if (recentFocus.password === true) return { blocked: true, focus: recentFocus };
        if (recentFocus.password === false && recentFocus.cell) {
          return { blocked: false, focus: recentFocus };
        }
      }
    } else {
      // The driver moves the keyboard to a named field only when it has a live element_token.
      if (node && TAKES_TEXT.test(node.role) && memory.token(windowId, node, true)) {
        return { blocked: false };
      }
      recentFocus = await this.desk.focus({ pid, windowId });
      const { password, fileDialog, at } = recentFocus;
      if (password !== undefined || fileDialog) {
        return {
          blocked: Boolean(password || memory.isPasswordAt(windowId, at)),
          focus: recentFocus,
        };
      }
    }
    // Then a password field anywhere in the window is one too many. Vixi's own session: a read ends the agent's tokens.
    const metaPromise =
      this.desk.platform === "darwin" && this.desk.windowState
        ? this.desk
            .windowState({ pid: window.pid, windowId: window.windowId }, run.signal)
            .catch((error: unknown) => {
              if (run.signal.aborted || isAbortError(error)) throw error;
              return undefined;
            })
        : Promise.resolve(undefined);
    const [look, probe] = await Promise.all([
      this.desk.system(
        "get_window_state",
        {
          ...windowArgs(window),
          include_screenshot: false,
          tree_format: "elements",
          max_elements: 2000,
        },
        { signal: run.signal },
      ),
      metaPromise,
    ]);
    run.signal.throwIfAborted();
    if (isGone(look)) throw new WindowGone(window);
    if (look.isError) throw new Refused(fail("driver_error", look.text));
    if (isUnread(look)) {
      throw new Refused(fail("driver_error", "the window cannot be read now: observe it first"));
    }
    await checkReadable(this.desk, window, look, run.signal, false, probe);
    if (look.data.elements_truncated === true || look.data.truncated === true) {
      return { blocked: true, ...(recentFocus ? { focus: recentFocus } : {}) };
    }
    return {
      blocked: ((look.data.elements ?? []) as RawElement[]).some(isPasswordField),
      ...(recentFocus ? { focus: recentFocus } : {}),
    };
  }
}
