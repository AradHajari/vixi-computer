// Reading what cua-driver's run_steps and single actions answer.
import type { DriverResult } from "./mcpStdio.ts";

interface StepReport {
  readonly ok?: boolean;
  readonly code?: string;
  readonly message?: string;
  readonly error?: string;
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

/**
 * Whether the driver refused because the app cannot take this input in the background. Only its own code or error counts,
 * never text read from the screen.
 */
export function needsForeground(failure: Failure): boolean {
  return (
    failure.code === "background_unavailable" || /\bbackground_unavailable\b/.test(failure.message)
  );
}

/** The driver's words without its advice about options agents do not have here, and without a sentence it cut short. */
export function tidy(message: string): string {
  const text = message.replace(/ To run it, send the batch again[\s\S]*$/, "").trim();
  return (/\.\.\.$/.test(text) ? text.replace(/(?<=[.:]) [^.:]*\.\.\.$/, "") : text).replace(
    /\.+$/,
    "",
  );
}

/** The window that has the app's keyboard, when that is why the driver sent nothing. */
export function busyWindow(message: string): number | undefined {
  const id = /focused window is Some\((\d+)\)/.exec(message)?.[1];
  return id === undefined ? undefined : Number(id);
}
