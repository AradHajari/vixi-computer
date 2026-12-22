// Whether the user is at the keyboard, and which window they are in.
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";

import { DriverTransportError } from "./driver/mcpStdio.ts";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

/** Milliseconds since the user last touched the keyboard or mouse. Unknown counts as now, so that nothing barges in. */
export async function macIdleMs(): Promise<number> {
  if (process.platform !== "darwin") return 0;
  try {
    const { stdout } = await execFile("/usr/sbin/ioreg", ["-c", "IOHIDSystem", "-d", "4"], {
      timeout: 2000,
    });
    return Number(/"HIDIdleTime" = (\d+)/.exec(stdout)?.[1] ?? 0) / 1e6;
  } catch {
    return 0;
  }
}

/** Something that cannot be stopped, but need not be waited for once the call is. */
export function orStopped<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(new DriverTransportError("aborted", "stopped"));
    if (signal.aborted) stop();
    signal.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

/** Waits, unless the call is stopped: then it rejects at once. */
export function pause(ms: number, signal?: AbortSignal): Promise<undefined> {
  return new Promise((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer);
      reject(new DriverTransportError("aborted", "stopped"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", stop);
      resolve(undefined);
    }, ms);
    if (signal?.aborted) stop();
    else signal?.addEventListener("abort", stop, { once: true });
  });
}
