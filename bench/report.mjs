// Turns bench/results/trials.jsonl into the tables of docs/COMPARISON.md:  node bench/report.mjs [results folder]
// Together with what bench:reads and bench:schema left there, it also writes summary.json, which tavix.dev/computer shows.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { SYSTEMS } from "./systems.mjs";
import { TASKS } from "./tasks.mjs";

const folder = process.argv[2] ?? "bench/results";
const all = readFileSync(join(folder, "trials.jsonl"), "utf8")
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

const total = ({ input, cached, output }) => input + cached + output;

/** US dollars per million tokens: the API list prices of Gemini Helium on December 22, 2026. */
const PRICE = { input: 1.5, cached: 0.075, output: 7.5 };
const cost = ({ input, cached, output }) =>
  (input * PRICE.input + cached * PRICE.cached + output * PRICE.output) / 1e6;
const dollars = (amount) => "$" + amount.toFixed(2);
const sum = (some, value) => some.reduce((n, t) => n + value(t), 0);

function report(trials) {
  const systems = Object.keys(SYSTEMS).filter((id) => trials.some((t) => t.system === id));
  const tasks = Object.keys(TASKS).filter((id) => trials.some((t) => t.task === id));
  const of = (system, task) =>
    trials.filter((t) => t.system === system && (!task || t.task === task));
  const passed = (some) => `${some.filter((t) => t.pass).length}/${some.length}`;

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
        row("Tool calls that failed", (some) => sum(some, (t) => t.errors)),
        row("Tokens per trial, median (range)", (some) =>
          range(
            some.map((t) => total(t.tokens)),
            thousands,
          ),
        ),
        row("API cost per trial, median (range)", (some) =>
          range(
            some.map((t) => cost(t.tokens)),
            dollars,
          ),
        ),
        row(
          "Trials in which another window came to the front",
          (some) => `${some.filter((t) => t.person.switches.length > 0).length}/${some.length}`,
        ),
        row("Seconds the person's window was not in front", (some) =>
          (sum(some, (t) => t.person.away) / 1000).toFixed(1),
        ),
        row("Times the pointer moved by itself", (some) => sum(some, (t) => t.person.jumps)),
        ...(trials.some((t) => t.typing)
          ? [
              row(
                "Keys lost",
                (some) =>
                  `${sum(some, (t) => t.person.sent - t.person.landed)} of ${sum(some, (t) => t.person.sent)}`,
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

/** What one system did in some trials. Times, calls and tokens are medians, what the person noticed is a sum. */
function facts(some) {
  const seen = some.filter((t) => t.person);
  return {
    trials: some.length,
    passed: some.filter((t) => t.pass).length,
    seconds: median(some.map((t) => t.seconds)),
    toolSeconds: median(some.map((t) => t.toolSeconds)),
    calls: median(some.map((t) => t.calls)),
    tokens: median(some.map((t) => total(t.tokens))),
    cost: median(some.map((t) => cost(t.tokens))),
    failedCalls: sum(some, (t) => t.errors),
    switched: seen.filter((t) => t.person.switches.length > 0).length,
    away: sum(seen, (t) => t.person.away),
    jumps: sum(seen, (t) => t.person.jumps),
    sent: sum(seen, (t) => t.person.sent),
    landed: sum(seen, (t) => t.person.landed),
  };
}
const systems = Object.keys(SYSTEMS);
const bySystem = (trials) =>
  Object.fromEntries(
    systems.flatMap((id) => {
      const some = trials.filter((t) => t.system === id);
      return some.length > 0 ? [[id, facts(some)]] : [];
    }),
  );
const watching = all.filter((t) => !t.typing);
const read = (name) => JSON.parse(readFileSync(join(folder, name), "utf8"));
const summary = {
  systems: Object.fromEntries(systems.map((id) => [id, SYSTEMS[id].name])),
  tasks: Object.entries(TASKS).map(([id, { title, apps }]) => ({
    title,
    apps,
    results: bySystem(watching.filter((t) => t.task === id)),
  })),
  all: bySystem(watching),
  typing: bySystem(all.filter((t) => t.typing)),
  schema: Object.fromEntries(read("schema.json").map((row, i) => [systems[i], row])),
  reads: Object.values(Object.groupBy(read("reads.json"), ({ window }) => window)).map((rows) => ({
    window: rows[0].window,
    tokens: Object.fromEntries(rows.map(({ system, tokens }) => [system, tokens])),
    text: Object.fromEntries(rows.map(({ system, text }) => [system, text])),
  })),
};
writeFileSync(join(folder, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
