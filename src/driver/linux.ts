import { execFile } from "node:child_process";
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
    const id = await query("show-user", String(process.getuid!()), "-p", "Display", "--value");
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

/** The Linux driver flattens password fields and regular inputs to the same "text box" role. */
export async function linuxInputSafe(pid: number, signal: AbortSignal): Promise<boolean> {
  const script = bundledFile("check-input.py");
  if (!script) return false;
  try {
    const { stdout } = await exec("/usr/bin/python3", ["-I", "-B", script, String(pid)], {
      signal,
      timeout: 2000,
      maxBuffer: 4096,
    });
    return stdout.trim() === "safe";
  } catch {
    signal.throwIfAborted();
    return false;
  }
}

/** An unlisted sibling can still appear in the application's accessibility tree. */
export function requireWindowTree(window: AppWindow, data: Record<string, unknown>): void {
  const elements = Array.isArray(data.elements) ? data.elements : [];
  const roots = elements.filter((item) => item?.parent_index == null);
  const root = roots[0];
  if (
    data.pid !== window.pid ||
    data.window_id !== window.windowId ||
    data.degraded === true ||
    data.truncated === true ||
    data.elements_complete === false ||
    roots.length !== 1 ||
    !["window", "dialog"].includes(root?.role) ||
    (root.label && root.label !== data.window_title)
  ) {
    throw new Refused({
      status: "blocked",
      message:
        "The Linux accessibility tree cannot be tied to this window. Use a single, accessible window.",
    });
  }
}
