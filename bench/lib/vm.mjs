// macOS virtual machines run by tart (https://tart.run). Everything the benchmark and the demos do happens in one of these,
// never on the desktop of the person who runs them. TART and TART_HOME choose the binary and where the images are.
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const TART = process.env.TART ?? "tart";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Where the VM sees the folder that is shared with it. */
export const SHARE = "/Volumes/My Shared Files/share";
const PATH =
  "export PATH=/opt/homebrew/opt/node@24/bin:/opt/homebrew/bin:$HOME/.npm-global/bin:$PATH";

/** Command and arguments that run a shell line in the VM's desktop session, with stdin and stdout attached. */
export const inside = (vm, line) => [
  TART,
  ["exec", "-i", vm, "/bin/zsh", "-lc", `${PATH}; ${line}`],
];

export async function exec(vm, line, seconds = 60) {
  const [command, args] = inside(vm, line);
  const child = run(command, args, { timeout: seconds * 1000, maxBuffer: 1 << 26 });
  child.child.stdin?.end();
  return (await child).stdout.trim();
}

/** A copy of an image, booted without a screen and ready for commands. Copies share the original's disk blocks. */
export async function boot(image, name, share) {
  await destroy(name);
  await run(TART, ["clone", image, name]);
  const vm = spawn(
    TART,
    ["run", name, "--no-graphics", "--no-audio", "--no-clipboard", `--dir=share:${share}`],
    {
      stdio: "ignore",
    },
  );
  for (const until = Date.now() + 300_000; ;) {
    const ready = await exec(name, `pgrep -x Finder && ls '${SHARE}' | head -1`, 5).catch(() => "");
    if (ready.includes("\n")) return vm;
    if (Date.now() > until || vm.exitCode !== null) {
      await destroy(name);
      throw new Error(`${name} did not boot`);
    }
    await sleep(1000);
  }
}

export async function destroy(name) {
  await run(TART, ["stop", name, "--timeout", "5"]).catch(() => undefined);
  await run(TART, ["delete", name]).catch(() => undefined);
}
