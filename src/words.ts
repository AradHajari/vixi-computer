// What the bar and the cursor say, in the user's language: those of Vixi for Chrome, about windows rather than tabs.
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";

import table from "./words.json" with { type: "json" };

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

export type Words = (typeof table)["en"];

const TABLE: Readonly<Record<string, Words>> = table;
const RIGHT_TO_LEFT = new Set(["ar", "fa", "he"]);

export const ENGLISH: Words = table.en;

/** A language tag ("pt-PT", "zh-Hant-TW") to one of the languages of the table, English when there is none for it. */
export function pickLanguage(tag: string): string {
  const [base = "en"] = tag.toLowerCase().split(/[-_]/);
  if (base === "pt") return "pt-BR";
  if (base === "zh") return /hant|tw|hk|mo/i.test(tag) ? "zh-TW" : "zh-CN";
  return TABLE[base] ? base : "en";
}

export interface Language {
  readonly words: Words;
  readonly rtl: boolean;
}

export function languageOf(tag: string): Language {
  const language = pickLanguage(tag);
  return { words: TABLE[language]!, rtl: RIGHT_TO_LEFT.has(language) };
}

/** The language macOS shows its own menus in. The daemon's environment does not say. */
export async function systemLanguage(): Promise<Language> {
  if (process.platform !== "darwin") {
    return languageOf(Intl.DateTimeFormat().resolvedOptions().locale);
  }
  const languages = await execFile("/usr/bin/defaults", ["read", "-g", "AppleLanguages"]).catch(
    () => ({ stdout: "" }),
  );
  return languageOf(/[\w-]{2,}/.exec(languages.stdout)?.[0] ?? "en");
}
