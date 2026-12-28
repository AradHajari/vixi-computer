import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";

import { bundledFile } from "../paths.ts";
import { Refused } from "../protocol.ts";
import type { AppWindow } from "../windows.ts";

const exec = promisify(execFile);
const loginctl = async (...args: string[]) =>
  (await exec("/usr/bin/loginctl", args, { timeout: 1500, maxBuffer: 4096 })).stdout.trim();

/** The caller can be in a terminal or SSH session even when the desktop is locked. */
export async function linuxDisplay(query = loginctl): Promise<"x11" | "wayland" | undefined> {
  try {
    const uid = typeof process.getuid === "function" ? process.getuid() : 0;
    const id = await query("show-user", String(uid), "-p", "Display", "--value");
    if (!/^[a-zA-Z0-9]+$/.test(id)) return;
    const info = await query("show-session", id, "-p", "LockedHint", "-p", "Active", "-p", "Type");
    const properties = new Set(info.split("\n"));
    if (!properties.has("LockedHint=no") || !properties.has("Active=yes")) return;
    if (properties.has("Type=wayland")) return "wayland";
    if (properties.has("Type=x11")) return "x11";
  } catch {
    // Without a session manager we cannot tell whether the user locked the screen.
  }
}

/** The X11 driver can return every window in the process, even for an explicit window_id. */
export function requireSingleWindow(window: AppWindow, siblings: readonly AppWindow[]): void {
  if (siblings.length === 1 && siblings[0]?.windowId === window.windowId) return;
  throw new Refused({
    status: "blocked",
    message:
      "The Linux driver cannot isolate this window. Use an app with one window and observe it again.",
  });
}

/** Keep titles out of the command line and any process logs. */
async function checkWindow(pid: number, check: "title" | "field" | "keys", signal?: AbortSignal) {
  const script = bundledFile("check-window.py");
  if (!script) return;
  try {
    const { stdout } = await exec("/usr/bin/python3", ["-I", "-B", script, String(pid), check], {
      signal,
      timeout: 2000,
      maxBuffer: 4096,
    });
    return stdout.trim();
  } catch {
    signal?.throwIfAborted();
    return undefined;
  }
}

/** The Linux driver flattens password fields and regular inputs to the same "text box" role. */
export async function linuxInputSafe(
  pid: number,
  signal: AbortSignal,
  targeted: boolean,
): Promise<boolean> {
  return (await checkWindow(pid, targeted ? "field" : "keys", signal)) === "safe";
}

/** GTK4 includes a root for every open window. Qt and GTK3 can return a flat list instead. */
export async function requireWindowTree(
  window: Pick<AppWindow, "pid" | "windowId">,
  data: Record<string, unknown>,
  signal?: AbortSignal,
  probe = checkWindow,
): Promise<void> {
  const elements = Array.isArray(data.elements) ? data.elements : [];
  if (
    data.pid === window.pid &&
    data.window_id === window.windowId &&
    data.degraded !== true &&
    data.truncated !== true &&
    data.elements_complete !== false &&
    elements.length > 0
  ) {
    const roots = elements.filter((item) => item?.parent_index == null);
    const windows = roots.filter((item) => item?.role === "window" || item?.role === "dialog");
    if (roots.length === 1 && windows.length === 1) {
      if (!windows[0].label || windows[0].label === data.window_title) return;
    } else if (windows.length === 0 && typeof data.window_title === "string") {
      const expected = createHash("sha256").update(data.window_title).digest("hex");
      if ((await probe(window.pid, "title", signal)) === expected) return;
    }
  }
  throw new Refused({
    status: "blocked",
    message:
      "The Linux accessibility tree cannot be tied to this window. Use a single, accessible window.",
  });
}
