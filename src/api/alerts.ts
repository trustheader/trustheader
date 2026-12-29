import { isValidAlertChannelTarget } from "../alerting/channel-target";
import type { WebhookCustomHeader } from "../alerting/channels/webhook-delivery";
import type { AlertRuleConfigV1 } from "../alerting/engine";
import {
  type AlertDeliveryAttempt,
  type AlertHistoryEntry,
  type AlertHistoryQuery,
  type AlertRuleRecord,
  isCanonicalTimestamp,
} from "../alerting/repository";
import { MAX_ALERT_COOLDOWN_SECONDS } from "../alerting/rule-catalogue";
import {
  type AccessEnvironment,
  type AccessVerificationOptions,
  authenticateAccessRequest,
} from "../security/access";
import { parseDomain } from "../shared/domain";
import type { AlertSeverity } from "../shared/types";
import { AlertChannelConflictError, AlertValidationError } from "./alert-store";
import { apiInternalError, apiInvalidRequest, apiMethodNotAllowed } from "./contract";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "./http";
import { readJsonBody } from "./request-body";

export const ALERTS_PATH = "/api/v1/alerts";
const RULES_PATH = `${ALERTS_PATH}/rules`;
const CHANNELS_PATH = `${ALERTS_PATH}/channels`;
const HISTORY_PATH = `${ALERTS_PATH}/history`;
const DIGESTS_PATH = `${ALERTS_PATH}/digests`;
const RULE_PREFIX = `${RULES_PATH}/`;
const CHANNEL_PREFIX = `${CHANNELS_PATH}/`;
const TEST_SUFFIX = "/test";
const DEFAULT_LIMIT = 50;
/** Allow a rule scope and suppression windows without accepting an unbounded update body. */
const RULE_BODY_LIMIT_BYTES = 512 * 1024;
/** One target of up to 2,048 characters, which take 12 KB when each is sent as a JSON escape. */
const CHANNEL_BODY_LIMIT_BYTES = 16 * 1024;
/** A destination and the full webhook header set, including room for JSON escapes. */
const CHANNEL_PATCH_BODY_LIMIT_BYTES = 48 * 1024;

export type AlertChannelKind = "webhook" | "email" | "slack" | "teams";
export type AlertAttemptOutcome = "delivered" | "retryable-failure" | "permanent-failure";

/** Only an owning tenant's configured email destination is returned in full. */
export interface AlertChannelRecord {
  readonly channelId: string;
  readonly kind: AlertChannelKind;
  readonly enabled: boolean;
  readonly targetPreview: string;
  readonly target?: string;
  readonly createdAt: string;
  readonly lastAttemptAt: string | null;
  readonly lastOutcome: AlertAttemptOutcome | null;
}

export interface AlertDigestRecord {
  readonly digestId: string;
  readonly channelId: string;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly eventIds: readonly number[];
  readonly state: "pending" | "delivered" | "failed";
  readonly attempts: readonly AlertDeliveryAttempt[];
}

export interface AlertRulePatch {
  readonly enabled?: boolean;
  readonly severity?: AlertSeverity;
  readonly delivery?: "immediate" | "digest";
  readonly scope?: "all" | readonly string[];
  readonly channelIds?: readonly string[];
  readonly threshold?: number;
  readonly dedupeWindowSeconds?: number;
  /** Replaces all suppression windows; an empty array clears them. */
  readonly suppressions?: AlertRuleConfigV1["suppressions"];
  readonly parameters?: Readonly<Record<string, string | number | boolean>>;
}

export interface NewAlertChannel {
  readonly channelId: string;
  readonly kind: AlertChannelKind;
  readonly target: string;
}

export interface AlertChannelPatch {
  readonly enabled?: boolean;
  readonly target?: string;
  /** A write-only replacement of the full webhook header set. */
  readonly headers?: readonly WebhookCustomHeader[];
}

export interface DeletedAlertChannel {
  readonly channel: AlertChannelRecord;
  readonly detachedFromRules: readonly number[];
}

export interface AlertApiStore {
  listRules(tenantId: string): Promise<readonly AlertRuleRecord[]>;
  updateRule(
    tenantId: string,
    ruleId: number,
    patch: AlertRulePatch,
  ): Promise<AlertRuleRecord | null>;
  listChannels(tenantId: string): Promise<readonly AlertChannelRecord[]>;
  createChannel(tenantId: string, channel: NewAlertChannel): Promise<AlertChannelRecord>;
  updateChannel(
    tenantId: string,
    channelId: string,
    patch: AlertChannelPatch,
  ): Promise<AlertChannelRecord | null>;
  deleteChannel(tenantId: string, channelId: string): Promise<DeletedAlertChannel | null>;
  testChannel(tenantId: string, channelId: string): Promise<AlertDeliveryAttempt | null>;
  listHistory(tenantId: string, query: AlertHistoryQuery): Promise<readonly AlertHistoryEntry[]>;
  listDigests(tenantId: string, limit: number): Promise<readonly AlertDigestRecord[]>;
}

export interface AlertApiDependencies {
  readonly accessEnvironment: AccessEnvironment;
  readonly accessVerification: AccessVerificationOptions;
  readonly tenantId: string;
  readonly alerts?: AlertApiStore;
}

export function isAlertsPath(pathname: string): boolean {
  return pathname === ALERTS_PATH || pathname.startsWith(`${ALERTS_PATH}/`);
}

export async function handleAlertsRequest(
  request: Request,
  dependencies: AlertApiDependencies,
): Promise<Response> {
  try {
    await authenticateAccessRequest(
      request,
      dependencies.accessEnvironment,
      dependencies.accessVerification,
    );
  } catch (error) {
    return apiAccessErrorResponse(error);
  }

  const alerts = dependencies.alerts;
  const tenantId = dependencies.tenantId.trim();
  if (alerts === undefined || tenantId === "") return configurationError();

  const url = new URL(request.url);
  try {
    if (url.pathname === RULES_PATH) {
      if (request.method !== "GET") return apiMethodNotAllowed("GET");
      if (hasInput(request, url)) return apiInvalidRequest();
      return apiSuccess({ rules: await alerts.listRules(tenantId) });
    }
    if (url.pathname.startsWith(RULE_PREFIX)) {
      if (request.method !== "PATCH") return apiMethodNotAllowed("PATCH");
      if ([...url.searchParams].length !== 0) return apiInvalidRequest();
      const ruleId = positiveSafeInteger(url.pathname.slice(RULE_PREFIX.length));
      const patch = await parseRulePatch(request);
      if (patch instanceof Response) return patch;
      if (ruleId === null || patch === null) return apiInvalidRequest();
      const rule = await alerts.updateRule(tenantId, ruleId, patch);
      return rule === null ? resourceNotFound("Alert rule not found") : apiSuccess({ rule });
    }
    if (url.pathname === CHANNELS_PATH) {
      if (request.method === "GET") {
        if (hasInput(request, url)) return apiInvalidRequest();
        const channels = await alerts.listChannels(tenantId);
        return apiSuccess({ channels: channels.map(publicChannel) });
      }
      if (request.method === "POST") {
        if ([...url.searchParams].length !== 0) return apiInvalidRequest();
        const channel = await parseNewChannel(request);
        if (channel instanceof Response) return channel;
        if (channel === null) return apiInvalidRequest();
        const created = await alerts.createChannel(tenantId, channel);
        return apiSuccess({ channel: publicChannel(created) }, 201);
      }
      return apiMethodNotAllowed("GET, POST");
    }
    if (url.pathname.startsWith(CHANNEL_PREFIX)) {
      const remainder = url.pathname.slice(CHANNEL_PREFIX.length);
      const isTest = remainder.endsWith(TEST_SUFFIX);
      const encodedId = isTest ? remainder.slice(0, -TEST_SUFFIX.length) : remainder;
      const channelId = decodedChannelId(encodedId);
      if (channelId === null || [...url.searchParams].length !== 0) {
        return apiInvalidRequest();
      }
      if (isTest) {
        if (request.method !== "POST") return apiMethodNotAllowed("POST");
        if (hasRequestBody(request)) return apiInvalidRequest();
        const attempt = await alerts.testChannel(tenantId, channelId);
        return attempt === null
          ? resourceNotFound("Delivery channel not found")
          : apiSuccess({ attempt });
      }
      if (request.method === "PATCH") {
        const patch = await parseChannelPatch(request);
        if (patch instanceof Response) return patch;
        if (patch === null) return apiInvalidRequest();
        const updated = await alerts.updateChannel(tenantId, channelId, patch);
        return updated === null
          ? resourceNotFound("Delivery channel not found")
          : apiSuccess({ channel: publicChannel(updated) });
      }
      if (request.method !== "DELETE") return apiMethodNotAllowed("PATCH, DELETE");
      if (hasRequestBody(request)) return apiInvalidRequest();
      const deleted = await alerts.deleteChannel(tenantId, channelId);
      return deleted === null
        ? resourceNotFound("Delivery channel not found")
        : apiSuccess({
            channel: publicChannel(deleted.channel),
            detachedFromRules: deleted.detachedFromRules,
          });
    }
    if (url.pathname === HISTORY_PATH) {
      if (request.method !== "GET") return apiMethodNotAllowed("GET");
      if (hasRequestBody(request)) return apiInvalidRequest();
      const query = historyQuery(url);
      if (query === null) return apiInvalidRequest();
      return apiSuccess({ events: await alerts.listHistory(tenantId, query) });
    }
    if (url.pathname === DIGESTS_PATH) {
      if (request.method !== "GET") return apiMethodNotAllowed("GET");
      if (hasRequestBody(request)) return apiInvalidRequest();
      const limit = limitQuery(url);
      if (limit === null) return apiInvalidRequest();
      return apiSuccess({ digests: await alerts.listDigests(tenantId, limit) });
    }
    return apiError(404, "route-not-found", "API route not found");
  } catch (error) {
    if (error instanceof AlertChannelConflictError) {
      return apiError(409, "invalid-request", error.message);
    }
    if (
      error instanceof Error &&
      /unique constraint|primary key constraint/iu.test(error.message)
    ) {
      return apiError(409, "invalid-request", "Delivery channel already exists");
    }
    if (error instanceof AlertValidationError) {
      return apiError(400, "invalid-request", error.message);
    }
    return apiInternalError();
  }
}

function publicChannel(channel: AlertChannelRecord): AlertChannelRecord {
  return {
    channelId: channel.channelId,
    kind: channel.kind,
    enabled: channel.enabled,
    targetPreview: channel.targetPreview,
    ...(channel.kind === "email" && channel.target !== undefined ? { target: channel.target } : {}),
    createdAt: channel.createdAt,
    lastAttemptAt: channel.lastAttemptAt,
    lastOutcome: channel.lastOutcome,
  };
}

async function parseRulePatch(request: Request): Promise<AlertRulePatch | Response | null> {
  const body = await parseJsonRecord(request, RULE_BODY_LIMIT_BYTES);
  if (body === null || body instanceof Response) return body;
  const allowed = new Set([
    "enabled",
    "severity",
    "delivery",
    "scope",
    "channelIds",
    "threshold",
    "dedupeWindowSeconds",
    "suppressions",
    "parameters",
  ]);
  const keys = Object.keys(body);
  if (keys.length === 0 || keys.some((key) => !allowed.has(key))) return null;
  if (body.enabled !== undefined && typeof body.enabled !== "boolean") return null;
  if (body.severity !== undefined && !isSeverity(body.severity)) return null;
  if (body.delivery !== undefined && body.delivery !== "immediate" && body.delivery !== "digest")
    return null;
  if (body.scope !== undefined && !isScope(body.scope)) return null;
  if (body.channelIds !== undefined && !isChannelIds(body.channelIds)) return null;
  if (body.threshold !== undefined && !isFiniteNonnegative(body.threshold)) return null;
  if (
    body.dedupeWindowSeconds !== undefined &&
    (!isFiniteNonnegative(body.dedupeWindowSeconds) ||
      !Number.isSafeInteger(body.dedupeWindowSeconds) ||
      body.dedupeWindowSeconds > MAX_ALERT_COOLDOWN_SECONDS)
  )
    return null;
  if (
    body.suppressions !== undefined &&
    (!Array.isArray(body.suppressions) || !body.suppressions.every(isSuppressionWindow))
  )
    return null;
  if (body.parameters !== undefined && !isParameters(body.parameters)) return null;
  return body;
}

function isSuppressionWindow(value: unknown): boolean {
  if (
    !isRecord(value) ||
    Object.keys(value).some((key) => !["startsAt", "endsAt", "domains"].includes(key))
  ) {
    return false;
  }
  return (
    suppressionEpoch(value.startsAt) < suppressionEpoch(value.endsAt) &&
    (value.domains === undefined ||
      (Array.isArray(value.domains) && value.domains.length > 0 && isUniqueDomains(value.domains)))
  );
}

function suppressionEpoch(value: unknown): number {
  if (typeof value !== "string") return NaN;
  // Accept UTC seconds with optional millisecond precision, but not dates that Date.parse rolls over.
  const canonical = value.replace(
    /(?:\.(\d{1,3}))?Z$/u,
    (_, fraction = "") => `.${fraction.padEnd(3, "0")}Z`,
  );
  return isCanonicalTimestamp(canonical) ? Date.parse(canonical) : NaN;
}

async function parseNewChannel(request: Request): Promise<NewAlertChannel | Response | null> {
  const body = await parseJsonRecord(request, CHANNEL_BODY_LIMIT_BYTES);
  if (body instanceof Response) return body;
  if (
    body === null ||
    !hasExactKeys(body, ["channelId", "kind", "target"]) ||
    typeof body.channelId !== "string" ||
    !isChannelId(body.channelId) ||
    !isChannelKind(body.kind) ||
    typeof body.target !== "string" ||
    !isValidAlertChannelTarget(body.kind, body.target)
  ) {
    return null;
  }
  return {
    channelId: body.channelId,
    kind: body.kind,
    target: body.target,
  };
}

async function parseChannelPatch(request: Request): Promise<AlertChannelPatch | Response | null> {
  const body = await parseJsonRecord(request, CHANNEL_PATCH_BODY_LIMIT_BYTES);
  if (body === null || body instanceof Response) return body;
  const keys = Object.keys(body);
  if (keys.length === 0 || keys.some((key) => !["enabled", "target", "headers"].includes(key))) {
    return null;
  }
  const { enabled, target, headers } = body;
  if (enabled !== undefined && typeof enabled !== "boolean") return null;
  if (target !== undefined && typeof target !== "string") return null;
  if (headers !== undefined && (!Array.isArray(headers) || !headers.every(isWebhookCustomHeader))) {
    return null;
  }
  return {
    ...(enabled === undefined ? {} : { enabled }),
    ...(target === undefined ? {} : { target }),
    ...(headers === undefined ? {} : { headers }),
  };
}

function isWebhookCustomHeader(value: unknown): value is WebhookCustomHeader {
  return (
    isRecord(value) &&
    hasExactKeys(value, ["name", "value"]) &&
    typeof value.name === "string" &&
    typeof value.value === "string"
  );
}

async function parseJsonRecord(
  request: Request,
  maxBytes: number,
): Promise<Record<string, unknown> | Response | null> {
  return isJson(request.headers.get("content-type")) ? readJsonBody(request, maxBytes) : null;
}

function historyQuery(url: URL): AlertHistoryQuery | null {
  const allowed = new Set(["policyDomain", "severity", "limit"]);
  if ([...url.searchParams.keys()].some((key) => !allowed.has(key))) return null;
  const domains = url.searchParams.getAll("policyDomain");
  const severities = url.searchParams.getAll("severity");
  const limits = url.searchParams.getAll("limit");
  if (domains.length > 1 || severities.length > 1 || limits.length > 1) return null;
  const policyDomain = domains[0];
  const severity = severities[0];
  const limit = limits.length === 0 ? DEFAULT_LIMIT : normalizedLimit(limits[0] ?? "");
  if (
    limit === null ||
    (policyDomain !== undefined && !isPolicyDomain(policyDomain)) ||
    (severity !== undefined && !isSeverity(severity))
  )
    return null;
  return {
    ...(policyDomain === undefined ? {} : { policyDomain }),
    ...(severity === undefined ? {} : { severity }),
    limit,
  };
}

function limitQuery(url: URL): number | null {
  if ([...url.searchParams.keys()].some((key) => key !== "limit")) return null;
  const limits = url.searchParams.getAll("limit");
  if (limits.length > 1) return null;
  return limits.length === 0 ? DEFAULT_LIMIT : normalizedLimit(limits[0] ?? "");
}

function decodedChannelId(value: string): string | null {
  if (value === "" || value.includes("/")) return null;
  try {
    const decoded = decodeURIComponent(value);
    return isChannelId(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

function positiveSafeInteger(value: string): number | null {
  if (!/^[1-9][0-9]*$/u.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function normalizedLimit(value: string): number | null {
  if (!/^[1-9][0-9]{0,2}$/u.test(value)) return null;
  const parsed = Number(value);
  return parsed <= 100 ? parsed : null;
}

function isScope(value: unknown): value is AlertRuleConfigV1["scope"] {
  return value === "all" || (Array.isArray(value) && isUniqueDomains(value));
}

function isUniqueDomains(values: readonly unknown[]): values is readonly string[] {
  return (
    values.every((value) => typeof value === "string" && isPolicyDomain(value)) &&
    new Set(values).size === values.length
  );
}

function isPolicyDomain(value: string): boolean {
  return parseDomain(value) === value;
}

function isChannelIds(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.every((item) => typeof item === "string" && isChannelId(item)) &&
    new Set(value).size === value.length
  );
}

function isChannelId(value: string): boolean {
  return value.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(value);
}

function isParameters(
  value: unknown,
): value is Readonly<Record<string, string | number | boolean>> {
  return (
    isRecord(value) &&
    Object.values(value).every(
      (item) => typeof item === "string" || typeof item === "boolean" || isFiniteNumber(item),
    )
  );
}

function isJson(value: string | null): boolean {
  return value?.split(";", 1)[0]?.trim().toLowerCase() === "application/json";
}

function isSeverity(value: unknown): value is AlertSeverity {
  return value === "critical" || value === "warn" || value === "info";
}

function isChannelKind(value: unknown): value is AlertChannelKind {
  return value === "webhook" || value === "email" || value === "slack" || value === "teams";
}

function isFiniteNonnegative(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.length === expected.length && expected.every((key) => keys.includes(key));
}

function hasInput(request: Request, url: URL): boolean {
  return hasRequestBody(request) || [...url.searchParams].length !== 0;
}

function resourceNotFound(message: string): Response {
  return apiError(404, "resource-not-found", message);
}

function configurationError(): Response {
  return apiError(500, "configuration-error", "Internal configuration error");
}
