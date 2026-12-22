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
  request(call: DaemonCall): Promise<unknown>;
  onEvent(listener: (event: DaemonEvent) => void): () => void;
  onClose(listener: () => void): () => void;
  close(): void;
}

export function defaultSocketPath(): string {
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\vixi-computer-${encodeURIComponent(NodeOS.userInfo().username)}`;
  }
  return NodePath.join(computerHome(), "daemon.sock");
}

export function connectDaemon(socketPath = defaultSocketPath()): Promise<DaemonClient> {
  if (process.platform !== "win32") {
    ensurePrivateDir(NodePath.dirname(socketPath));
  }
  return new Promise((resolve, reject) => {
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
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  const listeners = new Set<(event: DaemonEvent) => void>();
  const closeListeners = new Set<() => void>();
  let closed = false;

  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    buffer += chunk;
    if (Buffer.byteLength(buffer, "utf8") > MAX_BUFFER_BYTES) {
      buffer = "";
      socket.destroy();
      return;
    }
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line.length === 0) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof parsed !== "object" || parsed === null) continue;
      const message = parsed as DaemonResponse | DaemonEvent;
      if ("event" in message && typeof message.event === "string") {
        for (const listener of listeners) listener(message);
        continue;
      }
      if (!("id" in message) || typeof message.id !== "number") continue;
      const entry = pending.get(message.id);
      if (!entry) continue;
      pending.delete(message.id);
      if (message.ok) entry.resolve(message.result);
      else entry.reject(new DaemonError(message.error.code, message.error.message));
    }
  });
  socket.on("close", () => {
    closed = true;
    for (const entry of pending.values()) entry.reject(new DaemonError("closed", "daemon closed"));
    pending.clear();
    for (const listener of closeListeners) listener();
  });
  socket.on("error", () => socket.destroy());

  return {
    request: (call) =>
      new Promise((resolve, reject) => {
        if (closed || socket.destroyed || !socket.writable) {
          reject(new DaemonError("closed", "daemon closed"));
          return;
        }
        const id = nextId++;
        pending.set(id, { resolve, reject });
        socket.write(`${JSON.stringify({ ...call, id })}\n`);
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
