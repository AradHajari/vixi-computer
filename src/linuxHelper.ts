// Client for the persistent Linux native helper (`vixi_linux_helper.py`) over private stdio NDJSON.
import * as NodeChildProcess from "node:child_process";

import type { Focus, WindowProbe } from "./appClient.ts";
import type { ChildLike } from "./driver/mcpStdio.ts";
import type { Front } from "./leases.ts";
import type { WindowPoint } from "./overlay.ts";
import type { RawElement } from "./passwords.ts";
import { bundledFile } from "./paths.ts";
import { PenError } from "./pen.ts";
import type { AppIdentity } from "./policy.ts";

const ANSWER_MS = 2000;
const START_MS = 5000;

interface Pending {
  resolve(value: Record<string, unknown>): void;
  reject(error: Error): void;
}

export class LinuxHelperClient {
  private readonly spawnFn: () => ChildLike | undefined;
  private child: ChildLike | undefined;
  private starting: Promise<ChildLike> | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private closed = false;

  constructor(spawnFn: () => ChildLike | undefined = spawnLinuxHelper) {
    this.spawnFn = spawnFn;
  }

  private async ensureStarted(): Promise<ChildLike> {
    if (this.closed) throw new PenError("unavailable", "Linux helper closed");
    if (this.child) return this.child;
    if (this.starting) return this.starting;
    this.starting = new Promise<ChildLike>((resolve, reject) => {
      const child = this.spawnFn();
      if (!child || !child.stdin || !child.stdout) {
        reject(new PenError("unavailable", "vixi_linux_helper.py is not available"));
        return;
      }
      let ready = false;
      let buf = "";
      const timer = setTimeout(() => {
        if (!ready) {
          child.kill();
          reject(new PenError("unavailable", "Linux helper timed out starting"));
        }
      }, START_MS);
      timer.unref();
      const onGone = () => {
        clearTimeout(timer);
        if (this.child === child) this.child = undefined;
        for (const p of this.pending.values()) {
          p.reject(new PenError("unavailable", "Linux helper exited"));
        }
        this.pending.clear();
        if (!ready) reject(new PenError("unavailable", "Linux helper exited before ready"));
      };
      child.once("exit", onGone);
      child.once("error", onGone);
      child.stdin.on("error", onGone);
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        const lines = (buf + chunk).split("\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(line) as Record<string, unknown>;
          } catch {
            continue;
          }
          if (!ready && msg.event === "ready") {
            ready = true;
            clearTimeout(timer);
            this.child = child;
            resolve(child);
            continue;
          }
          if (typeof msg.id === "number") {
            const p = this.pending.get(msg.id);
            if (!p) continue;
            this.pending.delete(msg.id);
            if (msg.ok === false) {
              p.reject(
                new PenError(
                  typeof msg.code === "string" ? msg.code : "failed",
                  typeof msg.error === "string" ? msg.error : "Linux helper failed",
                ),
              );
            } else {
              p.resolve((msg.value as Record<string, unknown> | undefined) ?? {});
            }
          }
        }
      });
    }).finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  private async request(
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (signal?.aborted) throw new PenError("stopped", "stopped");
    const child = await this.ensureStarted();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.pending.delete(id);
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new PenError("unavailable", "Linux helper timed out"));
      }, ANSWER_MS);
      timer.unref();
      const onAbort = () => {
        cleanup();
        reject(new PenError("stopped", "stopped"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, {
        resolve: (v) => {
          cleanup();
          resolve(v);
        },
        reject: (e) => {
          cleanup();
          reject(e);
        },
      });
      try {
        child.stdin?.write(`${JSON.stringify({ id, ...payload })}\n`);
      } catch (err) {
        cleanup();
        reject(new PenError("unavailable", String(err)));
      }
    });
  }

  async isLocked(): Promise<boolean> {
    return this.request({ op: "lock" })
      .then((v) => (typeof v.locked === "boolean" ? v.locked : true))
      .catch(() => true);
  }

  async user(): Promise<{ idleMs: number; isLocked?: boolean; front?: Front }> {
    return this.request({ op: "user" })
      .then((v) => ({
        idleMs: typeof v.idleMs === "number" ? v.idleMs : 0,
        ...(v.locked === true ? { isLocked: true } : {}),
        ...(typeof v.pid === "number"
          ? {
              front: {
                pid: v.pid,
                ...(typeof v.windowId === "number" ? { windowId: v.windowId } : {}),
              },
            }
          : {}),
      }))
      .catch(() => ({ idleMs: 0 }));
  }

  async screen(): Promise<AppIdentity[]> {
    const res = await this.request({ op: "screen" });
    const apps = res.apps as ReadonlyArray<{ id: string; name: string }> | undefined;
    if (!Array.isArray(apps)) return [];
    return apps.map(({ id, name }) => ({ appId: id, name }));
  }

  async focus(window: { pid: number; windowId: number }): Promise<Focus> {
    return this.request({ op: "focus", window })
      .then((v) => ({
        ...(typeof v.password === "boolean" ? { password: v.password } : {}),
        ...(v.here === true ? { here: true } : {}),
        ...(v.cell === true ? { cell: true } : {}),
      }))
      .catch(() => ({}));
  }

  async windowState(
    window: { pid: number; windowId: number; inspect?: boolean; skipTableCells?: boolean },
    signal?: AbortSignal,
  ): Promise<WindowProbe | undefined> {
    return this.request({ op: "windowState", window }, signal)
      .then((v) => {
        if (typeof v.blank !== "boolean") return undefined;
        return {
          blank: v.blank,
          ...(typeof v.complete === "boolean" ? { complete: v.complete } : {}),
          documentKnown: v.documentKnown === true,
          ...(typeof v.cgTitle === "string" ? { cgTitle: v.cgTitle } : {}),
          ...(typeof v.axTitle === "string" ? { axTitle: v.axTitle } : {}),
          ...(Array.isArray(v.elements) ? { elements: v.elements as RawElement[] } : {}),
        };
      })
      .catch(() => undefined);
  }

  async coverAt(
    window: {
      pid: number;
      windowId: number;
      at: WindowPoint;
      ignorePid?: number;
      anyAbove?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<boolean> {
    return this.request(
      {
        op: "coverAt",
        window: {
          pid: window.pid,
          windowId: window.windowId,
          at: [window.at.x, window.at.y],
          ...(window.ignorePid === undefined ? {} : { ignorePid: window.ignorePid }),
          ...(window.anyAbove ? { anyAbove: true } : {}),
        },
      },
      signal,
    )
      .then((v) => v.clear === true)
      .catch(() => false);
  }

  close(): void {
    this.closed = true;
    const child = this.child;
    this.child = undefined;
    for (const p of this.pending.values()) p.reject(new PenError("unavailable", "closed"));
    this.pending.clear();
    child?.stdin?.end();
  }
}

export function hasLinuxHelper(): boolean {
  return bundledFile("vixi_linux_helper.py") !== undefined;
}

function spawnLinuxHelper(): ChildLike | undefined {
  const script = bundledFile("vixi_linux_helper.py");
  return script
    ? NodeChildProcess.spawn("/usr/bin/python3", ["-I", "-B", script], {
        stdio: ["pipe", "pipe", "ignore"],
      })
    : undefined;
}
