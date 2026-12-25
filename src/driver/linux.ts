import { execFile } from "node:child_process";
import { promisify } from "node:util";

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
