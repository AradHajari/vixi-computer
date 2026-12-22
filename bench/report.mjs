// Turns bench/results/trials.jsonl into the tables of docs/COMPARISON.md:  node bench/report.mjs [results folder]
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { SYSTEMS } from "./systems.mjs";
import { TASKS } from "./tasks.mjs";

const all = readFileSync(join(process.argv[2] ?? "bench/results", "trials.jsonl"), "utf8")
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line));

const sorted = (values) => [...values].sort((a, b) => a - b);
const median = (values) => {
  const s = sorted(values);
  const middle = s.length / 2;
  return s.length % 2 ? s[Math.floor(middle)] : (s[middle - 1] + s[middle]) / 2;
};
const range = (values, show = Math.round) =>
  `${show(median(values))} (${show(Math.min(...values))}–${show(Math.max(...values))})`;
const thousands = (tokens) => `${Math.round(tokens / 1000)}k`;
const table = (head, rows) =>
  [head, head.map((_, i) => (i ? "---:" : "---")), ...rows]
    .map((r) => `| ${r.join(" | ")} |`)
    .join("\n");

function report(trials) {
  const systems = Object.keys(SYSTEMS).filter((id) => trials.some((t) => t.system === id));
  const tasks = Object.keys(TASKS).filter((id) => trials.some((t) => t.task === id));
  const of = (system, task) =>
    trials.filter((t) => t.system === system && (!task || t.task === task));
  const passed = (some) => `${some.filter((t) => t.pass).length}/${some.length}`;
  const total = ({ input, cached, output }) => input + cached + output;

  const names = systems.map((id) => SYSTEMS[id].name);
  console.log(
    table(
      ["Passed", ...names],
      [
        ...tasks.map((task) => [TASKS[task].title, ...systems.map((s) => passed(of(s, task)))]),
        ["**All**", ...systems.map((s) => `**${passed(of(s))}**`)],
      ],
    ),
  );
  console.log();
  console.log(
    table(
      ["Seconds, median (range); calls", ...names],
      tasks.map((task) => [
        TASKS[task].title,
        ...systems.map((s) => {
          const some = of(s, task);
          return `${range(some.map((t) => t.seconds))}; ${range(some.map((t) => t.calls))}`;
        }),
      ]),
    ),
  );
  console.log();
  const row = (title, value) => [
    title,
    ...systems.map((s) => value(of(s).filter((t) => t.person))),
  ];
  const sum = (some, value) => some.reduce((n, t) => n + value(t.person), 0);
  console.log(
    table(
      ["All trials", ...names],
      [
        row("Seconds in the tools per trial, median (range)", (some) =>
          range(
            some.map((t) => t.toolSeconds),
            (seconds) => seconds.toFixed(1),
          ),
        ),
        row("Tool calls that failed", (some) => some.reduce((n, t) => n + t.errors, 0)),
        row("Tokens per trial, median (range)", (some) =>
          range(
            some.map((t) => total(t.tokens)),
            thousands,
          ),
        ),
        row(
          "Trials in which another window came to the front",
          (some) => `${some.filter((t) => t.person.switches.length > 0).length}/${some.length}`,
        ),
        row("Seconds the person's window was not in front", (some) =>
          (sum(some, (p) => p.away) / 1000).toFixed(1),
        ),
        row("Times the pointer moved by itself", (some) => sum(some, (p) => p.jumps)),
        ...(trials.some((t) => t.typing)
          ? [
              row(
                "Keys lost",
                (some) => `${sum(some, (p) => p.sent - p.landed)} of ${sum(some, (p) => p.sent)}`,
              ),
            ]
          : []),
      ],
    ),
  );
}

for (const typing of new Set(all.map((t) => t.typing))) {
  console.log(
    `\n## ${typing ? `The person types ${typing} keys a second` : "The person only watches"}\n`,
  );
  report(all.filter((t) => t.typing === typing));
}
