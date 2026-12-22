// One turn of a coding agent (Google's `agy` CLI) whose only tools are those of one MCP server. A hook turns down every
// other tool, so it cannot reach a file or a shell on this computer, only the server.
import { spawn } from "node:child_process";
import { createWriteStream, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";

const gate = (log) => `
import { appendFileSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
const { toolCall } = JSON.parse(readFileSync(0, "utf8"));
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ at: Date.now(), ...toolCall }) + "\\n");
const { name = "", args = {} } = toolCall ?? {};
// The CLI hands over tool schemas and pictures as files of its own, which the agent has to be able to open.
const own = /antigravity-cli\\/(mcp\\/only_|brain\\/)/.test(resolve(args.Path ?? args.AbsolutePath ?? ""));
const allowed = name === "call_mcp_tool" || (own && /^(read|view)_file$/.test(name));
console.log(JSON.stringify(allowed ? { decision: "allow" } : { decision: "deny", reason: "Only the computer tools are available here." }));
`;

/** Runs a prompt and leaves calls.jsonl, events.jsonl and stderr.txt in `out`. Resolves to what happened. */
export function runAgent({ out, model, seconds, prompt, server: [command, args] }) {
  rmSync(out, { recursive: true, force: true });
  const plugin = join(out, "work/.agents/plugins/only");
  mkdirSync(plugin, { recursive: true });
  const write = (file, value) =>
    writeFileSync(join(plugin, file), typeof value === "string" ? value : JSON.stringify(value));
  write("plugin.json", { name: "only" });
  write("mcp_config.json", { mcpServers: { computer: { command, args } } });
  write("gate.mjs", gate(join(out, "calls.jsonl")));
  const hook = { type: "command", command: `'${process.execPath}' ./gate.mjs` };
  write("hooks.json", { gate: { PreToolUse: [{ matcher: "*", hooks: [hook] }] } });

  const settings = { permissions: { allow: ["mcp(only_computer/*)"] } };
  const started = Date.now();
  const child = spawn(
    "agy",
    [
      `--print=${prompt}`,
      "--output-format=stream-json",
      `--model=${model}`,
      "--disable-slash-commands",
      `--settings=${JSON.stringify(settings)}`,
    ],
    { cwd: join(out, "work"), stdio: ["ignore", "pipe", "pipe"] },
  );
  const events = createWriteStream(join(out, "events.jsonl"));
  child.stderr.pipe(createWriteStream(join(out, "stderr.txt")));
  const result = { calls: 0, errors: 0, turns: 0, tokens: { input: 0, cached: 0, output: 0 } };
  createInterface({ input: child.stdout }).on("line", (line) => {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    events.write(`${JSON.stringify({ at: Date.now() - started, ...event })}\n`);
    const step = event.step_update;
    if (step?.state !== "ACTIVE" && step?.step_type === "agent_response") {
      result.turns += 1;
      result.tokens.input += step.usage?.input_tokens ?? 0;
      result.tokens.cached += step.usage?.cache_read_tokens ?? 0;
      result.tokens.output += step.usage?.output_tokens ?? 0;
    }
    if (step?.state !== "ACTIVE" && step?.tool_name === "call_mcp_tool") {
      result.calls += 1;
      if (step.state === "ERROR") result.errors += 1;
    }
    if (event.result) result.answer = event.result.response;
  });
  return new Promise((resolve) => {
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGINT");
      setTimeout(() => child.kill("SIGKILL"), 4000).unref();
    }, seconds * 1000);
    child.on("close", (code) => {
      clearTimeout(timer);
      events.end();
      resolve({ ...result, seconds: (Date.now() - started) / 1000, code, timedOut });
    });
  });
}
