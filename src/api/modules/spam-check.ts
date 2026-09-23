import { authenticateAccessRequest } from "../../security/access";
import { defaultFetch } from "../../shared/fetcher";
import { apiAccessErrorResponse, apiError, apiSuccess } from "../http";
import type { ApiHandlerDependencies, ApiRouteDescriptor } from "../routes";

export const SPAM_CHECK_PATH = "/api/v1/spam-check";
export const POSTMARK_SPAMCHECK_URL = "https://spamcheck.postmarkapp.com/filter";
export const MAX_SPAM_CHECK_BYTES = 10 * 1024 * 1024;
const SPAM_CHECK_TIMEOUT_MS = 10_000;

export interface SpamCheckRule {
  readonly name: string | null;
  readonly score: number;
  readonly description: string;
}

export interface SpamCheckResult {
  readonly score: number;
  readonly rules: readonly SpamCheckRule[];
  readonly report: string;
}

export interface SpamCheckDependencies extends ApiHandlerDependencies {
  /** Test-only seam; production uses the fixed unauthenticated Postmark endpoint. */
  readonly spamCheck?: {
    readonly fetch?: typeof fetch;
    readonly endpoint?: string;
  };
}

export const routes: readonly ApiRouteDescriptor[] = [
  { method: "POST", path: "/api/v1/spam-check" },
];

export async function handle(
  request: Request,
  context: SpamCheckDependencies,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== SPAM_CHECK_PATH) return null;

  try {
    await authenticateAccessRequest(request, context.accessEnvironment, context.accessVerification);
  } catch (error) {
    return apiAccessErrorResponse(error);
  }

  if (request.method !== "POST") return methodNotAllowed();
  if ([...url.searchParams].length !== 0 || request.body === null) return invalidRequest();

  const declaredLength = declaredBodyLength(request.headers.get("content-length"));
  if (
    declaredLength === false ||
    (typeof declaredLength === "number" && declaredLength > MAX_SPAM_CHECK_BYTES)
  ) {
    return invalidRequest();
  }

  let bytes: Uint8Array;
  try {
    bytes = await readBounded(request.body, MAX_SPAM_CHECK_BYTES);
  } catch {
    return invalidRequest();
  }
  if (
    bytes.byteLength === 0 ||
    (declaredLength !== undefined && bytes.byteLength !== declaredLength)
  ) {
    return invalidRequest();
  }

  let email: string;
  try {
    email = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return invalidRequest();
  }

  const endpoint = context.spamCheck?.endpoint ?? POSTMARK_SPAMCHECK_URL;
  const requestFetch = context.spamCheck?.fetch ?? defaultFetch;
  const signal = AbortSignal.timeout(SPAM_CHECK_TIMEOUT_MS);
  let response: Response;
  try {
    response = await requestFetch(endpoint, {
      method: "POST",
      cache: "no-store",
      redirect: "manual",
      signal,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, options: "long" }),
    });
  } catch (error) {
    logFetchFailure(error, signal);
    return upstreamFailure();
  }

  if (response.status === 429) {
    logUpstreamFailure({ reason: "upstream-status", status: response.status });
    await discardResponse(response);
    return rateLimitedResponse(response.headers.get("retry-after"));
  }
  if (!response.ok) {
    logUpstreamFailure({ reason: "upstream-status", status: response.status });
    await discardResponse(response);
    return upstreamFailure();
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch (error) {
    if (signal.aborted || errorName(error) === "TimeoutError") {
      logUpstreamFailure({ reason: "timeout" });
    } else {
      logUpstreamFailure({ reason: "invalid-json" });
    }
    return upstreamFailure();
  }
  const result = parseSpamCheckResult(payload);
  if (result === null) {
    logUpstreamFailure({
      reason: "invalid-shape",
      keys: isRecord(payload) ? Object.keys(payload).slice(0, 20).map(safeDiagnosticName) : [],
    });
    return upstreamFailure();
  }

  return apiSuccess(result);
}

function logFetchFailure(error: unknown, signal: AbortSignal): void {
  if (signal.aborted || errorName(error) === "TimeoutError") {
    logUpstreamFailure({ reason: "timeout" });
  } else {
    logUpstreamFailure({ reason: "fetch-rejected", errorName: errorName(error) });
  }
}

function errorName(error: unknown): string {
  return error instanceof Error ? safeDiagnosticName(error.name) : "Unknown";
}

function safeDiagnosticName(name: string): string {
  return /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u.test(name) ? name : "[redacted]";
}

function logUpstreamFailure(detail: Record<string, unknown>): void {
  console.error(JSON.stringify({ event: "spam-check-upstream-failure", ...detail }));
}

export function parseSpamCheckResult(value: unknown): SpamCheckResult | null {
  if (!isRecord(value) || value.success !== true) return null;
  const score = numericScore(value.score);
  if (score === null) return null;
  if (typeof value.report !== "string") return null;
  if (!Array.isArray(value.rules)) return null;

  const parsedRules: Omit<SpamCheckRule, "name">[] = [];
  for (const rule of value.rules) {
    if (!isRecord(rule) || typeof rule.description !== "string") return null;
    const ruleScore = numericScore(rule.score);
    if (ruleScore === null) return null;
    parsedRules.push({ score: ruleScore, description: rule.description });
  }

  const reportRows = parseReportRows(value.report);
  const matches = parsedRules.map((rule) =>
    reportRows.flatMap((row, index) => (sameRule(rule, row) ? [index] : [])),
  );
  const rules = parsedRules.map((rule, index): SpamCheckRule => {
    const candidate = matches[index];
    const reportIndex = candidate?.length === 1 ? candidate[0] : undefined;
    const uniquelyClaimed =
      reportIndex !== undefined &&
      matches.filter((otherMatches) => otherMatches.includes(reportIndex)).length === 1;
    return {
      ...rule,
      name: uniquelyClaimed ? (reportRows[reportIndex]?.name ?? null) : null,
    };
  });

  return {
    score,
    rules,
    report: value.report,
  };
}

function numericScore(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu.test(normalized)) return null;
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

interface ReportRuleRow {
  readonly name: string;
  readonly score: number;
  readonly description: string;
}

function parseReportRows(report: string): readonly ReportRuleRow[] {
  const rows: ReportRuleRow[] = [];
  for (const line of report.split(/\r?\n/u)) {
    const match = /^\s*(\S+)\s+(\S+)\s+(.+?)\s*$/u.exec(line);
    if (match === null) continue;
    const score = numericScore(match[1]);
    const name = match[2];
    const description = match[3];
    if (score === null || name === undefined || description === undefined) continue;
    rows.push({ name, score, description });
  }
  return rows;
}

function sameRule(rule: Pick<SpamCheckRule, "score" | "description">, row: ReportRuleRow): boolean {
  return (
    rule.score === row.score &&
    normalizeDescription(rule.description) === normalizeDescription(row.description)
  );
}

function normalizeDescription(value: string): string {
  return value.trim().replace(/\s+/gu, " ");
}

async function readBounded(
  stream: ReadableStream<Uint8Array>,
  maximum: number,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = stream.getReader();
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > maximum) throw new Error("spam-check message exceeds the upload ceiling");
      chunks.push(new Uint8Array(next.value));
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function discardResponse(response: Response): Promise<void> {
  if (response.body === null) return;
  try {
    await response.body.cancel();
  } catch {
    // The upstream status is already known; failure to drain its error body does not change it.
  }
}

function declaredBodyLength(value: string | null): number | undefined | false {
  if (value === null) return undefined;
  if (!/^(?:0|[1-9][0-9]*)$/u.test(value)) return false;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function methodNotAllowed(): Response {
  return apiError(405, "method-not-allowed", "Method not allowed", { allow: "POST" });
}

function invalidRequest(): Response {
  return apiError(400, "invalid-request", "Request input is invalid");
}

function upstreamFailure(): Response {
  return apiError(
    502,
    "internal-error",
    "The SpamCheck service could not process this message. No result was retained.",
  );
}

function rateLimitedResponse(retryAfter: string | null): Response {
  const headers =
    retryAfter !== null && /^(?:0|[1-9][0-9]{0,4})$/u.test(retryAfter)
      ? { "retry-after": retryAfter }
      : undefined;
  return apiError(
    429,
    "rate-limit-exceeded",
    "The SpamCheck service is rate limited right now. Try again later; no result was retained.",
    headers,
  );
}
