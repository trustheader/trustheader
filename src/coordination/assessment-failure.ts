// Reserve one D1 batch's documented 30 s query budget plus 1 s for the caller.
export const ASSESSMENT_D1_BUDGET_MS = 31_000;

export class AssessmentDeadlineError extends Error {
  constructor() {
    super("Assessment execution was aborted.");
    this.name = "AssessmentDeadlineError";
  }
}

class AssessmentD1TimeoutError extends Error {
  constructor(cause: unknown) {
    super("Assessment D1 operation timed out.", { cause });
    this.name = "AssessmentD1TimeoutError";
  }
}

export function assessmentFailureCode(error: unknown): string {
  if (error instanceof AssessmentDeadlineError) return "deadline-exceeded";
  if (error instanceof AssessmentD1TimeoutError) return "d1-timeout";
  return "handler-threw";
}

/** Only attribute timeouts to D1 when the rejected operation came from that binding. */
export async function fromAssessmentD1<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error: unknown) {
    let cause = error;
    // The D1 binding can wrap a storage error in an Error with a cause.
    for (let depth = 0; depth < 4 && cause instanceof Error; depth += 1) {
      if (
        cause.name === "TimeoutError" ||
        /\b(?:timed out|timeout|time limit exceeded|deadline exceeded)\b/iu.test(cause.message)
      ) {
        throw new AssessmentD1TimeoutError(error);
      }
      cause = cause.cause;
    }
    throw error;
  }
}
