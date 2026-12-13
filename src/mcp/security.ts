import type { AuthenticatedApiRateLimiterNamespace } from "../api/rate-limit";
import { httpError } from "./protocol";

const DEFAULT_RATE_LIMIT_MAX_REQUESTS = 120;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;
const DEFAULT_MAX_BUCKETS = 256;
const RATE_LIMITER_RETRY_AFTER_FALLBACK_SECONDS = 60;

export interface McpRateLimitBinding {
  limit(options: { readonly key: string }): Promise<{ readonly success: boolean }>;
}

export interface McpRateLimitDecision {
  readonly allowed: boolean;
  readonly retryAfterSeconds: number;
}

export interface McpRateLimiter {
  check(key: string): Promise<McpRateLimitDecision>;
}

export interface McpRateLimitOptions {
  readonly limiter?: McpRateLimiter;
  readonly maxRequests?: number;
  readonly windowMs?: number;
  readonly now?: () => number;
}

export interface McpAuditSink {
  log(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export type McpAuditOutcome =
  | "ok"
  | "tool-error"
  | "rpc-error"
  | "unauthorized"
  | "rate-limited"
  | "rejected"
  | "unavailable"
  | "internal-error";

export interface McpAuditEvent {
  readonly correlationId: string;
  readonly method: string;
  readonly target: string | null;
  readonly tenant: string | null;
  readonly httpStatus: number;
  readonly outcome: McpAuditOutcome;
  readonly latencyMs: number;
  readonly now?: () => Date;
}

interface McpAuditRecord {
  readonly timestamp: string;
  readonly level: "info" | "warn" | "error";
  readonly event: "mcp-access";
  readonly worker: "mcp";
  readonly correlationId: string;
  readonly method: string;
  readonly target: string | null;
  readonly tenant: string | null;
  readonly httpStatus: number;
  readonly outcome: McpAuditOutcome;
  readonly latencyMs: number;
  readonly readOnly: true;
}

interface BucketState {
  count: number;
  resetAt: number;
}

const ALLOWED_AUDIT_METHODS = new Set([
  "http",
  "initialize",
  "ping",
  "notifications/initialized",
  "tools/list",
  "tools/call",
  "resources/list",
  "resources/templates/list",
  "resources/read",
  "prompts/list",
  "prompts/get",
  "unknown",
]);

const ULID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/u;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export function createInIsolateRateLimiter(
  options: {
    readonly maxRequests?: number;
    readonly windowMs?: number;
    readonly maxBuckets?: number;
    readonly now?: () => number;
  } = {},
): McpRateLimiter {
  const maxRequests =
    options.maxRequests !== undefined &&
    Number.isSafeInteger(options.maxRequests) &&
    options.maxRequests >= 1
      ? options.maxRequests
      : DEFAULT_RATE_LIMIT_MAX_REQUESTS;
  const windowMs =
    options.windowMs !== undefined &&
    Number.isSafeInteger(options.windowMs) &&
    options.windowMs >= 1
      ? options.windowMs
      : DEFAULT_RATE_LIMIT_WINDOW_MS;
  const maxBuckets =
    options.maxBuckets !== undefined &&
    Number.isSafeInteger(options.maxBuckets) &&
    options.maxBuckets >= 1
      ? options.maxBuckets
      : DEFAULT_MAX_BUCKETS;
  const now = options.now ?? (() => Date.now());
  const buckets = new Map<string, BucketState>();

  return {
    async check(rawKey: string): Promise<McpRateLimitDecision> {
      const key = rawKey.slice(0, 192);
      const currentTime = now();
      const existing = buckets.get(key);
      if (existing !== undefined && existing.resetAt > currentTime) {
        if (existing.count >= maxRequests) {
          const retryAfterSeconds = Math.max(
            1,
            Math.ceil((existing.resetAt - currentTime) / 1_000),
          );
          return { allowed: false, retryAfterSeconds };
        }
        existing.count += 1;
        return { allowed: true, retryAfterSeconds: 0 };
      }

      if (buckets.size >= maxBuckets) {
        for (const [bucketKey, bucket] of buckets) {
          if (bucket.resetAt <= currentTime) buckets.delete(bucketKey);
        }
        while (buckets.size >= maxBuckets) {
          const oldestKey = buckets.keys().next().value;
          if (oldestKey === undefined) break;
          buckets.delete(oldestKey);
        }
      }

      buckets.set(key, { count: 1, resetAt: currentTime + windowMs });
      return { allowed: true, retryAfterSeconds: 0 };
    },
  };
}

const defaultIsolateRateLimiter = createInIsolateRateLimiter();

export async function enforceMcpRateLimit(input: {
  readonly request: Request;
  readonly tenantId: string | null;
  readonly mcpRateLimiter?: McpRateLimitBinding | AuthenticatedApiRateLimiterNamespace;
  readonly authenticatedApiRateLimiter?: AuthenticatedApiRateLimiterNamespace;
  readonly options?: McpRateLimitOptions;
}): Promise<Response | null> {
  const key = rateLimitKey(input.tenantId, input.request);

  if (input.options?.limiter !== undefined) {
    try {
      const decision = await input.options.limiter.check(key);
      return decision.allowed ? null : rateLimitResponse(decision.retryAfterSeconds);
    } catch {
      return httpError(503, -32000, "MCP rate limiter is unavailable");
    }
  }

  if (input.mcpRateLimiter !== undefined) {
    try {
      if ("limit" in input.mcpRateLimiter && typeof input.mcpRateLimiter.limit === "function") {
        const result = await input.mcpRateLimiter.limit({ key });
        return result.success ? null : rateLimitResponse(RATE_LIMITER_RETRY_AFTER_FALLBACK_SECONDS);
      }
      if (
        "getByName" in input.mcpRateLimiter &&
        typeof input.mcpRateLimiter.getByName === "function"
      ) {
        return await enforceDurableObjectLimiter(input.mcpRateLimiter, key);
      }
    } catch {
      return httpError(503, -32000, "MCP rate limiter is unavailable");
    }
  }

  if (input.authenticatedApiRateLimiter !== undefined) {
    try {
      return await enforceDurableObjectLimiter(input.authenticatedApiRateLimiter, key);
    } catch {
      return httpError(503, -32000, "MCP rate limiter is unavailable");
    }
  }

  const limiter =
    input.options?.maxRequests !== undefined ||
    input.options?.windowMs !== undefined ||
    input.options?.now !== undefined
      ? createInIsolateRateLimiter(input.options)
      : defaultIsolateRateLimiter;
  const decision = await limiter.check(key);
  return decision.allowed ? null : rateLimitResponse(decision.retryAfterSeconds);
}

async function enforceDurableObjectLimiter(
  namespace: AuthenticatedApiRateLimiterNamespace,
  key: string,
): Promise<Response | null> {
  const stub = namespace.getByName(key);
  const admissionKey = crypto.randomUUID();
  let admission: { readonly admitted: boolean; readonly retryAfterSeconds: number };
  try {
    admission = await stub.admit(admissionKey);
  } catch {
    admission = await stub.admit(admissionKey);
  }
  return admission.admitted ? null : rateLimitResponse(admission.retryAfterSeconds);
}

function rateLimitResponse(retryAfterSeconds: number): Response {
  const seconds = Math.max(
    1,
    Math.ceil(Number.isFinite(retryAfterSeconds) ? retryAfterSeconds : 60),
  );
  return httpError(429, -32029, "Rate limit exceeded", {
    "retry-after": String(seconds),
  });
}

function rateLimitKey(tenantId: string | null, request: Request): string {
  const tenant = tenantId ?? "unconfigured";
  const clientIp = request.headers.get("cf-connecting-ip")?.trim();
  const safeClient =
    clientIp !== undefined && /^[0-9a-fA-F:.]{2,64}$/u.test(clientIp) ? clientIp : "default";
  return `mcp:${tenant}:${safeClient}`;
}

export function emitMcpAuditLog(event: McpAuditEvent, sink: McpAuditSink = console): void {
  const level: McpAuditRecord["level"] =
    event.outcome === "internal-error" || event.outcome === "unavailable"
      ? "error"
      : event.outcome === "ok"
        ? "info"
        : "warn";
  const record: McpAuditRecord = {
    timestamp: (event.now?.() ?? new Date()).toISOString(),
    level,
    event: "mcp-access",
    worker: "mcp",
    correlationId: safeCorrelationId(event.correlationId),
    method: ALLOWED_AUDIT_METHODS.has(event.method) ? event.method : "unknown",
    target: safeAuditTarget(event.target),
    tenant: safeAuditTenant(event.tenant),
    httpStatus: Number.isSafeInteger(event.httpStatus) ? event.httpStatus : 500,
    outcome: event.outcome,
    latencyMs: Math.max(0, Math.round(Number.isFinite(event.latencyMs) ? event.latencyMs : 0)),
    readOnly: true,
  };
  const serialized = JSON.stringify(record);
  if (level === "error") sink.error(serialized);
  else if (level === "warn") sink.warn(serialized);
  else sink.log(serialized);
}

function safeCorrelationId(value: string): string {
  return ULID_PATTERN.test(value) || UUID_PATTERN.test(value) ? value : crypto.randomUUID();
}

function safeAuditTarget(value: string | null): string | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.length > 96) return "unknown";
  return /^[a-z0-9_.:/{}-]+$/iu.test(trimmed) ? trimmed : "unknown";
}

function safeAuditTenant(value: string | null): string | null {
  if (value === null) return null;
  const trimmed = value.trim();
  return trimmed === "" || trimmed.length > 128 ? null : trimmed;
}
