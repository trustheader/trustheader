import { readBoundedBytes } from "../../../shared/bounded-response";
import { defaultFetch } from "../../../shared/fetcher";
import type { LookalikePermutation } from "./permutations";

export const CERT_SPOTTER_ISSUANCES_URL = "https://api.certspotter.com/v1/issuances";

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MIN_INTERVAL_MS = 800;
const MAX_RETRIES = 2;
const MAX_RESPONSE_BYTES = 1_048_576;
const MAX_BACKOFF_MS = 60_000;
const DEFAULT_MAX_PAGES = 3;

export type CtUnavailableReason =
  | "invalid-candidate"
  | "provider-error"
  | "rate-limited"
  | "invalid-response"
  | "response-too-large"
  | "timeout"
  | "page-limit";

export interface SkippedCtCandidate {
  readonly candidate: string;
  readonly reason: CtUnavailableReason;
}

export interface CtIssuance {
  readonly id: string;
  readonly tbsSha256: string | null;
  readonly certSha256: string | null;
  readonly dnsNames: readonly string[];
  readonly notBefore: string;
  readonly notAfter: string;
  readonly observedAt: string;
}

export interface CtQueryResult {
  readonly status: "complete" | "unavailable";
  readonly candidate: string;
  readonly issuances: readonly CtIssuance[];
  readonly rejectedIssuances: number;
  readonly retryAfterMs: number | null;
  readonly reason: CtUnavailableReason | null;
}

export interface PrimaryCtClient {
  query(candidate: string): Promise<CtQueryResult>;
}

export interface PrimaryCtClientOptions {
  readonly fetcher?: typeof fetch;
  readonly now?: () => number;
  readonly sleep?: (milliseconds: number) => Promise<void>;
  readonly timeoutMs?: number;
  readonly minIntervalMs?: number;
  readonly maxRetries?: number;
  readonly maxPages?: number;
}

export function createPrimaryCtClient(options: PrimaryCtClientOptions = {}): PrimaryCtClient {
  const fetcher = options.fetcher ?? defaultFetch;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? delay;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const minIntervalMs = options.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS;
  const maxRetries = boundedRetries(options.maxRetries);
  const maxPages = boundedPages(options.maxPages);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new Error("Certificate Transparency timeout is invalid.");
  }
  if (!Number.isSafeInteger(minIntervalMs) || minIntervalMs < 0) {
    throw new Error("Certificate Transparency rate interval is invalid.");
  }
  let nextRequestAt = 0;

  return {
    async query(candidate: string): Promise<CtQueryResult> {
      if (!isCandidateDomain(candidate)) {
        return unavailable(candidate, "invalid-candidate", null);
      }
      const issuances: CtIssuance[] = [];
      let rejectedIssuances = 0;
      let after: string | null = null;
      for (let page = 0; page < maxPages; page += 1) {
        let attempt = 0;
        for (;;) {
          await waitForRatePermit(
            now,
            sleep,
            minIntervalMs,
            () => nextRequestAt,
            (value) => {
              nextRequestAt = value;
            },
          );
          const url = new URL(CERT_SPOTTER_ISSUANCES_URL);
          url.searchParams.set("domain", candidate);
          url.searchParams.set("include_subdomains", "false");
          url.searchParams.set("match_wildcards", "false");
          url.searchParams.append("expand", "dns_names");
          if (after !== null) url.searchParams.set("after", after);
          try {
            const response = await fetcher(url, {
              method: "GET",
              headers: { Accept: "application/json" },
              signal: AbortSignal.timeout(timeoutMs),
            });
            const retryable = response.status === 429 || response.status >= 500;
            if (!response.ok) {
              if (retryable && attempt < maxRetries) {
                await sleep(
                  retryAfterMs(response.headers.get("retry-after"), now()) ??
                    exponentialBackoff(attempt),
                );
                attempt += 1;
                continue;
              }
              return unavailable(
                candidate,
                response.status === 429 ? "rate-limited" : "provider-error",
                retryAfterMs(response.headers.get("retry-after"), now()),
              );
            }
            const body = await readCtResponseText(response);
            if (body === null) {
              return unavailable(candidate, "response-too-large", null);
            }
            const parsed = parseIssuanceArray(body, candidate, now());
            if (parsed === null) {
              return unavailable(candidate, "invalid-response", null);
            }
            // An empty page is the only evidence that the provider has no more
            // issuances. A short nonempty page may still have a successor.
            if (parsed.lastId === null) {
              return {
                status: "complete",
                candidate,
                issuances: Object.freeze(issuances),
                rejectedIssuances,
                retryAfterMs: retryAfterMs(response.headers.get("retry-after"), now()),
                reason: null,
              };
            }
            if (parsed.lastId === after) return unavailable(candidate, "invalid-response", null);
            issuances.push(...parsed.issuances);
            rejectedIssuances += parsed.rejected;
            after = parsed.lastId;
            break;
          } catch (error: unknown) {
            if (attempt < maxRetries && isRetryableError(error)) {
              await sleep(exponentialBackoff(attempt));
              attempt += 1;
              continue;
            }
            return unavailable(candidate, isAbortError(error) ? "timeout" : "provider-error", null);
          }
        }
      }
      return unavailable(candidate, "page-limit", null);
    },
  };
}

export interface QueryCtCandidatesOptions {
  readonly concurrency?: number;
  readonly maxQueries?: number;
  readonly startAt?: number;
}

export interface QueryCtCandidatesResult {
  readonly results: readonly CtQueryResult[];
  readonly nextStartAt: number;
  readonly exhausted: boolean;
  readonly skippedCandidates: readonly SkippedCtCandidate[];
  readonly stalledCandidate: SkippedCtCandidate | null;
}

export async function queryCtCandidates(
  client: PrimaryCtClient,
  candidates: readonly string[] | readonly LookalikePermutation[],
  options: QueryCtCandidatesOptions = {},
): Promise<QueryCtCandidatesResult> {
  const names = candidates.map((candidate) =>
    typeof candidate === "string" ? candidate : candidate.candidate,
  );
  const startAt = boundedStart(options.startAt, names.length);
  const maxQueries = boundedQueryCount(options.maxQueries, names.length - startAt);
  const selected = names.slice(startAt, startAt + maxQueries);
  const concurrency = boundedConcurrency(options.concurrency);
  const results: CtQueryResult[] = Array<CtQueryResult>(selected.length);
  let next = 0;
  async function worker(): Promise<void> {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= selected.length) return;
      const candidate = selected[index];
      if (candidate === undefined) return;
      results[index] = await client.query(candidate);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, selected.length) }, () => worker()));
  // Candidate-specific limits and malformed payloads advance past the candidate
  // instead of pinning the sweep; transient provider failures pause for retry.
  const firstTransientUnavailable = results.findIndex(
    (result) => result.status === "unavailable" && !isCandidateSpecificFailure(result.reason),
  );
  const nextStartAt =
    firstTransientUnavailable === -1
      ? startAt + selected.length
      : startAt + firstTransientUnavailable;
  const skippedCandidates: SkippedCtCandidate[] = [];
  for (let index = 0; index < results.length; index += 1) {
    if (firstTransientUnavailable !== -1 && index >= firstTransientUnavailable) break;
    const result = results[index];
    if (
      result !== undefined &&
      result.status === "unavailable" &&
      result.reason !== null &&
      isCandidateSpecificFailure(result.reason)
    ) {
      skippedCandidates.push(Object.freeze({ candidate: result.candidate, reason: result.reason }));
    }
  }
  const stalledResult =
    firstTransientUnavailable === -1 ? undefined : results[firstTransientUnavailable];
  const stalledCandidate =
    stalledResult !== undefined && stalledResult.reason !== null
      ? Object.freeze({ candidate: stalledResult.candidate, reason: stalledResult.reason })
      : null;
  return {
    results: Object.freeze(results),
    nextStartAt,
    exhausted: firstTransientUnavailable === -1 && nextStartAt >= names.length,
    skippedCandidates: Object.freeze(skippedCandidates),
    stalledCandidate,
  };
}

async function readCtResponseText(response: Response): Promise<string | null> {
  const declaredLength = response.headers.get("content-length");
  if (
    declaredLength !== null &&
    /^\d+$/u.test(declaredLength.trim()) &&
    Number(declaredLength.trim()) > MAX_RESPONSE_BYTES
  ) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  if (response.body === null) return "";
  const bytes = await readBoundedBytes(response.body, MAX_RESPONSE_BYTES);
  if (bytes === null) return null;
  return new TextDecoder().decode(bytes);
}

function isCandidateSpecificFailure(reason: CtUnavailableReason | null): boolean {
  return (
    reason === "page-limit" ||
    reason === "response-too-large" ||
    reason === "invalid-response" ||
    reason === "invalid-candidate"
  );
}

function parseIssuanceArray(
  body: string,
  candidate: string,
  nowMs: number,
): {
  readonly issuances: readonly CtIssuance[];
  readonly rejected: number;
  readonly lastId: string | null;
} | null {
  let value: unknown;
  try {
    value = JSON.parse(body) as unknown;
  } catch {
    return null;
  }
  if (!Array.isArray(value)) return null;
  const issuances: CtIssuance[] = [];
  let rejected = 0;
  let lastId: string | null = null;
  for (const item of value) {
    // The cursor must come from the raw final item, including an issuance
    // rejected by the local expiry policy.
    if (!isRecord(item) || typeof item.id !== "string" || item.id.length === 0) {
      return null;
    }
    lastId = item.id;
    const issuance = parseIssuance(item, candidate, nowMs);
    if (issuance === null) {
      rejected += 1;
    } else {
      issuances.push(issuance);
    }
  }
  return { issuances: Object.freeze(issuances), rejected, lastId };
}

function parseIssuance(value: unknown, candidate: string, nowMs: number): CtIssuance | null {
  if (!isRecord(value)) return null;
  const id = value.id;
  const notBefore = value.not_before;
  const notAfter = value.not_after;
  if (
    typeof id !== "string" ||
    id.length === 0 ||
    typeof notBefore !== "string" ||
    typeof notAfter !== "string"
  ) {
    return null;
  }
  const before = Date.parse(notBefore);
  const after = Date.parse(notAfter);
  if (
    !Number.isFinite(before) ||
    !Number.isFinite(after) ||
    before > nowMs + 24 * 60 * 60 * 1000 ||
    after <= nowMs ||
    after <= before
  ) {
    return null;
  }
  const dnsNames = value.dns_names;
  const names =
    dnsNames === undefined
      ? [candidate]
      : Array.isArray(dnsNames) && dnsNames.every((name) => typeof name === "string")
        ? dnsNames.map((name) => name.toLowerCase())
        : null;
  if (names === null) return null;
  return {
    id,
    tbsSha256: stringOrNull(value.tbs_sha256),
    certSha256: stringOrNull(value.cert_sha256),
    dnsNames: Object.freeze(names),
    notBefore: new Date(before).toISOString(),
    notAfter: new Date(after).toISOString(),
    observedAt: new Date(nowMs).toISOString(),
  };
}

function unavailable(
  candidate: string,
  reason: CtUnavailableReason,
  retryAfterMs: number | null,
): CtQueryResult {
  return {
    status: "unavailable",
    candidate,
    issuances: Object.freeze([]),
    rejectedIssuances: 0,
    retryAfterMs,
    reason,
  };
}

function waitForRatePermit(
  now: () => number,
  sleep: (milliseconds: number) => Promise<void>,
  intervalMs: number,
  getNext: () => number,
  setNext: (value: number) => void,
): Promise<void> {
  const current = now();
  const permitAt = Math.max(getNext(), current);
  // Reserve the next slot before yielding. Otherwise concurrent callers can
  // all sleep for the same slot and issue a burst when they wake together.
  setNext(permitAt + intervalMs);
  const wait = permitAt - current;
  return wait > 0 ? sleep(wait) : Promise.resolve();
}

function retryAfterMs(value: string | null, nowMs: number): number | null {
  if (value === null) return null;
  if (/^\d+$/u.test(value.trim())) {
    return Math.min(MAX_BACKOFF_MS, Number(value.trim()) * 1_000);
  }
  const date = Date.parse(value);
  if (!Number.isFinite(date)) return null;
  return Math.min(MAX_BACKOFF_MS, Math.max(0, date - nowMs));
}

function exponentialBackoff(attempt: number): number {
  return Math.min(MAX_BACKOFF_MS, 1_000 * 2 ** attempt);
}

function boundedRetries(value: number | undefined): number {
  if (value === undefined) return MAX_RETRIES;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error("Certificate Transparency retry count is invalid.");
  }
  return Math.min(value, MAX_RETRIES);
}

function boundedPages(value: number | undefined): number {
  if (value === undefined) return DEFAULT_MAX_PAGES;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error("Certificate Transparency page budget is invalid.");
  }
  return Math.min(value, DEFAULT_MAX_PAGES);
}

function boundedStart(value: number | undefined, length: number): number {
  const selected = value ?? 0;
  if (!Number.isSafeInteger(selected) || selected < 0) {
    throw new Error("Certificate Transparency cursor is invalid.");
  }
  return Math.min(selected, length);
}

function boundedQueryCount(value: number | undefined, remaining: number): number {
  if (value === undefined) return remaining;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error("Certificate Transparency query budget is invalid.");
  }
  return Math.min(value, remaining);
}

function boundedConcurrency(value: number | undefined): number {
  if (value === undefined) return 4;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error("Certificate Transparency concurrency is invalid.");
  }
  return Math.min(value, 6);
}

function isCandidateDomain(value: string): boolean {
  if (value.length === 0 || value.length > 253 || /[\s/\\:@?#]/u.test(value)) {
    return false;
  }
  return value.split(".").every((label) => {
    if (label.length === 0 || label.length > 63 || label.startsWith("-") || label.endsWith("-")) {
      return false;
    }
    return Array.from(label).every((character) => /[\p{L}\p{N}-]/u.test(character));
  });
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isRetryableError(value: unknown): boolean {
  return value instanceof Error && !isAbortError(value);
}

function isAbortError(value: unknown): boolean {
  return (
    (value instanceof DOMException && value.name === "TimeoutError") ||
    (value instanceof Error && value.name === "AbortError")
  );
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}
