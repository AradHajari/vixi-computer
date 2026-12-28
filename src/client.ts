import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { computerHome, ensurePrivateDir } from "./paths.ts";
import type { DaemonEvent, DaemonRequest, DaemonResponse } from "./protocol.ts";

type DistributiveOmit<T, K extends keyof never> = T extends unknown ? Omit<T, K> : never;
export type DaemonCall = DistributiveOmit<DaemonRequest, "id">;

const MAX_BUFFER_BYTES = 32 * 1024 * 1024;

export class DaemonError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export interface DaemonClient {
  request(call: DaemonCall, options?: { readonly timeoutMs?: number }): Promise<unknown>;
  onEvent(listener: (event: DaemonEvent) => void): () => void;
  onClose(listener: () => void): () => void;
  close(): void;
}

export function defaultSocketPath(): string {
  if (process.platform === "win32") {
    if (process.env.VIXI_COMPUTER_SOCKET?.startsWith("\\\\.\\pipe\\")) {
      return process.env.VIXI_COMPUTER_SOCKET;
    }
    const base = `\\\\.\\pipe\\vixi-computer-${encodeURIComponent(NodeOS.userInfo().username)}`;
    if (process.env.VIXI_COMPUTER_HOME) {
      const hash = NodeCrypto.createHash("sha256")
        .update(process.env.VIXI_COMPUTER_HOME)
        .digest("hex")
        .slice(0, 8);
      return `${base}-${hash}`;
    }
    return base;
  }
  return NodePath.join(computerHome(), "daemon.sock");
}

export function connectDaemon(socketPath = defaultSocketPath()): Promise<DaemonClient> {
  return new Promise((resolve, reject) => {
    try {
      if (process.platform !== "win32") {
        ensurePrivateDir(NodePath.dirname(socketPath));
      }
    } catch (error) {
      reject(error);
      return;
    }
    const socket = NodeNet.createConnection(socketPath);
    socket.once("error", reject);
    socket.once("connect", () => {
      socket.off("error", reject);
      resolve(wrap(socket));
    });
  });
}

function wrap(socket: NodeNet.Socket): DaemonClient {
  let nextId = 1;
  let buffer = "";
  let bufferBytes = 0;
  let searchFrom = 0;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  const listeners = new Set<(event: DaemonEvent) => void>();
  const closeListeners = new Set<() => void>();
  let closed = false;

  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    buffer += chunk;
    bufferBytes += Buffer.byteLength(chunk, "utf8");
    let newline: number;
    while ((newline = buffer.indexOf("\n", searchFrom)) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      const lineBytes = Buffer.byteLength(line, "utf8");
      bufferBytes -= lineBytes + 1;
      searchFrom = 0;
      if (line.length === 0) continue;
      if (lineBytes > MAX_BUFFER_BYTES) {
        buffer = "";
        bufferBytes = 0;
        socket.destroy();
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof parsed !== "object" || parsed === null) continue;
      const message = parsed as DaemonResponse | DaemonEvent;
      if ("event" in message && typeof message.event === "string") {
        for (const listener of listeners) {
          try {
            listener(message);
          } catch {
            // Isolate listener errors from protocol dispatch.
          }
        }
        continue;
      }
      if (!("id" in message) || typeof message.id !== "number") continue;
      const entry = pending.get(message.id);
      if (!entry) continue;
      pending.delete(message.id);
      if (message.ok) entry.resolve(message.result);
      else {
        const err = (message as { error?: { code?: string; message?: string } }).error;
        entry.reject(new DaemonError(err?.code ?? "internal", err?.message ?? "daemon error"));
      }
    }
    searchFrom = buffer.length;
    if (bufferBytes > MAX_BUFFER_BYTES) {
      buffer = "";
      bufferBytes = 0;
      searchFrom = 0;
      socket.destroy();
    }
  });
  socket.on("close", () => {
    closed = true;
    for (const entry of pending.values()) entry.reject(new DaemonError("closed", "daemon closed"));
    pending.clear();
    for (const listener of closeListeners) {
      try {
        listener();
      } catch {
        // Isolate close listener errors.
      }
    }
  });
  socket.on("error", () => socket.destroy());

  return {
    request: (call, options) =>
      new Promise((resolve, reject) => {
        if (closed || socket.destroyed || !socket.writable) {
          reject(new DaemonError("closed", "daemon closed"));
          return;
        }
        const id = nextId++;
        let payload: string;
        try {
          payload = `${JSON.stringify({ ...call, id })}\n`;
        } catch (error) {
          reject(error);
          return;
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        if (options?.timeoutMs !== undefined && options.timeoutMs > 0) {
          timer = setTimeout(() => {
            pending.delete(id);
            reject(
              new DaemonError("timeout", `daemon request timed out after ${options.timeoutMs} ms`),
            );
          }, options.timeoutMs);
          timer.unref();
        }
        pending.set(id, {
          resolve: (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        });
        socket.write(payload);
      }),
    onEvent: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onClose: (listener) => {
      if (closed) listener();
      else closeListeners.add(listener);
      return () => closeListeners.delete(listener);
    },
    close: () => socket.end(),
  };
}
