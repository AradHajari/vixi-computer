// A window as an agent reads it: a short line for each thing it can use or read, with a ref that stays the same for as long
// as the thing is there. Built from the driver's list of elements and never from its text, where the content of a window
// could pose as more rows.
import type { Named } from "./labels.ts";
import type { WindowPoint } from "./overlay.ts";
import { isPasswordField, type RawElement } from "./passwords.ts";
import { redactSecrets } from "./redact.ts";

type Json = Readonly<Record<string, unknown>>;

export interface Size {
  readonly width: number;
  readonly height: number;
}

export interface Rect extends Size {
  readonly x: number;
  readonly y: number;
}

export interface Node extends Named {
  /** What an agent calls it: "e12", or a spreadsheet cell's own address. Plain text has none. */
  ref?: string;
  /** Its row in the driver's read. Plain text has none. */
  readonly row?: number;
  /** The row of the text field in it, when it is a box around one: that is what takes a click and the keyboard. */
  readonly field?: number;
  /** The developer's name for it, which does not change with the language or the content. */
  readonly id: string;
  readonly value?: string;
  readonly notes: ReadonlyArray<string>;
  /** In the window's own points. Not everything has a place. */
  readonly frame?: Rect;
  readonly cell?: boolean;
  /** It is in a web page. */
  readonly web?: boolean;
  readonly children: ReadonlyArray<Node>;
}

export interface Outline {
  readonly title: string;
  /** Menus of the app, all of them closed. */
  readonly menus: ReadonlyArray<string>;
  readonly nodes: ReadonlyArray<Node>;
  /** The window has more than was read. */
  readonly partial: boolean;
}

const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

export function parseRect(raw: unknown): Rect | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const r = raw as Json;
  const width = r.width ?? r.w;
  const height = r.height ?? r.h;
  if (!finite(r.x) || !finite(r.y) || !finite(width) || !finite(height)) return undefined;
  return width > 1 && height > 1 ? { x: r.x, y: r.y, width, height } : undefined;
}

export const contains = ({ x, y, width, height }: Rect, at: WindowPoint) =>
  at.x >= x && at.y >= y && at.x <= x + width && at.y <= y + height;

/** The middle of the part that is in the window: a long text goes on below it. */
export function middleOf(frame: Rect | undefined, window: Rect | undefined) {
  if (!frame || !window) return undefined;
  const [left, top] = [Math.max(frame.x, 0), Math.max(frame.y, 0)];
  const right = Math.min(frame.x + frame.width, window.width);
  const bottom = Math.min(frame.y + frame.height, window.height);
  return right > left && bottom > top
    ? { x: (left + right) / 2, y: (top + bottom) / 2 }
    : undefined;
}

const SCROLLS = /^(outline|list|table|scrollarea|collection)$/;

/** The list something is scrolled out of sight in, and which way it is from there. */
export function listAround(
  { nodes }: Outline,
  isWanted: (node: Node) => boolean,
  window: Rect | undefined,
): { list: Node; direction: "up" | "down" } | undefined {
  const isSeen = (node: Node) => middleOf(node.frame, window) !== undefined;
  for (const list of [...everyNode(nodes)].toReversed()) {
    if (!list.ref || !SCROLLS.test(list.role) || !isSeen(list)) continue;
    const inside = [...everyNode(list.children)];
    const at = inside.findIndex(isWanted);
    if (at < 0) continue;
    const seen = inside.findIndex((node) => node.ref !== undefined && isSeen(node));
    return isSeen(inside[at]!) ? undefined : { list, direction: at < seen ? "up" : "down" };
  }
  return undefined;
}

/** "AXTextField" and "text field" are the same role to an agent. */
export const plainRole = (role: string) => role.toLowerCase().replace(/^ax|[\s_-]/g, "");

// Reading the driver's list

/** Only there to hold other things. Without a name they are left out, and what they hold takes their place. */
const HOLDERS =
  /^(window|sheet|dialog|drawer|popover|group|pane|custom|scrollarea|splitgroup|row|cell|column|list|outline|table|grid|layoutarea|layoutitem|toolbar|tabgroup|radiogroup|webarea|browser|section|unknown|genericelement)$/;
/** What can be pressed. */
const BUTTON = /^(checkbox|radiobutton|switch|menuitem|menubutton|splitbutton|button)$/;
/** What the driver presses without a mouse, and finds by itself at a point. */
const PRESSED =
  /^(checkbox|radiobutton|switch|menuitem|menubutton|splitbutton|button|popupbutton|link|hyperlink|disclosuretriangle)$/;
/** What holds a choice of texts, whether it is open or not. */
const CHOICE = /^(combobox|popupbutton)$/;
const CHOICES = 20;
/** What a form has a caption for. */
const FIELD =
  /^(text(field|area|box)|edit|entry|searchfield|combobox|popupbutton|slider|incrementor|spinner|datefield)$/;
/** How far from its field a caption is at most. */
const CAPTION_GAP = 24;
const FURNITURE = /^(scrollbar|thumb|valueindicator|splitter|growarea|ruler|rulermarker|matte)$/;
/** What is worth reading without being of any use to a mouse. */
const READABLE = /^(text|heading|page|image|progressindicator|busyindicator)$/;
/** An agent has the scroll step, the menus and the shortcuts for these. */
const FRAME_BUTTONS = /^AX(Minimize|FullScreen|Zoom)Button$/;
/** How far down it goes at most, with a toolbar in it. */
const TITLE_BAR = 52;
export const ADDRESS = /^[A-Z]{1,3}[1-9]\d{0,6}$/;
const isAddress = (label: string) => ADDRESS.test(label);
/** Fewer than this is a field that happens to be called "A1". */
const SHEET_CELLS = 4;

/** Without secrets from the start: nothing is searched, compared or cut that the agent may not see. */
const told = (value: unknown) => (typeof value === "string" ? redactSecrets(value) : undefined);
const text = (value: unknown) => told(value)?.trim() ?? "";

function nodeOf(raw: RawElement, origin: Rect | undefined, children: Node[]): Node {
  const role = plainRole(String(raw.role ?? "")).replace(/^statictext$/, "text");
  const box = parseRect(raw.frame);
  const value = told(raw.value);
  const named = [raw.label, raw.title, raw.description].map(text).filter(Boolean);
  // Without a name, a field is listed by the text in it, which is no name to call it by.
  const label = named.find((name) => name !== value?.trim()) ?? text(raw.placeholder);
  const row = finite(raw.element_index) ? raw.element_index : undefined;
  const toggles = BUTTON.test(role);
  const isHolder = HOLDERS.test(role);
  // On or off, the level of a heading, or nothing at all. In a spreadsheet it is what the cell says.
  const code =
    role === "heading"
      ? /^\d$/
      : (toggles || role === "popupbutton" || (isHolder && !ADDRESS.test(label))) && /^[01]$/;
  const password = isPasswordField(raw);
  const range = finite(raw.min) && finite(raw.max) && role === "slider";
  const shown = role === "text" ? value || label : value;
  const notes = [
    ...(raw.enabled === false && !isHolder && !READABLE.test(role) ? ["disabled"] : []),
    ...(toggles && value === "1" ? ["on"] : raw.selected === true ? ["selected"] : []),
    ...(range ? [`${raw.min} to ${raw.max}`] : []),
    ...(password ? ["password"] : []),
  ];
  return {
    ...(row === undefined ? {} : { row }),
    role,
    id: text(raw.automation_id),
    label: raw.subrole === "AXCloseButton" ? "close window" : label || text(raw.help),
    ...(password || !shown || (code && code.test(shown)) ? {} : { value: shown }),
    notes,
    password,
    ...(raw.in_web_content === true ? { web: true } : {}),
    ...(box && origin ? { frame: { ...box, x: box.x - origin.x, y: box.y - origin.y } } : {}),
    children,
  };
}

/** Whether something is read before another thing: above it, or left of it on the same line. */
function precedes(a: Rect | undefined, b: Rect | undefined): boolean {
  if (!a || !b) return false;
  const middle = a.y + a.height / 2;
  return middle < b.y || (middle <= b.y + b.height && a.x < b.x);
}

export const isReadOnly = ({ role }: Node) => READABLE.test(role);
const isLeaf = (node: Node) => node.children.length === 0;
const says = ({ label, value }: Node) =>
  [label, value === label ? "" : value].filter(Boolean).join(" ");

/** A row of a table is one line, unless it has something in it to use. */
function rowOf(node: Node, children: ReadonlyArray<Node>): Node[] {
  const [only, ...more] = children;
  if (!only) return node.label ? [{ ...node, children }] : [];
  if (more.length === 0) return [{ ...only, notes: [...new Set([...node.notes, ...only.notes])] }];
  if (children.some((child) => child.cell || !/^(text|cell|image)$/.test(child.role))) {
    return [...children];
  }
  const label = children.map(says).filter(Boolean).join(" · ");
  return [{ ...node, label, children: [] }];
}

/** The text left of a field names it, as in most dialogs, and then needs no line of its own. */
function withCaptions(nodes: Node[]): Node[] {
  const captions = nodes.filter((node) => node.role === "text" && /[:：]$/.test(says(node)));
  if (captions.length === 0) return nodes;
  const captionOf = ({ frame }: Node) =>
    captions.find((caption) => {
      if (!frame || !caption.frame) return false;
      const { x, y, width, height } = caption.frame;
      const gap = frame.x - x - width;
      const middle = y + height / 2;
      return Math.abs(gap) <= CAPTION_GAP && middle > frame.y && middle < frame.y + frame.height;
    });
  const named = nodes.map((node) => {
    const caption = FIELD.test(node.role) && !node.label && captionOf(node);
    if (!caption) return node;
    const label = says(caption);
    const password = node.password || isPasswordField({ role: node.role, label });
    const notes =
      password && !node.notes.includes("password") ? [...node.notes, "password"] : node.notes;
    if (password) {
      const { value: _redacted, ...rest } = node;
      return { ...rest, label, password, notes };
    }
    return { ...node, label, password, notes };
  });
  const names = new Set(named.flatMap(({ role, label }) => (FIELD.test(role) ? label : [])));
  return named.filter((node) => !captions.includes(node) || !names.has(says(node)));
}

/** What is worth a line of a node and of everything in it. */
function worth(node: Node): Node[] {
  if (FURNITURE.test(node.role)) return [];
  let children = node.children.flatMap(worth);
  if (children.filter((child) => ADDRESS.test(child.label)).length >= SHEET_CELLS) {
    children = children.map((child) =>
      ADDRESS.test(child.label) && isLeaf(child) ? { ...child, cell: true } : child,
    );
  }
  if (node.role === "row") return rowOf(node, children);
  if (HOLDERS.test(node.role)) {
    children = withCaptions(children);
    // One that cannot be used is known only by what it holds, and that is listed beside it. The developer's name for it is
    // no name, but for a cell.
    const isNamed = node.label && (node.label !== node.id || node.value || isAddress(node.label));
    if (node.row === undefined || !isNamed) return children;
    if (children.length === 1 && children[0]!.label === node.label) return children;
    const told = (child: Node) =>
      child.row === undefined && (child.role === "image" || says(child) === node.label);
    return [{ ...node, children: children.filter((child) => !told(child)) }];
  }
  if (node.row === undefined && !READABLE.test(node.role)) return children;
  const inner = children.filter((child) => child.row === undefined).map(says);
  const label = node.label || (node.value ? "" : inner.filter(Boolean).join(" "));
  if (!label && !node.value) {
    // Nobody can say which one they mean if it is nowhere either.
    if (node.row === undefined || node.role === "text" || !node.frame?.width) return children;
  }
  if (CHOICE.test(node.role)) {
    const choices = children.filter((child) => /^(text|menuitem)$/.test(child.role)).map(says);
    if (choices.length > 1) {
      const more = choices.length > CHOICES ? [`and ${choices.length - CHOICES} more`] : [];
      const some = choices.slice(0, CHOICES).map((choice) => JSON.stringify(choice.slice(0, 60)));
      const notes = [...node.notes, `one of ${[...some, ...more].join(", ")}`];
      return [{ ...node, label: label.slice(0, 400), notes, children: [] }];
    }
  }
  // The text field inside a combo box is the combo box. An open menu is not, though it may have the same name.
  // Never strip password semantics when folding a child text/edit control into its parent.
  const own = (child: Node) =>
    child.row !== undefined && (says(child) !== says({ ...node, label }) || !isLeaf(child));
  const fieldChild = children.find(
    (child) => /^(?:text(?:field|area|box)?|edit)$/.test(child.role) && !own(child),
  );
  const field = fieldChild?.row;
  const isPassword = node.password === true || fieldChild?.password === true;
  const notes =
    isPassword && !node.notes.includes("password") ? [...node.notes, "password"] : node.notes;
  const { value: _dropped, ...base } = node;
  return [
    {
      ...(isPassword ? base : node),
      ...(field === undefined ? {} : { field }),
      ...(isPassword ? { password: true } : {}),
      notes,
      label: label.slice(0, 400),
      children: children.filter(own),
    },
  ];
}

/** A window the app draws all by itself: there is nothing to read in it, only to look at. */
export const isBlank = ({ nodes }: Outline) =>
  nodes.every(({ label, children }) => label === "close window" && children.length === 0);

/** The title itself, or the icon of the open file next to it. */
function repeatsTitle(node: Node, title: string): boolean {
  const { role, label, frame } = node;
  if (role === "text") return says(node) === title;
  const isInTitleBar = frame !== undefined && frame.y + frame.height <= TITLE_BAR;
  return role === "image" && label !== "" && isInTitleBar && title.includes(label);
}

/** The outline of a `get_window_state` result. `bounds` is where the window is, as elements say where they are on the screen. */
export function outlineOf(state: Json, bounds: Rect | undefined): Outline {
  const list = (value: unknown) => (Array.isArray(value) ? value : []) as RawElement[];
  const origin = parseRect(state.window_bounds) ?? bounds;
  const inside = new Map<number | undefined, RawElement[]>();
  const put = (raw: RawElement, before?: (other: RawElement) => boolean) => {
    const parent = finite(raw.parent_index) ? raw.parent_index : undefined;
    const siblings = inside.get(parent) ?? [];
    inside.set(parent, siblings);
    const at = before ? siblings.findIndex(before) : -1;
    siblings.splice(at < 0 ? siblings.length : at, 0, raw);
  };
  for (const raw of list(state.elements)) put(raw);
  // Text that cannot be used comes in a list of its own, without its place in the first one.
  for (const raw of list(state.observations)) {
    const frame = parseRect(raw.frame);
    put(raw, (other) => precedes(frame, parseRect(other.frame)));
  }

  const title = text(state.window_title);
  const menus: string[] = [];
  const WIN_CHROME_DROP = /^(minimize|maximize|restore|system)$/i;
  const build = (raw: RawElement, inTitleBar = false): Node[] => {
    if (FRAME_BUTTONS.test(String(raw.subrole))) return [];
    const index = finite(raw.element_index) ? raw.element_index : undefined;
    const rawRole = plainRole(String(raw.role ?? ""));
    if (rawRole === "titlebar") {
      return index === undefined ? [] : (inside.get(index) ?? []).flatMap((c) => build(c, true));
    }
    const children =
      index === undefined ? [] : (inside.get(index) ?? []).flatMap((c) => build(c, inTitleBar));
    const node = nodeOf(raw, origin, children);
    if (inTitleBar) {
      if (
        (node.role === "button" || node.role === "menuitem") &&
        WIN_CHROME_DROP.test(node.label)
      ) {
        return [];
      }
      if (node.role === "button" && /^close$/i.test(node.label)) {
        return [{ ...node, label: "close window", children: [] }];
      }
    }
    if (node.role === "menubar") return children;
    if (node.role === "menubaritem" && isLeaf(node)) {
      if (node.label && node.label !== "Apple") menus.push(node.label);
      return [];
    }
    return repeatsTitle(node, title) ? [] : [node];
  };
  const roots = (inside.get(undefined) ?? []).flatMap((raw) => build(raw));
  // A window's own name is its title.
  const inWindow = roots.flatMap((root) => (root.role === "window" ? root.children : [root]));
  const nodes = worth(nodeOf({ role: "group" }, undefined, inWindow));
  return { title, menus, nodes, partial: state.truncated === true };
}

/** Whether there is something at a point that needs no mouse to be pressed. */
export const isPressedAt = ({ nodes }: Outline, at: WindowPoint) =>
  [...everyNode(nodes)].some(
    ({ role, frame }) => PRESSED.test(role) && frame !== undefined && contains(frame, at),
  );

export function* everyNode(nodes: ReadonlyArray<Node>): Generator<Node> {
  for (const node of nodes) {
    yield node;
    yield* everyNode(node.children);
  }
}

/** Whether some text is in a window that was not there before, preserving line order for multiline input. */
export function hasNew(before: Outline | undefined, after: Outline, text: string): boolean {
  if (!before) return false;
  const lines = text
    .trim()
    .split(/\s*[\n\t]\s*/)
    .filter(Boolean);
  if (lines.length === 0) return false;
  const count = (outline: Outline, line: string) =>
    [...everyNode(outline.nodes)].reduce(
      (sum, { label, value }) => sum + (value ?? label).split(line).length - 1,
      0,
    );
  const needed = new Map<string, number>();
  for (const line of lines) needed.set(line, (needed.get(line) ?? 0) + 1);
  const allAdded = [...needed.entries()].every(
    ([line, times]) => count(after, line) >= count(before, line) + times,
  );
  if (!allAdded) return false;
  if (lines.length === 1) return true;
  // Require multiline fragments to appear in order in the post-edit window text (never accept reversed lines).
  const joinedAfter = [...everyNode(after.nodes)]
    .map(({ label, value }) => value ?? label)
    .join("\n");
  let pos = 0;
  for (const line of lines) {
    const idx = joinedAfter.indexOf(line, pos);
    if (idx < 0) return false;
    pos = idx + line.length;
  }
  return true;
}

// Refs

function groupBy(nodes: ReadonlyArray<Node>, keyOf: (node: Node) => string | undefined) {
  const groups = new Map<string, Node[]>();
  for (const node of nodes) {
    const key = keyOf(node);
    if (key === undefined) continue;
    const group = groups.get(key);
    if (group) group.push(node);
    else groups.set(key, [node]);
  }
  return groups;
}

/** Known by nothing but its place. */
const isNameless = ({ role, id, label }: Node) => !id && !label && role !== "text";
const placeOf = ({ frame }: Node) =>
  frame && [frame.x, frame.y, frame.width, frame.height].map(Math.round).join();

const PAGE = /^webarea$/;

/**
 * Whether a page with another title is still the same: at least half of what is in it was there before. Many say something new
 * in their title, such as how many messages there are, and nothing else has changed then.
 */
function isSamePage(old: Node, now: Node): boolean {
  const things = (page: Node) =>
    [...everyNode(page.children)].map(({ role, id, label }) => JSON.stringify([role, id, label]));
  const were = things(old);
  const are = things(now);
  const left = new Map<string, number>();
  for (const thing of were) left.set(thing, (left.get(thing) ?? 0) + 1);
  const both = are.filter((thing) => {
    const count = left.get(thing) ?? 0;
    left.set(thing, count - 1);
    return count > 0;
  });
  return both.length > 0 && both.length * 2 >= Math.max(were.length, are.length);
}

/**
 * Pairs what was there with what is there now. Things that look alike are paired in order as long as there are as many as
 * before; otherwise nobody can say which is which, and they count as new. So do nameless things in a new place, unless all of
 * their kind have moved.
 */
function pair(before: ReadonlyArray<Node>, after: ReadonlyArray<Node>, pairs: Map<Node, Node>) {
  const match = (
    keyOf: (node: Node) => string | undefined,
    fits: (old: Node, now: Node) => boolean = () => true,
  ) => {
    const taken = new Set(pairs.values());
    const old = groupBy(
      before.filter((node) => !taken.has(node)),
      keyOf,
    );
    const now = groupBy(
      after.filter((node) => !pairs.has(node)),
      keyOf,
    );
    for (const [key, nodes] of now) {
      const olds = old.get(key);
      if (olds?.length !== nodes.length) continue;
      nodes.forEach((node, i) => {
        if (fits(olds[i]!, node)) pairs.set(node, olds[i]!);
      });
    }
  };
  const key = (...parts: unknown[]) => JSON.stringify(parts);
  match((node) => (isNameless(node) ? key(node.role, node.password, placeOf(node)) : undefined));
  const inPlace = new Set(after.filter((node) => pairs.has(node)).map(({ role }) => role));
  const isNew = (node: Node) => isNameless(node) && inPlace.has(node.role);
  const known = (node: Node) => [node.role, node.password, node.id, node.label];
  match((node) => (isNew(node) ? undefined : key(...known(node), node.value)));
  match((node) => (isNew(node) ? undefined : key(...known(node))));
  // A button may say "Play" now and "Pause" then.
  match(({ role, password, id }) => (id ? key(role, password, id) : undefined));
  match(({ role }) => (PAGE.test(role) ? role : undefined), isSamePage);
  for (const node of after) {
    const old = pairs.get(node);
    if (old) pair(old.children, node.children, pairs);
  }
}

/** What each thing was before. */
export function pairsOf(before: Outline | undefined, after: Outline): Map<Node, Node> {
  const pairs = new Map<Node, Node>();
  if (before) pair(before.nodes, after.nodes, pairs);
  return pairs;
}

/**
 * Gives everything its ref: the one it had at any of some earlier reads, or a new one. A cell goes by its address, unless
 * another table in the window has the same one.
 */
export function adopt(
  { nodes }: Outline,
  earlier: ReadonlyArray<ReadonlyMap<Node, Node>>,
  next: () => string,
): void {
  const usable = [...everyNode(nodes)].filter((node) => node.row !== undefined);
  const cells = groupBy(usable, ({ cell, label }) => (cell ? label : undefined));
  const taken = new Set<string>();
  const give = (node: Node, ref: string | undefined) => {
    if (!ref || node.ref || taken.has(ref)) return;
    node.ref = ref;
    taken.add(ref);
  };
  for (const node of usable)
    if (node.cell && cells.get(node.label)!.length === 1) give(node, node.label);
  for (const pairs of earlier) {
    for (const node of usable) {
      const ref = pairs.get(node)?.ref;
      if (ref && !isAddress(ref)) give(node, ref);
    }
  }
  for (const node of usable) if (!node.ref) node.ref = next();
}

// Writing it down

const LINE = 240;

export interface Writing {
  readonly maxChars: number;
  /** Pixels of the last screenshot for each point of the window: tells unnamed things apart. */
  readonly scale?: { readonly x: number; readonly y: number } | undefined;
}

/** As JSON, so that a line break or a quote in it cannot look like another line. */
function quote(value: string, max: number): string {
  if (value.length <= max) return JSON.stringify(value);
  return `${JSON.stringify(value.slice(0, max))} and ${value.length - max} more characters`;
}

/** The part of a long text that is not as it was, with a little of what is around it. */
function changedPart(was: string, is: string): string {
  let start = 0;
  while (start < was.length && was[start] === is[start]) start++;
  let end = 0;
  const most = Math.min(was.length, is.length) - start;
  while (end < most && was.at(-1 - end) === is.at(-1 - end)) end++;
  const [from, to] = [Math.max(0, start - 40), Math.min(is.length, is.length - end + 40)];
  return `${from > 0 ? "…" : ""}${is.slice(from, to)}${to < is.length ? "…" : ""}`;
}

/** A node without its role, which things in one line share. */
function words(node: Node, { maxChars, scale }: Writing, was?: Node): string {
  const { ref, label, notes, frame, role, password } = node;
  const value = password ? undefined : node.value;
  const [x, y] = frame ? [frame.x + frame.width / 2, frame.y + frame.height / 2] : [-1, -1];
  const isPlaced = scale && ref && !label && role !== "text" && x >= 0 && y >= 0;
  const at = isPlaced ? `at ${Math.round(x * scale.x)},${Math.round(y * scale.y)}` : "";
  const part =
    value && was?.value && value.length > 200 ? changedPart(was.value, value) : (value ?? "");
  const said = value && (role !== "text" || label !== value) ? quote(part, maxChars / 2) : "";
  const name = role === "text" && !label ? said : label ? quote(label, 400) : "";
  return [
    ref,
    node.cell && ref === label ? "" : name,
    name === said ? "" : said && (node.cell ? said : `= ${said}`),
  ]
    .concat(at, notes.length > 0 ? `(${notes.join(", ")})` : "")
    .filter(Boolean)
    .join(" ");
}

const line = (node: Node, writing: Writing, was?: Node) =>
  node.cell ? words(node, writing, was) : `${node.role} ${words(node, writing, was)}`;

const cellRow = ({ label }: Node) => label.replace(/^[A-Z]+/, "");
const joins = (a: Node, b: Node) =>
  isLeaf(a) &&
  isLeaf(b) &&
  a.role === b.role &&
  (a.cell ? cellRow(a) === cellRow(b) : a.role === "text" || (!a.value && !b.value));

const between = ({ cell }: Node) => (cell ? " | " : ", ");

/** Things of one kind that follow each other share a line, and so do the cells of a row. Empty cells are left out. */
function* linesOf(
  nodes: ReadonlyArray<Node>,
  writing: Writing,
  depth = 0,
): Generator<string, void> {
  const shown = nodes.filter((node) => !node.cell || node.value || node.notes.length > 0);
  for (let i = 0; i < shown.length;) {
    const node = shown[i++]!;
    let row = `${"  ".repeat(depth)}${line(node, writing)}`;
    while (i < shown.length && joins(node, shown[i]!) && row.length < LINE) {
      row += between(node) + words(shown[i++]!, writing);
    }
    yield row;
    yield* linesOf(node.children, writing, depth + 1);
  }
}

function within(lines: Iterable<string>, maxChars: number): string {
  const kept: string[] = [];
  let length = 0;
  let left = 0;
  for (const row of lines) {
    if (left > 0 || length + row.length > maxChars) left++;
    else {
      kept.push(row);
      length += row.length + 1;
    }
  }
  if (left > 0) kept.push(`${left} more lines: narrow with query, or raise max_chars`);
  return kept.join("\n");
}

const menuLine = ({ menus }: Outline) =>
  menus.length > 0 ? [`menus: ${menus.map((menu) => menu.replace(/\s+/g, " ")).join(", ")}`] : [];
const partialLine = ({ partial }: Outline) =>
  partial ? ["the window has more than could be read: scroll, or narrow with query"] : [];

/** Everything in the outline, or what matches a query: "a|b" for either. */
export function write(outline: Outline, writing: Writing, query?: string): string {
  if (query === undefined) {
    const all = [...linesOf(outline.nodes, writing), ...menuLine(outline), ...partialLine(outline)];
    return within(all, writing.maxChars);
  }
  const wanted = query.toLowerCase().split("|").filter(Boolean);
  const found = [...everyNode(outline.nodes)].filter((node) => {
    const said = `${node.ref ?? ""} ${node.role} ${node.label} ${node.value ?? ""}`.toLowerCase();
    return wanted.some((part) => said.includes(part));
  });
  const rows = found.map((node) => ({ ...node, children: [] }));
  return rows.length > 0
    ? within([...linesOf(rows, writing), ...partialLine(outline)], writing.maxChars)
    : "nothing matches the query";
}

/** What is new (+), different (~) and gone (-) since the last read. Undefined when nothing is. */
export function writeChanges(
  before: Outline,
  after: Outline,
  pairs: ReadonlyMap<Node, Node>,
  writing: Writing,
): string | undefined {
  const isSame = (was: Node, node: Node) =>
    was.label === node.label &&
    was.value === node.value &&
    was.notes.join() === node.notes.join() &&
    // What has no name is told apart by the place that is written with it.
    (!isNameless(node) || !writing.scale || placeOf(was) === placeOf(node));
  // Something that has another ref now is another thing to the agent.
  const kept = new Map([...pairs].filter(([node, was]) => node.ref === was.ref));
  const lines: string[] = [];
  let last: { sign: string; node: Node } | undefined;
  const push = (sign: string, node: Node, was?: Node) => {
    const row = lines.at(-1) ?? "";
    if (last?.sign === sign && joins(last.node, node) && row.length < LINE) {
      lines[lines.length - 1] = `${row}${between(node)}${words(node, writing, was)}`;
    } else lines.push(`${sign} ${line(node, writing, was)}`);
    last = { sign, node };
  };
  for (const node of everyNode(after.nodes)) {
    const was = kept.get(node);
    if (!was) {
      if (!node.cell || node.value) push("+", node);
    } else if (!isSame(was, node)) push("~", node, was);
  }
  const still = new Set(kept.values());
  const gone = [...everyNode(before.nodes)].filter((node) => !still.has(node));
  const refs = gone
    .filter((node) => node.ref && (!node.cell || node.value))
    .map((node) => node.ref);
  if (refs.length > 0) lines.push(`- ${refs.join(" ")}`);
  for (const node of gone) if (!node.ref) push("-", node);
  if (before.menus.join() !== after.menus.join()) lines.push(...menuLine(after));
  return lines.length > 0 ? within(lines, writing.maxChars) : undefined;
}
