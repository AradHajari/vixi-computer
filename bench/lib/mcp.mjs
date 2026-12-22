// A minimal MCP client over stdio.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

export async function connect(command, args) {
  const child = spawn(command, args, { stdio: ["pipe", "pipe", "ignore"] });
  const waiting = new Map();
  let id = 0;
  createInterface({ input: child.stdout }).on("line", (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  });
  const send = (message) =>
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const request = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const mine = ++id;
      const timer = setTimeout(() => reject(new Error(`${method} got no answer`)), 30_000);
      waiting.set(mine, ({ result, error }) => {
        clearTimeout(timer);
        if (error) reject(new Error(error.message));
        else resolve(result);
      });
      send({ id: mine, method, params });
    });
  const { instructions = "" } = await request("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "vixi-computer-bench", version: "1" },
  });
  send({ method: "notifications/initialized" });
  return {
    instructions,
    async tools() {
      const all = [];
      for (let cursor; ;) {
        const page = await request("tools/list", cursor ? { cursor } : {});
        all.push(...page.tools);
        cursor = page.nextCursor;
        if (!cursor) return all;
      }
    },
    call: (name, args = {}) => request("tools/call", { name, arguments: args }),
    close: () => child.kill(),
  };
}
