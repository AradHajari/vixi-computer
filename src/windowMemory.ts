// What the engine remembers of each window it has shown an agent: the screenshot the agent's pixels refer to and where
// each element was. It turns a step's arguments into a point in the window, which is where the cursor goes.
import type { Named } from "./labels.ts";
import type { WindowPoint } from "./overlay.ts";

type Json = Readonly<Record<string, unknown>>;

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface Size {
  readonly width: number;
  readonly height: number;
}

interface Element extends Named {
  /** Centre, in the window's own points. */
  readonly at: WindowPoint;
}

interface Memory {
  shot?: Size;
  /** By row: `[N]` in the tree, `<snapshot>:N` in a token. */
  elements: Map<number, Element>;
  /** The snapshots whose rows these are: a read of what changed keeps the numbering of the one before. */
  snapshots: Set<string>;
  /** Where the last click or typing went: text typed next goes to the same place. */
  focus?: WindowPoint | undefined;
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

/** "AXTextField" and "text field" are the same role to an agent. */
const plainRole = (role: string) => role.toLowerCase().replace(/^ax|[\s_-]/g, "");

export class WindowMemory {
  private readonly windows = new Map<number, Memory>();

  /** Remembers a `get_window_state` result: its elements, and its screenshot if it has one. */
  record(windowId: number, state: Json, shot?: Size): void {
    const memory: Memory = this.windows.get(windowId) ?? {
      elements: new Map(),
      snapshots: new Set(),
    };
    this.windows.set(windowId, memory);
    if (shot && shot.width > 0) memory.shot = shot;
    if (state.since_status !== "diff" && state.since_status !== "no_change") {
      memory.elements = new Map();
      memory.snapshots = new Set();
    }
    memory.snapshots.add(String(state.snapshot_id));
    const frame = parseRect(state.window_bounds);
    if (!frame || !Array.isArray(state.elements)) return;
    for (const raw of state.elements as Json[]) {
      const box = parseRect(raw.frame);
      if (!box || !finite(raw.element_index)) continue;
      const inside = (v: number, size: number) => Math.min(Math.max(v, 0), size);
      const label = [raw.label, raw.title, raw.description].find(
        (text) => typeof text === "string" && text.trim() !== "",
      );
      memory.elements.set(raw.element_index, {
        at: {
          x: inside(box.x + box.width / 2 - frame.x, frame.width),
          y: inside(box.y + box.height / 2 - frame.y, frame.height),
        },
        label: typeof label === "string" ? label : "",
        role: String(raw.role ?? ""),
      });
    }
  }

  /** The size of the last screenshot the agent was given of this window. */
  shot(windowId: number): Size | undefined {
    return this.windows.get(windowId)?.shot;
  }

  /** The element a step names, by token or by role and name. */
  element(windowId: number, args: Json): Element | undefined {
    const memory = this.windows.get(windowId);
    if (!memory) return undefined;
    if (typeof args.element_token === "string") {
      const [snapshot = "", row = ""] = args.element_token.split(":");
      return memory.snapshots.has(snapshot) ? memory.elements.get(Number(row)) : undefined;
    }
    const name = typeof args.name === "string" ? args.name.toLowerCase() : undefined;
    const role = typeof args.role === "string" ? plainRole(args.role) : undefined;
    if (!name && !role) return undefined;
    const fits = (label: (text: string) => boolean) =>
      [...memory.elements.values()].find(
        (e) => (!role || plainRole(e.role) === role) && label(e.label.toLowerCase()),
      );
    return name
      ? (fits((text) => text === name) ?? fits((text) => text.includes(name)))
      : fits(() => true);
  }

  /** A pixel of the last screenshot as a point in the window. */
  toPoint(windowId: number, pixel: WindowPoint, bounds: Rect | undefined): WindowPoint | undefined {
    const shot = this.shot(windowId);
    if (!shot || !bounds) return undefined;
    return {
      x: (pixel.x * bounds.width) / shot.width,
      y: (pixel.y * bounds.height) / shot.height,
    };
  }

  /** Where a step acts, and where it ends if it is a drag. */
  target(
    windowId: number,
    tool: string,
    args: Json,
    bounds: Rect | undefined,
  ): { at?: WindowPoint; to?: WindowPoint } {
    const pixel = (x: unknown, y: unknown) =>
      finite(x) && finite(y) ? this.toPoint(windowId, { x, y }, bounds) : undefined;
    const at =
      pixel(args.x ?? args.from_x, args.y ?? args.from_y) ?? this.element(windowId, args)?.at;
    const to = pixel(args.to_x, args.to_y);
    const memory = this.windows.get(windowId);
    const typing = tool === "type_text" || tool === "set_value";
    const here = at ?? (typing ? memory?.focus : undefined);
    // Keys, menus and scrolling may move the focus: after them nobody knows where typing goes.
    if (memory) memory.focus = typing || tool.includes("click") ? here : undefined;
    return { ...(here ? { at: here } : {}), ...(to ? { to } : {}) };
  }

  forget(windowId?: number): void {
    if (windowId === undefined) this.windows.clear();
    else this.windows.delete(windowId);
  }
}

/** Width and height of a base64 PNG or JPEG, read from its header. */
export function imageSize(base64: string): Size {
  const bytes = Buffer.from(base64.slice(0, 8192), "base64");
  if (bytes.length >= 24 && bytes.toString("latin1", 1, 4) === "PNG") {
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  // JPEG: walk the segments to the frame header (SOF0-SOF15, which are not DHT, JPG or DAC).
  let at = 2;
  while (bytes[0] === 0xff && bytes[1] === 0xd8 && at + 9 < bytes.length && bytes[at] === 0xff) {
    const marker = bytes[at + 1]!;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: bytes.readUInt16BE(at + 5), width: bytes.readUInt16BE(at + 7) };
    }
    at += 2 + bytes.readUInt16BE(at + 2);
  }
  return { width: 0, height: 0 };
}
