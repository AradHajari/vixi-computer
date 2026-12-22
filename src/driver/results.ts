// Reading what cua-driver's run_steps and single actions answer.
import type { DriverResult } from "./mcpStdio.ts";

interface StepReport {
  readonly index?: number;
  readonly ok?: boolean;
  readonly code?: string;
  readonly message?: string;
  readonly error?: string;
}

export interface Failure {
  /** The step that failed, counted within the batch that was sent. */
  readonly index: number;
  readonly code: string;
  readonly message: string;
}

const steps = (result: DriverResult) =>
  Array.isArray(result.data.steps) ? (result.data.steps as ReadonlyArray<StepReport>) : [];

/** What went wrong, or undefined when every step ran. */
export function failureOf(result: DriverResult): Failure | undefined {
  const report = steps(result).find((step) => step.ok === false);
  const failed = result.data.failed_step;
  if (!result.isError && !report && typeof failed !== "number") return undefined;
  const refusal = result.data.refusal as { code?: string } | undefined;
  const code = report?.code ?? refusal?.code ?? result.data.code;
  return {
    index: typeof failed === "number" ? failed : (report?.index ?? 0),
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
