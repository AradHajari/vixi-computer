// Reading what cua-driver's run_steps and single actions answer.
import type { DriverResult } from "./mcpStdio.ts";

interface StepReport {
  readonly ok?: boolean;
  readonly code?: string;
  readonly message?: string;
  readonly error?: string;
  readonly effect?: string;
  readonly committed?: string;
}

export interface Failure {
  readonly code: string;
  readonly message: string;
}

const steps = (result: DriverResult) =>
  Array.isArray(result.data.steps) ? (result.data.steps as ReadonlyArray<StepReport>) : [];

/** What went wrong, or undefined when the step ran. */
export function failureOf(result: DriverResult): Failure | undefined {
  const report = steps(result).find((step) => step.ok === false);
  if (!result.isError && !report && typeof result.data.failed_step !== "number") return undefined;
  const refusal = result.data.refusal as { code?: string } | undefined;
  const code = report?.code ?? refusal?.code ?? result.data.code;
  return {
    code: typeof code === "string" ? code : "",
    message: report?.message ?? report?.error ?? (result.text || "the action failed"),
  };
}

/** Whether cua-driver sent the step without readback verification (`unverifiable`, `suspected_noop`, or `unproven` commit). */
export function isUnverified(result: DriverResult): boolean {
  return steps(result).some((step) => {
    if (step.ok === false) return false;
    if (step.effect === "unverifiable" || step.effect === "suspected_noop") return true;
    if (step.committed === "unproven" || step.committed === "not_committed") return true;
    const msg = step.message ?? "";
    return /^Sent,\s*(?:effect not verified|but probably had no effect)\b/i.test(msg);
  });
}

/** Whether the driver refused because the app cannot take this input in the background. Only its own code or error counts,
 * never text read from the screen.
 */
export function needsForeground(failure: Failure): boolean {
  return (
    failure.code === "background_unavailable" || /\bbackground_unavailable\b/.test(failure.message)
  );
}

/** The driver's words without its advice about options agents do not have here, and without a sentence it cut short. */
export function tidy(message: string): string {
  const text = message
    .replace(/ To run it, send the batch again[\s\S]*$/, "")
    .replaceAll("element_token", "ref")
    .trim();
  return (/\.\.\.$/.test(text) ? text.replace(/(?<=[.:]) [^.:]*\.\.\.$/, "") : text).replace(
    /[.:]+$/,
    "",
  );
}

/** What a step names is not in its window. */
export const NOT_THERE = "not_there";

/** Whether a step did nothing because its window or what it names is not there, or something else has the app's keyboard. */
export const notSent = ({ code, message }: Failure): boolean =>
  code === NOT_THERE ||
  /\bwindow_not_found\b|is not a live window|focused window is Some\(/.test(message);

/** Whether an app kept what a field had, though it said that it would take another text. */
export const isIgnored = ({ message }: Failure): boolean => /set_value did not take/.test(message);

/** Whether the driver did not go to some cells by a sheet's address field, because it only does so for one. */
export const isAddressRefused = ({ message }: Failure): boolean =>
  /set_value on the .* takes one cell address/.test(message);

/** What a menu has instead of the item asked for, and which part of the path that is. */
export function menuItems({ message }: Failure): { at: number; items: string[] } | undefined {
  const [, at, items] =
    /path segment (\d+) .* was not found under .*? Items there: ("[^"]*"(?:, "[^"]*")*)/.exec(
      message,
    ) ?? [];
  return items === undefined
    ? undefined
    : { at: Number(at), items: [...items.matchAll(/"([^"]*)"/g)].map(([, item]) => item!) };
}

/** Whether the keyboard was not where text is wanted, and none of it was typed. */
export const isUntyped = ({ message }: Failure): boolean => /delivered 0 of \d/.test(message);

/**
 * Whether the driver missed some of a text. It goes by how much longer the field got, which is less than the text, or nothing,
 * where that has taken the place of a selection.
 */
export const isShort = ({ message }: Failure): boolean => /delivered \d+ of \d/.test(message);

/**
 * Whether the driver took a window for one that is not on the screen, and typed nothing. It does so where an app lists a
 * window twice, as Safari does beside its suggestions.
 */
export const isTakenForHidden = ({ message }: Failure): boolean =>
  /\bminimized_or_hidden_window\b/.test(message);

/** Whether something did not get the keyboard, so that the keys for it were not sent. Some apps only move it in the front. */
export const isElsewhere = ({ message }: Failure): boolean =>
  /did not become focused|did not take focus|neither that click nor .* gave it keyboard focus/.test(
    message,
  );

/** Of a click that ran: that what was clicked on did not get the keyboard, if the driver says so. */
export function missOf(result: DriverResult): Failure | undefined {
  const [message = ""] = steps(result).map((step) => step.message);
  return isElsewhere({ code: "", message }) ? { code: "", message } : undefined;
}

/** Whether the driver did not find something inside its window, as what is scrolled out of sight. */
export const isOutside = ({ code, message }: Failure): boolean =>
  /\belement_outside_target_window\b/.test(`${code} ${message}`);

/** Whether the driver has forgotten the read a token is from. */
export const isStale = ({ message }: Failure): boolean => /element_token is stale/.test(message);

/** Whether an app took a press and did not answer in time (kAXErrorCannotComplete), as one that is busy with a dialog does. */
export const isUnanswered = ({ message }: Failure): boolean =>
  /AXUIElementPerformAction\(\w+\) returned -25204/.test(message);

/** The window that has the app's keyboard, when that is why the driver sent nothing. */
export function busyWindow(message: string): number | undefined {
  const id = /focused window is Some\((\d+)\)/.exec(message)?.[1];
  return id === undefined ? undefined : Number(id);
}
