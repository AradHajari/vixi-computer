// One turn of a coding agent (Google's `agy` CLI, or `claude` for a Claude model) whose only tools are those of one MCP
// server, so it cannot reach a file or a shell on this computer, only the server.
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
const own = /antigravity-cli[\\\\/](mcp[\\\\/]only_|brain[\\\\/])/.test(resolve(args.Path ?? args.AbsolutePath ?? ""));
const allowed = name === "call_mcp_tool" || (own && /^(read|view)_file$/.test(name));
console.log(JSON.stringify(allowed ? { decision: "allow" } : { decision: "deny", reason: "Only the computer tools are available here." }));
`;

/** What `agy` is started with. It has no switch for its own tools, so a hook turns them down. */
function agy({ out, model, prompt, server: [command, args] }) {
  const plugin = join(out, "work/.agents/plugins/only");
  mkdirSync(plugin, { recursive: true });
  const write = (file, value) =>
    writeFileSync(join(plugin, file), typeof value === "string" ? value : JSON.stringify(value));
  write("plugin.json", { name: "only" });
  write("mcp_config.json", { mcpServers: { computer: { command, args } } });
  write("gate.mjs", gate(join(out, "calls.jsonl")));
  const quotedExec =
    process.platform === "win32" ? `"${process.execPath}"` : `'${process.execPath}'`;
  const hook = { type: "command", command: `${quotedExec} ./gate.mjs` };
  write("hooks.json", { gate: { PreToolUse: [{ matcher: "*", hooks: [hook] }] } });
  const settings = { permissions: { allow: ["mcp(only_computer/*)"] } };
  return [
    `--print=${prompt}`,
    "--output-format=stream-json",
    `--model=${model}`,
    "--disable-slash-commands",
    `--settings=${JSON.stringify(settings)}`,
  ];
}

function readAgy(event, result) {
  const step = event.step_update;
  const isDone = step && step.state !== "ACTIVE";
  if (isDone && step.step_type === "agent_response") {
    result.turns += 1;
    result.tokens.input += step.usage?.input_tokens ?? 0;
    result.tokens.cached += step.usage?.cache_read_tokens ?? 0;
    result.tokens.output += step.usage?.output_tokens ?? 0;
  }
  if (isDone && step.tool_name === "call_mcp_tool") {
    result.calls += 1;
    result.toolSeconds = (result.toolSeconds ?? 0) + (step.duration_seconds ?? 0);
    if (step.state === "ERROR") result.errors += 1;
  }
  if (event.result) result.answer = event.result.response;
}

const claude = ({ model, prompt, server: [command, args] }) => [
  ...["--print", prompt, "--output-format", "stream-json", "--verbose", "--model", model],
  ...["--mcp-config", JSON.stringify({ mcpServers: { computer: { command, args } } })],
  ...["--strict-mcp-config", "--allowedTools", "mcp__computer", "--tools", ""],
  ...["--setting-sources", "project", "--no-session-persistence"],
];

function readClaude({ type, message, result: answer, usage, num_turns }, result) {
  const parts = Array.isArray(message?.content) ? message.content : [];
  result.calls += parts.filter((part) => part.type === "tool_use").length;
  result.errors += parts.filter((part) => part.type === "tool_result" && part.is_error).length;
  if (type !== "result") return;
  result.answer = answer;
  result.turns = num_turns;
  result.tokens = {
    input: usage.input_tokens + usage.cache_creation_input_tokens,
    cached: usage.cache_read_input_tokens,
    output: usage.output_tokens,
  };
}

function codex({ model, prompt, server: [command, args] }) {
  const envToml = Object.entries({
    ...(process.env.VIXI_COMPUTER_HOME
      ? { VIXI_COMPUTER_HOME: process.env.VIXI_COMPUTER_HOME }
      : {}),
    ...(process.env.VIXI_COMPUTER_SOCKET
      ? { VIXI_COMPUTER_SOCKET: process.env.VIXI_COMPUTER_SOCKET }
      : {}),
  })
    .map(([k, v]) => `${k} = ${JSON.stringify(v)}`)
    .join(", ");
  const approveTools = [
    "computer_list",
    "computer_observe",
    "computer_act",
    "computer_app",
    "computer_session",
    "computer_handoff",
    "computer_clipboard",
  ].flatMap((t) => ["-c", `mcp_servers.computer.tools.${t}.approval_mode="approve"`]);
  return [
    "exec",
    "--json",
    "--skip-git-repo-check",
    "--sandbox",
    "read-only",
    "-m",
    model,
    "-c",
    'approval_policy="never"',
    "-c",
    `mcp_servers.computer.command=${JSON.stringify(command)}`,
    "-c",
    `mcp_servers.computer.args=${JSON.stringify(args)}`,
    "-c",
    "mcp_servers.computer.tool_timeout_sec=180",
    ...(envToml ? ["-c", `mcp_servers.computer.env={${envToml}}`] : []),
    ...approveTools,
    prompt,
  ];
}

function readCodex(event, result) {
  if (event.type === "item.completed" && event.item) {
    const item = event.item;
    if (item.type === "mcp_tool_call") {
      result.calls += 1;
      if (item.status === "failed" || item.error) result.errors += 1;
    } else if (item.type === "agent_message") {
      result.turns += 1;
      if (typeof item.text === "string") result.answer = item.text;
    }
  } else if (event.type === "turn.completed" && event.usage) {
    result.tokens.input += event.usage.input_tokens ?? 0;
    result.tokens.cached += event.usage.cached_input_tokens ?? 0;
    result.tokens.output += event.usage.output_tokens ?? 0;
  }
}

/** Runs a prompt and leaves events.jsonl and stderr.txt in `out`. Resolves to what happened. */
export function runAgent({ out, seconds, ...task }) {
  rmSync(out, { recursive: true, force: true });
  const work = join(out, "work");
  mkdirSync(work, { recursive: true });
  const [cli, args, read] = task.model.startsWith("claude")
    ? ["claude", claude(task), readClaude]
    : task.model.startsWith("gpt-") || task.model.startsWith("o")
      ? ["codex", codex(task), readCodex]
      : ["agy", agy({ out, ...task }), readAgy];
  const started = Date.now();
  const child = spawn(cli, args, {
    cwd: work,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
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
    const { calls } = result;
    read(event, result);
    if (result.calls > calls) {
      result.firstCall ??= Date.now();
      result.lastCall = Date.now();
    }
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
