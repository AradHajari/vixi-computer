// `vixi-computer install`: show or write MCP registration for coding agents.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const NAME = "vixi-computer";

interface Entry {
  readonly command: string;
  readonly args: readonly string[];
}

/** `chrome`: the `dist-mcp/index.mjs` of Vixi for Chrome, whose tools the server then has too. */
export function resolvedMcpEntry(chrome?: string): Entry {
  const cli = NodeURL.fileURLToPath(new URL("./cli.mjs", import.meta.url));
  const args = ["mcp", ...(chrome === undefined ? [] : ["--chrome", NodePath.resolve(chrome)])];
  return NodeFS.existsSync(cli)
    ? { command: process.execPath, args: [cli, ...args] }
    : { command: "npx", args: ["-y", "vixi-computer", ...args] };
}

/** T3 Code and Vixi show a card for every call, and the live preview has to know (src/preview/app.ts). */
const HOST = { name: "VIXI_PREVIEW_HOST", value: "t3", sensitive: false };

const INVALID = "not valid JSON";

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/**
 * Adds the server to the settings.json of T3 Code or Vixi, and keeps everything else. One that is there already stays as
 * the user has it, with what it lacks added, and with the `--chrome` that is asked for now. Returns why it could not.
 */
export function addToSettings(path: string, entry = resolvedMcpEntry()): string | undefined {
  let settings: Json = {};
  try {
    const parsed: unknown = JSON.parse(NodeFS.readFileSync(path, "utf8"));
    if (!isRecord(parsed)) return INVALID;
    settings = parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return INVALID;
  }
  const servers = settings.mcpServers ?? {};
  if (!isRecord(servers)) return INVALID;
  const before = isRecord(servers[NAME]) ? servers[NAME] : {};
  const transport = isRecord(before.transport)
    ? before.transport
    : { type: "stdio", command: entry.command, args: entry.args };
  if (transport.type !== "stdio") return `it has a ${NAME} that is not started from here`;
  const args = [...listOf(transport.args)];
  const chrome = entry.args.indexOf("--chrome");
  if (chrome >= 0) {
    const before = args.indexOf("--chrome");
    if (before >= 0) args.splice(before, 2);
    args.push(...entry.args.slice(chrome));
  }
  const env = [...listOf(transport.env)];
  if (!env.some((variable) => isRecord(variable) && variable.name === HOST.name)) env.push(HOST);
  const server = { enabled: before.enabled ?? true, transport: { ...transport, args, env } };
  const dir = NodePath.dirname(path);
  NodeFS.mkdirSync(dir, { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  const mcpServers = { ...servers, [NAME]: server };
  NodeFS.writeFileSync(tmp, `${JSON.stringify({ ...settings, mcpServers }, null, 2)}\n`);
  NodeFS.renameSync(tmp, path);
  return undefined;
}

/** Whether the settings also start Vixi for Chrome by itself. Then an agent gets its tools twice. */
function hasChrome(path: string): boolean {
  const { mcpServers } = JSON.parse(NodeFS.readFileSync(path, "utf8")) as { mcpServers: Json };
  const chrome = mcpServers["vixi-chrome"];
  return isRecord(chrome) && chrome.enabled !== false;
}

export function install(
  options: { readonly write?: boolean; readonly chrome?: string | undefined } = {},
): string {
  const entry = resolvedMcpEntry(options.chrome);
  const lines: string[] = [];
  if (options.write) {
    const home = NodeOS.homedir();
    for (const dir of [".t3", ".vixi"]) {
      const userdata = NodePath.join(home, dir, "userdata");
      if (!NodeFS.existsSync(userdata)) continue;
      const settings = NodePath.join(userdata, "settings.json");
      const problem = addToSettings(settings, entry);
      if (problem) {
        lines.push(`Skipped ${settings}: ${problem}`);
        continue;
      }
      lines.push(`Added ${NAME} to ${settings} (restart T3 Code / Vixi if it was running)`);
      if (options.chrome !== undefined && hasChrome(settings))
        lines.push("Turn vixi-chrome off there: its tools are part of this server now.");
    }
    lines.push("");
  } else {
    lines.push(
      "Register in T3 Code / Vixi via Settings → Tools (or pass --write while the app is closed).",
      `Add ${HOST.name}=${HOST.value} to its environment there.`,
      "",
    );
  }
  const command = [entry.command, ...entry.args].map(shellWord).join(" ");
  lines.push(
    "CLI registration:",
    `  claude mcp add --scope user ${NAME} -- ${command}`,
    `  codex mcp add ${NAME} -- ${command}`,
    "",
    "Any MCP client (JSON):",
    JSON.stringify({ mcpServers: { [NAME]: entry } }, null, 2),
  );
  return lines.join("\n");
}

/** A literal path in the printed registration commands (PowerShell on Windows). */
function shellWord(word: string): string {
  if (/^[a-zA-Z0-9_./-]+$/.test(word)) return word;
  return `'${word.replaceAll("'", process.platform === "win32" ? "''" : "'\\''")}'`;
}
