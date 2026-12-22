// The comparison: every system does every task several times, in random order, each time in a fresh copy of the same VM.
//
//   node bench/build.mjs <dir>      once, for the files that go into the VM
//   node bench/run.mjs --image vixi-base --share <dir> [--trials 3] [--parallel 2] [--seconds 600] [--typing 0]
//                      [--systems vixi,cua] [--tasks sheet,canvas] [--model gemini-helium-high] [--out bench/results]
//
// A stand-in for the person at the Mac (bench/vm/user.swift) keeps a window of its own in front. It only watches, or with
// --typing <keys/s> types all the time: what it notices is the "disturbance" part of the results.
// Results go to <out>/trials.jsonl, one line per trial as it ends; a trial that is already there is not run again.
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { runAgent } from "./lib/agent.mjs";
import { SHARE, boot, destroy, exec, inside } from "./lib/vm.mjs";
import { SYSTEMS } from "./systems.mjs";
import { TASKS } from "./tasks.mjs";

const { values: opt } = parseArgs({
  options: {
    image: { type: "string" },
    share: { type: "string" },
    trials: { type: "string", default: "3" },
    parallel: { type: "string", default: "2" },
    seconds: { type: "string", default: "600" },
    typing: { type: "string", default: "0" },
    systems: { type: "string", default: Object.keys(SYSTEMS).join(",") },
    tasks: { type: "string", default: Object.keys(TASKS).join(",") },
    model: { type: "string", default: "gemini-helium-high" },
    out: { type: "string", default: "bench/results" },
  },
});
if (!opt.image || !opt.share) {
  console.error("usage: node bench/run.mjs --image <tart image> --share <folder shared with it>");
  process.exit(2);
}
const out = resolve(opt.out);
const share = resolve(opt.share);
const typing = Number(opt.typing);
const log = join(out, "trials.jsonl");
mkdirSync(join(out, "raw"), { recursive: true });
const done = new Set(
  existsSync(log)
    ? readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line).id)
    : [],
);

const queue = [];
for (const system of opt.systems.split(",")) {
  for (const task of opt.tasks.split(",")) {
    for (let n = 1; n <= Number(opt.trials); n++) {
      const id = `${task}-${system}${typing ? "-typing" : ""}-${n}`;
      if (!done.has(id)) queue.push({ id, system, task });
    }
  }
}
for (let i = queue.length - 1; i > 0; i--) {
  const j = Math.floor(Math.random() * (i + 1));
  [queue[i], queue[j]] = [queue[j], queue[i]];
}
console.log(`${queue.length} trials to run`);

async function trial({ id, system, task }, vm) {
  const { command } = SYSTEMS[system];
  const { prompt, collect, grade } = TASKS[task];
  const files = join(share, "out", id);
  rmSync(files, { recursive: true, force: true });
  mkdirSync(files, { recursive: true });
  await boot(opt.image, vm, share);
  try {
    const ready = await exec(vm, `'${SHARE}/bench/prepare.sh' ${task}`, 600);
    if (!ready.endsWith("ready")) throw new Error(`prepare: ${ready}`);
    const report = `~/user.json`;
    const seconds = Number(opt.seconds);
    // It ends by itself, so nothing has to outlive this command.
    const person = exec(
      vm,
      `'${SHARE}/bench/user' sit ${seconds + 60} ${typing} ${report}`,
      seconds + 90,
    );
    person.catch(() => undefined);
    await exec(vm, "sleep 3");
    const raw = join(out, "raw", id);
    const run = await runAgent({
      out: raw,
      model: opt.model,
      seconds,
      prompt,
      server: inside(vm, command),
    });
    const wanted = collect.map((file) => `~/Desktop/'${file}'`).join(" ");
    const seen = await exec(
      vm,
      `pkill -x user; sleep 1; screencapture -x '${SHARE}/out/${id}/screen.png'; cp ${wanted} '${SHARE}/out/${id}/' 2>/dev/null; cat ${report}`,
    ).catch(() => "null");
    let verdict;
    try {
      verdict = grade(files);
    } catch (error) {
      verdict = { pass: false, detail: String(error.message).split("\n")[0].slice(0, 200) };
    }
    return { id, system, task, typing, ...verdict, ...run, person: JSON.parse(seen) };
  } finally {
    await destroy(vm);
  }
}

async function worker(n) {
  for (let next = queue.shift(); next; next = queue.shift()) {
    try {
      const result = await trial(next, `vixi-bench-${n}`);
      appendFileSync(log, `${JSON.stringify(result)}\n`);
      const { id, pass, detail, seconds, calls } = result;
      console.log(
        `${pass ? "pass" : "FAIL"} ${id}: ${detail} (${Math.round(seconds)} s, ${calls} calls)`,
      );
    } catch (error) {
      console.log(`not counted, the VM failed: ${next.id}: ${error.message.split("\n")[0]}`);
      next.tries = (next.tries ?? 0) + 1;
      if (next.tries < 3) queue.push(next);
    }
  }
}
await Promise.all(Array.from({ length: Number(opt.parallel) }, (_, n) => worker(n + 1)));
