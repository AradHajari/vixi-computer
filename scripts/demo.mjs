// Records a demo: a coding agent works in real apps through Vixi, in a fresh copy of a macOS virtual machine. The video is
// the VM's screen as macOS records it, at its original speed, from the agent's first call to its last: only the waits before
// and after are cut. The GIF is the same video, faster.
//
//   node scripts/demo.mjs sheet|painting|housing --image <tart image> --share <folder> [--out demo-out] [--model <model>]
//                         [--seconds 1800] [--gif 8]
//
// The image has LibreOffice, Krita and Blender, and is set up with bench/vm/install.sh. Needs tart, ffmpeg and the model's CLI
// (`agy` or `claude`). What the agent made is in the output folder under "Desktop".
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { runAgent } from "../bench/lib/agent.mjs";
import { SHARE, boot, destroy, exec, inside } from "../bench/lib/vm.mjs";

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    image: { type: "string" },
    share: { type: "string" },
    out: { type: "string", default: "demo-out" },
    model: { type: "string" },
    seconds: { type: "string", default: "1800" },
    gif: { type: "string", default: "8" },
  },
});
/** Who works in each scene. */
const MODELS = {
  sheet: "gemini-helium-high",
  painting: "gemini-helium-high",
  housing: "claude-sonnet-5-6",
};
const [scene] = positionals;
const model = opt.model ?? MODELS[scene];
if (!MODELS[scene] || !opt.image || !opt.share) {
  const scenes = Object.keys(MODELS).join("|");
  console.error(`usage: node scripts/demo.mjs ${scenes} --image <tart image> --share <folder>`);
  process.exit(2);
}
const root = fileURLToPath(new URL("..", import.meta.url));
const out = resolve(opt.out, scene);
const vm = `vixi-demo-${scene}`;
const seconds = Number(opt.seconds);
const ffmpeg = (...args) =>
  execFileSync(process.env.FFMPEG ?? "ffmpeg", ["-v", "error", "-y", ...args]);

const files = join(resolve(opt.share), vm);
cpSync(join(root, "scripts/demo"), files, { recursive: true });
copyFileSync(join(root, "bench/lib/mcp.mjs"), join(files, "mcp.mjs"));
for (const program of ["scripts/demo/record", "bench/vm/user"]) {
  const binary = join(files, program.split("/").at(-1));
  execFileSync("swiftc", ["-O", join(root, `${program}.swift`), "-o", binary]);
}
mkdirSync(out, { recursive: true });

const demo = `${SHARE}/${vm}`;
/** Seconds that the result stays in the picture. */
const REST = 5;
let cut;
await boot(opt.image, vm, resolve(opt.share));
try {
  console.log(await exec(vm, `'${demo}/stage.sh' ${scene}`, 90));
  await exec(vm, `'${demo}/record' ~/demo.mov >~/record.log 2>&1 & sleep 2; cat ~/record.log`);
  // Somebody has work of their own to do.
  const person = exec(
    vm,
    `sleep 6; '${demo}/user' write ${seconds} '${demo}/${scene}-notes.txt'`,
    seconds,
  );
  person.catch(() => undefined);
  const run = await runAgent({
    out: join(out, "run"),
    model,
    seconds,
    prompt: readFileSync(join(root, `scripts/demo/${scene}.txt`), "utf8"),
    server: inside(vm, "vixi-computer mcp"),
  });
  console.log(run);
  // The last frames show the result at rest.
  await exec(vm, `pkill -x user; sleep ${REST}; pkill -TERM -x record`);
  // Counted from the end of the recording, which is now.
  const ago = (time) => (Date.now() - time) / 1000;
  cut = { from: ago(run.firstCall) + 1, length: (run.lastCall - run.firstCall) / 1000 + 1 + REST };
  const copy = `cp -R ~/demo.mov ~/Desktop '${demo}/'`;
  const log = await exec(vm, `sleep 3; cat ~/record.log; ${copy}`, 120);
  if (log !== "recording") throw new Error(`the recording did not last: ${log}`);
  for (const made of ["demo.mov", "Desktop"]) {
    cpSync(join(files, made), join(out, made), { recursive: true });
  }
} finally {
  await destroy(vm);
  rmSync(files, { recursive: true, force: true });
}

const [mov, mp4, jpg, gif] = ["demo.mov", "demo.mp4", "demo.jpg", "demo.gif"].map((f) =>
  join(out, f),
);
ffmpeg(
  ...["-sseof", `-${cut.from}`, "-t", String(cut.length), "-i", mov],
  ...["-vf", "fps=30,scale=1440:-2:flags=lanczos", "-c:v", "libx264", "-preset", "slow"],
  ...["-crf", "23", "-pix_fmt", "yuv420p", "-movflags", "+faststart", mp4],
);
ffmpeg("-sseof", "-3", "-i", mp4, "-frames:v", "1", "-q:v", "3", jpg);
const palette =
  "split[a][b];[a]palettegen=max_colors=128[p];[b][p]paletteuse=dither=none:diff_mode=rectangle";
ffmpeg("-i", mp4, "-vf", `setpts=PTS/${opt.gif},fps=8,scale=960:-2:flags=lanczos,${palette}`, gif);
console.log(`done: ${out}`);
