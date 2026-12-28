// One `cua-driver mcp` session over stdio (newline-delimited JSON-RPC 2.0).
import * as NodeChildProcess from "node:child_process";
import type * as NodeStream from "node:stream";

import { VERSION } from "../version.ts";

export interface ChildLike {
  readonly pid?: number | undefined;
  readonly stdin: NodeStream.Writable | null;
  readonly stdout: NodeStream.Readable | null;
  kill(signal?: NodeJS.Signals): boolean;
  once(event: "exit" | "error", listener: () => void): unknown;
}

export type SpawnLike = (
  command: string,
  args: ReadonlyArray<string>,
  options: { env: NodeJS.ProcessEnv },
) => ChildLike;

/** A driver tool result flattened from MCP content parts. */
export interface DriverResult {
  readonly isError: boolean;
  readonly data: Record<string, unknown>;
  readonly text: string;
  readonly image?: { readonly mime: string; readonly data: string };
}

export interface DriverCallOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  /** Check the target after startup and all earlier calls, immediately before sending. */
  readonly beforeSend?: () => Promise<void>;
}

/** A session for each agent, so that one agent's long call never holds up another's, and no state is shared. */
export interface Drivers {
  get(session: string): Promise<Driver>;
  /** Ends one session, or all of them. */
  close(session?: string): Promise<void>;
  /** Runs something that uses the driver's app in another way than a session. A restart waits for it, and it for a restart. */
  during<T>(work: () => Promise<T>): Promise<T>;
  /** How many times the driver has been started again. */
  readonly generation: number;
  /**
   * Starts the driver itself again, once the calls under way are done, unless that has happened since the given generation.
   * Sessions go on, but it has forgotten its reads.
   */
  restart(generation: number): Promise<void>;
}

/** What the engine needs of one session. The stdio client implements it; tests use a fake. */
export interface Driver {
  call(
    name: string,
    args: Record<string, unknown>,
    options?: DriverCallOptions,
  ): Promise<DriverResult>;
  close(): Promise<void>;
}

export class DriverTransportError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const PROTOCOL = "2025-06-18";
const MAX_LINE_BYTES = 32 * 1024 * 1024; // 32 MiB (accommodates high-res PNG screenshots)
/** A cancelled call may never be answered. After this long the next one goes ahead. */
const CANCEL_MS = 2000;

/** cua-driver draws a cursor of its own unless told not to, and Vixi's overlay has one. The Mac app says the same. */
const ARGS = ["mcp", "--legacy-mcp", "--no-overlay"];

const defaultSpawn: SpawnLike = (command, args, options) =>
  NodeChildProcess.spawn(command, [...args], {
    env: options.env,
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
  });

export function flattenToolResult(result: unknown): DriverResult {
  const r = (typeof result === "object" && result !== null ? result : {}) as {
    content?: ReadonlyArray<{ type?: string; text?: string; data?: string; mimeType?: string }>;
    structuredContent?: unknown;
    isError?: boolean;
  };
  const parts = Array.isArray(r.content)
    ? r.content.filter((part) => part && typeof part === "object")
    : [];
  const textParts = parts
    .filter(
      (p): p is { type: "text"; text: string } => p.type === "text" && typeof p.text === "string",
    )
    .map((p) => p.text);
  const text = textParts.join("\n\n");
  let data: Record<string, unknown> = {};
  if (typeof r.structuredContent === "object" && r.structuredContent !== null) {
    data = r.structuredContent as Record<string, unknown>;
  } else if (textParts[0]?.trimStart().startsWith("{")) {
    try {
      data = JSON.parse(textParts[0]) as Record<string, unknown>;
    } catch {
      data = {};
    }
  }
  const imagePart = parts.find((p) => p.type === "image" && typeof p.data === "string");
  return {
    isError:
      r.isError === true ||
      data.status === "refused" ||
      data.status === "error" ||
      data.ok === false,
    data,
    text,
    ...(imagePart?.data
      ? { image: { mime: imagePart.mimeType ?? "image/png", data: imagePart.data } }
      : {}),
  };
}

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

export class McpStdioDriver implements Driver {
  private child: ChildLike | undefined;
  private readonly pending = new Map<number, Pending>();
  private nextId = 0;
  private buffer = "";
  private bufferBytes = 0;
  private searchFrom = 0;
  private closed = false;
  private tail: Promise<unknown> = Promise.resolve();
  private closing: () => void = () => undefined;

  static async start(options: {
    readonly command: string;
    readonly args?: ReadonlyArray<string>;
    readonly env?: NodeJS.ProcessEnv;
    readonly spawn?: SpawnLike;
    readonly timeoutMs?: number;
  }): Promise<McpStdioDriver> {
    const driver = new McpStdioDriver();
    const spawn = options.spawn ?? defaultSpawn;
    const child = spawn(options.command, options.args ?? ARGS, {
      env: { ...process.env, ...options.env },
    });
    driver.attach(child);
    try {
      const timeoutMs = options.timeoutMs ?? 8000;
      await driver.request(
        "initialize",
        {
          protocolVersion: PROTOCOL,
          capabilities: {},
          clientInfo: { name: "vixi-computer", version: VERSION },
        },
        timeoutMs,
      );
      driver.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    } catch (error) {
      await driver.close();
      throw error;
    }
    return driver;
  }

  get alive(): boolean {
    return !this.closed;
  }

  onClose(listener: () => void): void {
    this.closing = listener;
    if (this.closed) listener();
  }

  private attach(child: ChildLike): void {
    this.child = child;
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => this.onData(chunk));
    const gone = () => {
      this.child = undefined;
      this.failAll();
    };
    child.once("exit", gone);
    child.once("error", gone);
    child.stdin?.on("error", () => this.failAll());
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    this.bufferBytes += Buffer.byteLength(chunk, "utf8");
    if (this.bufferBytes > MAX_LINE_BYTES) {
      this.buffer = "";
      this.bufferBytes = 0;
      this.searchFrom = 0;
      void this.close(100);
      return;
    }
    let newline: number;
    while ((newline = this.buffer.indexOf("\n", this.searchFrom)) >= 0) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      this.bufferBytes -= Buffer.byteLength(line, "utf8") + 1;
      this.searchFrom = 0;
      if (!line.trim()) continue;
      let message: { id?: number; method?: string; result?: unknown; error?: { message?: string } };
      try {
        message = JSON.parse(line) as typeof message;
      } catch {
        continue;
      }
      if (!message || message.method !== undefined || typeof message.id !== "number") continue;
      const entry = this.pending.get(message.id);
      if (!entry) continue;
      this.pending.delete(message.id);
      if (message.error)
        entry.reject(new DriverTransportError("rpc_error", message.error.message ?? "rpc error"));
      else entry.resolve(message.result);
    }
    this.searchFrom = this.buffer.length;
  }

  private failAll(): void {
    if (!this.closed) {
      this.closed = true;
      this.closing();
    }
    for (const entry of this.pending.values()) {
      entry.reject(new DriverTransportError("transport_closed", "the driver connection closed"));
    }
    this.pending.clear();
  }

  private send(message: unknown): void {
    if (this.closed || !this.child?.stdin) {
      throw new DriverTransportError("unsent", "the driver connection is closed");
    }
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private request(method: string, params: unknown, timeoutMs = 60_000, id = ++this.nextId) {
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new DriverTransportError("timeout", `${method} did not answer in ${timeoutMs} ms`));
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      try {
        this.send({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        this.pending.get(id)?.reject(error as Error);
        this.pending.delete(id);
      }
    });
  }

  /** The driver takes one call at a time and refuses the rest, so calls wait here for the one before to be answered. */
  call(
    name: string,
    args: Record<string, unknown>,
    { signal, timeoutMs, beforeSend }: DriverCallOptions = {},
  ): Promise<DriverResult> {
    const aborted = () => new DriverTransportError("aborted", `${name} was stopped`);
    if (signal?.aborted) return Promise.reject(aborted());
    const id = ++this.nextId;
    let sent = false;
    const answer = this.tail.then(async () => {
      if (beforeSend && !signal?.aborted) await beforeSend();
      if (signal?.aborted) throw aborted();
      sent = true;
      return this.request("tools/call", { name, arguments: args }, timeoutMs, id);
    });
    this.tail = answer.catch(() => undefined);
    return new Promise((resolve, reject) => {
      const stop = () => {
        if (sent && !this.closed) {
          try {
            this.send({
              jsonrpc: "2.0",
              method: "notifications/cancelled",
              params: { requestId: id },
            });
          } catch {
            // Transport already closed/broken.
          }
          setTimeout(() => {
            this.pending.get(id)?.reject(aborted());
            this.pending.delete(id);
          }, CANCEL_MS).unref();
        }
        reject(aborted());
      };
      signal?.addEventListener("abort", stop, { once: true });
      answer
        .then(flattenToolResult)
        .then(resolve, reject)
        .finally(() => signal?.removeEventListener("abort", stop));
    });
  }

  /** When every call has been answered, those included that are made meanwhile. */
  async idle(): Promise<void> {
    for (let last; last !== this.tail;) await (last = this.tail);
  }

  /** Close stdin (the driver exits on EOF), SIGTERM after a grace period. Idempotent. */
  async close(graceMs = 1000): Promise<void> {
    const child = this.child;
    this.child = undefined;
    this.failAll();
    if (!child) return;
    const exited = new Promise<void>((resolve) => child.once("exit", resolve));
    child.stdin?.end();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), graceMs);
    });
    if ((await Promise.race([exited, timedOut])) === "timeout") {
      child.kill("SIGTERM");
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const killTimeout = new Promise<"timeout">((resolve) => {
        killTimer = setTimeout(() => resolve("timeout"), 1000);
        killTimer.unref();
      });
      if ((await Promise.race([exited, killTimeout])) === "timeout") child.kill("SIGKILL");
      clearTimeout(killTimer);
    }
    clearTimeout(timer);
  }
}
