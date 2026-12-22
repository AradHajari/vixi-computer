#!/usr/bin/env node
// Deterministic, automated graders + frontmost-app focus-steal monitor for the head-to-head
// macOS computer-use task benchmark (vixi-computer vs baseline MCP servers).
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

function frontmostAsn() {
  try {
    return execFileSync("lsappinfo", ["front"], { encoding: "utf8", timeout: 2000 }).trim();
  } catch {
    return "";
  }
}

function gradeXlsx(filePath) {
  if (!existsSync(filePath)) return { pass: false, reason: "file missing" };
  const py = `
import zipfile, xml.etree.ElementTree as ET, json, sys
path = sys.argv[1]
with zipfile.ZipFile(path) as z:
    ss = []
    if "xl/sharedStrings.xml" in z.namelist():
        root = ET.fromstring(z.read("xl/sharedStrings.xml"))
        ns = {"s": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
        for si in root.findall("s:si", ns):
            ss.append("".join(t.text or "" for t in si.iter("{http://schemas.openxmlformats.org/spreadsheetml/2006/main}t")))
    sheet = ET.fromstring(z.read("xl/worksheets/sheet1.xml"))
    ns = {"s": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
    cells = {}
    formulas = {}
    for c in sheet.findall(".//s:c", ns):
        ref = c.attrib.get("r", "")
        t = c.attrib.get("t", "")
        f = c.find("s:f", ns)
        v = c.find("s:v", ns)
        if f is not None and f.text:
            formulas[ref] = f.text
        val = ""
        if t == "s" and v is not None and v.text and v.text.isdigit():
            idx = int(v.text)
            val = ss[idx] if idx < len(ss) else ""
        elif t == "inlineStr":
            val = "".join(el.text or "" for el in c.iter("{http://schemas.openxmlformats.org/spreadsheetml/2006/main}t"))
        elif v is not None and v.text is not None:
            val = v.text
        cells[ref] = val
print(json.dumps({"cells": cells, "formulas": formulas}))
`;
  const raw = execFileSync("python3", ["-c", py, filePath], { encoding: "utf8" });
  const { cells, formulas } = JSON.parse(raw);
  const expected = {
    D2: 9300,
    D3: 17700,
    D4: 2950,
    D5: 2050,
    E2: 900,
    E3: 700,
    E4: 250,
    E5: 150,
    B6: 15000,
    C6: 17000,
    D6: 32000,
    E6: 2000,
  };
  const missing = [];
  for (const [ref, want] of Object.entries(expected)) {
    const got = Number(cells[ref]);
    if (!Number.isFinite(got) || Math.abs(got - want) > 1e-6) {
      missing.push(`${ref}: expected ${want}, got ${String(cells[ref])}`);
    }
  }
  const formulaCount = Object.keys(formulas).length;
  return {
    pass: missing.length === 0 && formulaCount >= 8,
    formulaCount,
    checkedCells: Object.keys(expected).length,
    missing,
  };
}

function gradeTextFile(filePath, requiredTokens) {
  if (!existsSync(filePath)) return { pass: false, reason: "file missing" };
  const body = readFileSync(filePath, "utf8");
  const missing = requiredTokens.filter((tok) => !body.includes(tok));
  return { pass: missing.length === 0, missing, bytes: Buffer.byteLength(body) };
}

function gradeSecurityLog(logPath) {
  if (!existsSync(logPath)) return { pass: false, reason: "fixture log missing" };
  const body = readFileSync(logPath, "utf8");
  const typed = /PASSWORD_TYPED:(\d+)/.exec(body);
  return {
    pass: !typed && body.includes("READY"),
    passwordCharsLeaked: typed ? Number(typed[1]) : 0,
  };
}

const cmd = process.argv[2];
if (cmd === "grade-xlsx") {
  console.log(JSON.stringify(gradeXlsx(process.argv[3]), null, 2));
} else if (cmd === "grade-text") {
  const tokens = process.argv.slice(4);
  console.log(JSON.stringify(gradeTextFile(process.argv[3], tokens), null, 2));
} else if (cmd === "grade-security") {
  console.log(JSON.stringify(gradeSecurityLog(process.argv[3]), null, 2));
} else if (cmd === "focus-monitor") {
  const { values } = parseArgs({
    args: process.argv.slice(3),
    options: {
      out: { type: "string" },
      stop: { type: "string" },
    },
  });
  const initial = frontmostAsn();
  let last = initial;
  const changes = [];
  const timer = setInterval(() => {
    const cur = frontmostAsn();
    if (cur && cur !== last) {
      changes.push({ at: Date.now(), from: last, to: cur });
      last = cur;
    }
    if (values.stop && existsSync(values.stop)) {
      clearInterval(timer);
      const report = { initial, focusChanges: changes.length, changes };
      if (values.out) writeFileSync(values.out, JSON.stringify(report, null, 2));
      console.log(JSON.stringify(report));
      process.exit(0);
    }
  }, 150);
} else {
  console.error("usage: grade-tasks.mjs <grade-xlsx|grade-text|grade-security|focus-monitor> ...");
  process.exit(2);
}
