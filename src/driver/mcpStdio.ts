// One long-lived `cua-driver mcp` stdio session (newline-delimited JSON-RPC 2.0).
import * as NodeChildProcess from "node:child_process";
import type * as NodeStream from "node:stream";

export interface ChildLike {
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
}

/** What the engine needs from the driver. The stdio client implements it; tests use a fake. */
export interface Driver {
  readonly tools: ReadonlySet<string>;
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
  const parts = r.content ?? [];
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
    isError: r.isError === true,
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
  tools: ReadonlySet<string> = new Set();
  private child: ChildLike | undefined;
  private readonly pending = new Map<number, Pending>();
  private nextId = 0;
  private buffer = "";
  private closed = false;

  static async start(options: {
    readonly command: string;
    readonly args?: ReadonlyArray<string>;
    readonly env?: Record<string, string>;
    readonly spawn?: SpawnLike;
    readonly timeoutMs?: number;
  }): Promise<McpStdioDriver> {
    const driver = new McpStdioDriver();
    const spawn = options.spawn ?? defaultSpawn;
    const child = spawn(options.command, options.args ?? ["mcp", "--legacy-mcp"], {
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
          clientInfo: { name: "vixi-computer", version: "1.0.0" },
        },
        { timeoutMs },
      );
      driver.send({ jsonrpc: "2.0", method: "notifications/initialized" });
      const list = (await driver.request("tools/list", {}, { timeoutMs })) as {
        tools?: ReadonlyArray<{ name: string }>;
      };
      driver.tools = new Set((list.tools ?? []).map((t) => t.name));
    } catch (error) {
      await driver.close();
      throw error;
    }
    return driver;
  }

  get alive(): boolean {
    return !this.closed;
  }

  private attach(child: ChildLike): void {
    this.child = child;
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => this.onData(chunk));
    child.once("exit", () => this.failAll());
    child.once("error", () => this.failAll());
    child.stdin?.on("error", () => this.failAll());
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    if (Buffer.byteLength(this.buffer, "utf8") > MAX_LINE_BYTES) {
      this.buffer = "";
      void this.close(100);
      return;
    }
    let newline: number;
    while ((newline = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (!line.trim()) continue;
      let message: { id?: number; method?: string; result?: unknown; error?: { message?: string } };
      try {
        message = JSON.parse(line) as typeof message;
      } catch {
        continue;
      }
      if (message.method !== undefined || typeof message.id !== "number") continue;
      const entry = this.pending.get(message.id);
      if (!entry) continue;
      this.pending.delete(message.id);
      if (message.error)
        entry.reject(new DriverTransportError("rpc_error", message.error.message ?? "rpc error"));
      else entry.resolve(message.result);
    }
  }

  private failAll(): void {
    this.closed = true;
    for (const entry of this.pending.values()) {
      entry.reject(new DriverTransportError("transport_closed", "the driver connection closed"));
    }
    this.pending.clear();
  }

  private send(message: unknown): void {
    if (this.closed || !this.child?.stdin) {
      throw new DriverTransportError("transport_closed", "the driver connection is closed");
    }
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  request(method: string, params: unknown, options: DriverCallOptions = {}): Promise<unknown> {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timeoutMs = options.timeoutMs ?? 60_000;
      const cleanup = () => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
      };
      const cancel = (error: Error) => {
        if (!this.pending.delete(id)) return;
        cleanup();
        try {
          this.send({
            jsonrpc: "2.0",
            method: "notifications/cancelled",
            params: { requestId: id },
          });
        } catch {
          // already closed
        }
        reject(error);
      };
      const onAbort = () => cancel(new DriverTransportError("aborted", `${method} was stopped`));
      const timer = setTimeout(
        () =>
          cancel(new DriverTransportError("timeout", `${method} did not answer in ${timeoutMs}ms`)),
        timeoutMs,
      );
      if (options.signal?.aborted) {
        clearTimeout(timer);
        reject(new DriverTransportError("aborted", `${method} was stopped`));
        return;
      }
      options.signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, {
        resolve: (value) => {
          cleanup();
          resolve(value);
        },
        reject: (error) => {
          cleanup();
          reject(error);
        },
      });
      try {
        this.send({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        this.pending.delete(id);
        cleanup();
        reject(error as Error);
      }
    });
  }

  async call(
    name: string,
    args: Record<string, unknown>,
    options?: DriverCallOptions,
  ): Promise<DriverResult> {
    return flattenToolResult(await this.request("tools/call", { name, arguments: args }, options));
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
    if ((await Promise.race([exited, timedOut])) === "timeout") child.kill("SIGTERM");
    clearTimeout(timer);
  }
}
