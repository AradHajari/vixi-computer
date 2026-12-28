// Waiting, in calls that the user can stop at any time.
import { DriverTransportError } from "./driver/mcpStdio.ts";

/** Something that cannot be stopped, but need not be waited for once the call is. */
export function orStopped<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(new DriverTransportError("aborted", "stopped"));
    if (signal.aborted) stop();
    signal.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

/** Lets those with the same key in one after the other, in the order they came. Who is stopped waits no longer. */
export class Turns {
  private readonly last = new Map<string, Promise<void>>();

  async take<T>(key: string, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    const before = this.last.get(key) ?? Promise.resolve();
    let end = () => {};
    const mine = new Promise<void>((resolve) => (end = resolve));
    const all = before.then(() => mine);
    this.last.set(key, all);
    try {
      await orStopped(before, signal);
      signal.throwIfAborted();
      return await work();
    } finally {
      end();
      void all.then(() => {
        if (this.last.get(key) === all) this.last.delete(key);
      });
    }
  }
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
