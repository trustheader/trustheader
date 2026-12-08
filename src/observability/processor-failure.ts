import { ExternalDependencyFailure, InternalFailure, MalformedInput } from "../shared/errors";

const D1_MESSAGES = {
  overloaded: "D1 was overloaded.",
  internal: "D1 reported an internal error.",
  timeout: "D1 timed out.",
  unknown: "D1 operation failed.",
} as const;
type D1Code = keyof typeof D1_MESSAGES;

const D1_ERROR_PREFIX =
  /^(?:D1_(?:ERROR|EXEC_ERROR|TYPE_ERROR|COLUMN_NOTFOUND|SESSION_ERROR)|D1 (?:DB|database|query))\b/iu;
const SAFE_MESSAGES = new Set([
  "inbound evidence retention backlog measurement is invalid",
  "inbound evidence retention D1 mutation result is invalid",
  "inbound evidence retention target is invalid",
  "report-detail retention remained backlogged after the bounded cycle",
  "pre-resolution retention remained backlogged after the bounded cycle",
]);

type FailureEvent =
  | `${string}-failed`
  | "reference-data-refreshed"
  | "inbound-evidence-dead-letter-terminal-failure";

interface FailureContext {
  readonly cron?: string;
  readonly attempts?: number;
  readonly dataset?:
    | "iptoasn"
    | "public-suffix-list"
    | "sending-platform-catalogue"
    | "sending-platform-spf";
}

function d1Code(error: unknown): D1Code | undefined {
  let current = error;
  let isD1 = false;
  // Runtime D1 errors can put the useful detail in Error.cause. Bound both the
  // walk and the text examined; neither the text nor the cause leaves this helper.
  for (let depth = 0; depth < 4; depth += 1) {
    const message = current instanceof Error ? current.message : current;
    const prefix =
      typeof message === "string" ? (message.slice(0, 512).split(/\r?\n/u, 1)[0] ?? "") : "";
    isD1 ||=
      D1_ERROR_PREFIX.test(prefix) ||
      (current instanceof ExternalDependencyFailure && current.dependency === "d1");
    if (isD1) {
      if (/\boverloaded\b/iu.test(prefix)) return "overloaded";
      if (/\b(?:timed out|timeout|time limit)\b/iu.test(prefix)) return "timeout";
      if (/\binternal (?:error|failure)\b/iu.test(prefix)) return "internal";
    }
    if (!(current instanceof Error)) break;
    current = current.cause;
  }
  return isD1 ? "unknown" : undefined;
}

function errorClass(error: Error): string {
  if (error instanceof ExternalDependencyFailure) return "ExternalDependencyFailure";
  if (error instanceof InternalFailure) return "InternalFailure";
  if (error instanceof MalformedInput) return "MalformedInput";
  if (error instanceof TypeError) return "TypeError";
  if (error instanceof RangeError) return "RangeError";
  if (error instanceof SyntaxError) return "SyntaxError";
  return "Error";
}

export class ProcessorJobTimeout extends Error {
  constructor(readonly timeBudgetMs: number) {
    super("Daily processor job exceeded its time budget.");
  }
}

function failureFields(error: unknown) {
  try {
    if (error instanceof ProcessorJobTimeout) {
      return {
        errorClass: "ProcessorJobTimeout",
        errorMessage: "Daily processor job exceeded its time budget.",
        errorCode: "job-timeout",
        timeBudgetMs: error.timeBudgetMs,
      };
    }
    const code = d1Code(error);
    if (code !== undefined) {
      return { errorClass: "D1Error", errorMessage: D1_MESSAGES[code], errorCode: code };
    }
    // Truncation and address redaction cannot protect arbitrary report text or
    // SQL bind values. Only emit fixed diagnostics, never a runtime error name,
    // stack, cause or free-form message.
    if (error instanceof Error) {
      const message = error.message;
      return {
        errorClass: errorClass(error),
        errorMessage: SAFE_MESSAGES.has(message) ? message : "Unexpected processor error.",
      };
    }
  } catch {
    // Even an exception with a throwing getter must not break failure handling.
  }
  return { errorClass: "Unknown", errorMessage: "Non-Error value thrown." };
}

/** Emit a processor failure without copying exception data into logs. */
export function logProcessorFailure(
  event: FailureEvent,
  error: unknown,
  startedAt: number,
  { cron, attempts, dataset }: FailureContext = {},
): void {
  const now = Date.now();
  const elapsed = now - startedAt;
  const elapsedMs = Number.isFinite(elapsed)
    ? Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(elapsed)))
    : 0;
  console.error(
    JSON.stringify({
      timestamp: new Date(now).toISOString(),
      event,
      worker: "processor",
      level: "error",
      ...(cron === undefined ? {} : { cron }),
      ...(attempts === undefined ? {} : { attempts }),
      ...(dataset === undefined ? {} : { dataset, status: "unavailable" }),
      ...failureFields(error),
      elapsedMs,
    }),
  );
}
