import type { AlertRuleConfigV1 } from '../alerting/engine';
import type {
  AlertDeliveryAttempt,
  AlertHistoryEntry,
  AlertHistoryQuery,
  AlertRuleRecord,
} from '../alerting/repository';
import {
  authenticateAccessRequest,
  type AccessEnvironment,
  type AccessVerificationOptions,
} from '../security/access';
import type { AlertSeverity } from '../shared/types';
import { apiAccessErrorResponse, apiError, apiSuccess } from './http';

export const ALERTS_PATH = '/api/v1/alerts';
const RULES_PATH = `${ALERTS_PATH}/rules`;
const CHANNELS_PATH = `${ALERTS_PATH}/channels`;
const HISTORY_PATH = `${ALERTS_PATH}/history`;
const DIGESTS_PATH = `${ALERTS_PATH}/digests`;
const RULE_PREFIX = `${RULES_PATH}/`;
const CHANNEL_PREFIX = `${CHANNELS_PATH}/`;
const TEST_SUFFIX = '/test';
const DEFAULT_LIMIT = 50;

export type AlertChannelKind = 'webhook' | 'email' | 'slack' | 'teams';
export type AlertAttemptOutcome =
  'delivered' | 'retryable-failure' | 'permanent-failure';

/** Public shape: a channel target is intentionally impossible to return. */
export interface AlertChannelRecord {
  readonly channelId: string;
  readonly kind: AlertChannelKind;
  readonly enabled: boolean;
  readonly targetPreview: string;
  readonly createdAt: string;
  readonly lastAttemptAt: string | null;
  readonly lastOutcome: AlertAttemptOutcome | null;
}

export interface AlertDigestRecord {
  readonly digestId: string;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly eventIds: readonly number[];
  readonly state: 'pending' | 'delivered' | 'failed';
  readonly attempts: readonly AlertDeliveryAttempt[];
}

export interface AlertRulePatch {
  readonly enabled?: boolean;
  readonly severity?: AlertSeverity;
  readonly delivery?: 'immediate' | 'digest';
  readonly scope?: 'all' | readonly string[];
  readonly channelIds?: readonly string[];
  readonly threshold?: number;
  readonly parameters?: Readonly<Record<string, string | number | boolean>>;
}

export interface NewAlertChannel {
  readonly channelId: string;
  readonly kind: AlertChannelKind;
  readonly target: string;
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
  createChannel(
    tenantId: string,
    channel: NewAlertChannel,
  ): Promise<AlertChannelRecord>;
  deleteChannel(
    tenantId: string,
    channelId: string,
  ): Promise<DeletedAlertChannel | null>;
  testChannel(
    tenantId: string,
    channelId: string,
  ): Promise<AlertDeliveryAttempt | null>;
  listHistory(
    tenantId: string,
    query: AlertHistoryQuery,
  ): Promise<readonly AlertHistoryEntry[]>;
  listDigests(
    tenantId: string,
    limit: number,
  ): Promise<readonly AlertDigestRecord[]>;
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
  if (alerts === undefined || tenantId === '') return configurationError();

  const url = new URL(request.url);
  try {
    if (url.pathname === RULES_PATH) {
      if (request.method !== 'GET') return methodNotAllowed('GET');
      if (hasInput(request, url)) return invalidRequest();
      return apiSuccess({ rules: await alerts.listRules(tenantId) });
    }
    if (url.pathname.startsWith(RULE_PREFIX)) {
      if (request.method !== 'PATCH') return methodNotAllowed('PATCH');
      if ([...url.searchParams].length !== 0) return invalidRequest();
      const ruleId = positiveSafeInteger(
        url.pathname.slice(RULE_PREFIX.length),
      );
      const patch = await parseRulePatch(request);
      if (ruleId === null || patch === null) return invalidRequest();
      const rule = await alerts.updateRule(tenantId, ruleId, patch);
      return rule === null
        ? resourceNotFound('Alert rule not found')
        : apiSuccess({ rule });
    }
    if (url.pathname === CHANNELS_PATH) {
      if (request.method === 'GET') {
        if (hasInput(request, url)) return invalidRequest();
        const channels = await alerts.listChannels(tenantId);
        return apiSuccess({ channels: channels.map(publicChannel) });
      }
      if (request.method === 'POST') {
        if ([...url.searchParams].length !== 0) return invalidRequest();
        const channel = await parseNewChannel(request);
        if (channel === null) return invalidRequest();
        const created = await alerts.createChannel(tenantId, channel);
        return apiSuccess({ channel: publicChannel(created) }, 201);
      }
      return methodNotAllowed('GET, POST');
    }
    if (url.pathname.startsWith(CHANNEL_PREFIX)) {
      const remainder = url.pathname.slice(CHANNEL_PREFIX.length);
      const isTest = remainder.endsWith(TEST_SUFFIX);
      const encodedId = isTest
        ? remainder.slice(0, -TEST_SUFFIX.length)
        : remainder;
      const channelId = decodedChannelId(encodedId);
      if (channelId === null || [...url.searchParams].length !== 0) {
        return invalidRequest();
      }
      if (isTest) {
        if (request.method !== 'POST') return methodNotAllowed('POST');
        if (request.body !== null) return invalidRequest();
        const attempt = await alerts.testChannel(tenantId, channelId);
        return attempt === null
          ? resourceNotFound('Alert channel not found')
          : apiSuccess({ attempt });
      }
      if (request.method !== 'DELETE') return methodNotAllowed('DELETE');
      if (request.body !== null) return invalidRequest();
      const deleted = await alerts.deleteChannel(tenantId, channelId);
      return deleted === null
        ? resourceNotFound('Alert channel not found')
        : apiSuccess({
            channel: publicChannel(deleted.channel),
            detachedFromRules: deleted.detachedFromRules,
          });
    }
    if (url.pathname === HISTORY_PATH) {
      if (request.method !== 'GET') return methodNotAllowed('GET');
      if (request.body !== null) return invalidRequest();
      const query = historyQuery(url);
      if (query === null) return invalidRequest();
      return apiSuccess({ events: await alerts.listHistory(tenantId, query) });
    }
    if (url.pathname === DIGESTS_PATH) {
      if (request.method !== 'GET') return methodNotAllowed('GET');
      if (request.body !== null) return invalidRequest();
      const limit = limitQuery(url);
      if (limit === null) return invalidRequest();
      return apiSuccess({ digests: await alerts.listDigests(tenantId, limit) });
    }
    return apiError(404, 'route-not-found', 'API route not found');
  } catch {
    return internalError();
  }
}

function publicChannel(channel: AlertChannelRecord): AlertChannelRecord {
  return {
    channelId: channel.channelId,
    kind: channel.kind,
    enabled: channel.enabled,
    targetPreview: channel.targetPreview,
    createdAt: channel.createdAt,
    lastAttemptAt: channel.lastAttemptAt,
    lastOutcome: channel.lastOutcome,
  };
}

async function parseRulePatch(
  request: Request,
): Promise<AlertRulePatch | null> {
  const body = await parseJsonRecord(request);
  if (body === null) return null;
  const allowed = new Set([
    'enabled',
    'severity',
    'delivery',
    'scope',
    'channelIds',
    'threshold',
    'parameters',
  ]);
  const keys = Object.keys(body);
  if (keys.length === 0 || keys.some((key) => !allowed.has(key))) return null;
  if (body.enabled !== undefined && typeof body.enabled !== 'boolean')
    return null;
  if (body.severity !== undefined && !isSeverity(body.severity)) return null;
  if (
    body.delivery !== undefined &&
    body.delivery !== 'immediate' &&
    body.delivery !== 'digest'
  )
    return null;
  if (body.scope !== undefined && !isScope(body.scope)) return null;
  if (body.channelIds !== undefined && !isChannelIds(body.channelIds))
    return null;
  if (body.threshold !== undefined && !isFiniteNonnegative(body.threshold)) {
    return null;
  }
  if (body.parameters !== undefined && !isParameters(body.parameters))
    return null;
  return body;
}

async function parseNewChannel(
  request: Request,
): Promise<NewAlertChannel | null> {
  const body = await parseJsonRecord(request);
  if (
    body === null ||
    !hasExactKeys(body, ['channelId', 'kind', 'target']) ||
    typeof body.channelId !== 'string' ||
    !isChannelId(body.channelId) ||
    !isChannelKind(body.kind) ||
    typeof body.target !== 'string' ||
    !isChannelTarget(body.kind, body.target)
  ) {
    return null;
  }
  return {
    channelId: body.channelId,
    kind: body.kind,
    target: body.target,
  };
}

async function parseJsonRecord(
  request: Request,
): Promise<Record<string, unknown> | null> {
  if (!isJson(request.headers.get('content-type')) || request.body === null) {
    return null;
  }
  try {
    const body: unknown = await request.json();
    return isRecord(body) ? body : null;
  } catch {
    return null;
  }
}

function historyQuery(url: URL): AlertHistoryQuery | null {
  const allowed = new Set(['policyDomain', 'severity', 'limit']);
  if ([...url.searchParams.keys()].some((key) => !allowed.has(key)))
    return null;
  const domains = url.searchParams.getAll('policyDomain');
  const severities = url.searchParams.getAll('severity');
  const limits = url.searchParams.getAll('limit');
  if (domains.length > 1 || severities.length > 1 || limits.length > 1)
    return null;
  const policyDomain = domains[0];
  const severity = severities[0];
  const limit =
    limits.length === 0 ? DEFAULT_LIMIT : normalizedLimit(limits[0] ?? '');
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
  if ([...url.searchParams.keys()].some((key) => key !== 'limit')) return null;
  const limits = url.searchParams.getAll('limit');
  if (limits.length > 1) return null;
  return limits.length === 0 ? DEFAULT_LIMIT : normalizedLimit(limits[0] ?? '');
}

function decodedChannelId(value: string): string | null {
  if (value === '' || value.includes('/')) return null;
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

function isScope(value: unknown): value is AlertRuleConfigV1['scope'] {
  return value === 'all' || (Array.isArray(value) && isUniqueDomains(value));
}

function isUniqueDomains(
  values: readonly unknown[],
): values is readonly string[] {
  return (
    values.every(
      (value) => typeof value === 'string' && isPolicyDomain(value),
    ) && new Set(values).size === values.length
  );
}

function isPolicyDomain(value: string): boolean {
  return (
    value.length <= 253 &&
    value === value.toLowerCase() &&
    !value.endsWith('.') &&
    value
      .split('.')
      .every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))
  );
}

function isChannelIds(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.every((item) => typeof item === 'string' && isChannelId(item)) &&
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
      (item) =>
        typeof item === 'string' ||
        typeof item === 'boolean' ||
        isFiniteNumber(item),
    )
  );
}

function isChannelTarget(kind: AlertChannelKind, value: string): boolean {
  if (value.trim() !== value || value === '' || value.length > 2048)
    return false;
  if (kind === 'email') {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(value);
  }
  try {
    const target = new URL(value);
    return (
      target.protocol === 'https:' &&
      target.username === '' &&
      target.password === '' &&
      target.hash === '' &&
      isPublicHostname(target.hostname)
    );
  } catch {
    return false;
  }
}

function isPublicHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/u, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return false;
  if (host === '::1' || host === '[::1]' || host === '0:0:0:0:0:0:0:1') {
    return false;
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(host);
  if (ipv4 === null) {
    return (
      !host.startsWith('fc') &&
      !host.startsWith('fd') &&
      !host.startsWith('fe8') &&
      !host.startsWith('fe9') &&
      !host.startsWith('fea') &&
      !host.startsWith('feb')
    );
  }
  const octets = ipv4.slice(1).map(Number);
  if (octets.some((octet) => octet > 255)) return false;
  const [first, second] = octets;
  return !(
    first === 0 ||
    first === 10 ||
    first === 127 ||
    (first === 169 && second === 254) ||
    (first === 172 && second !== undefined && second >= 16 && second <= 31) ||
    (first === 192 && second === 168)
  );
}

function isJson(value: string | null): boolean {
  return value?.split(';', 1)[0]?.trim().toLowerCase() === 'application/json';
}

function isSeverity(value: unknown): value is AlertSeverity {
  return value === 'critical' || value === 'warn' || value === 'info';
}

function isChannelKind(value: unknown): value is AlertChannelKind {
  return (
    value === 'webhook' ||
    value === 'email' ||
    value === 'slack' ||
    value === 'teams'
  );
}

function isFiniteNonnegative(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
): boolean {
  const keys = Object.keys(value);
  return (
    keys.length === expected.length &&
    expected.every((key) => keys.includes(key))
  );
}

function hasInput(request: Request, url: URL): boolean {
  return request.body !== null || [...url.searchParams].length !== 0;
}

function methodNotAllowed(allow: string): Response {
  return apiError(405, 'method-not-allowed', 'Method not allowed', { allow });
}

function invalidRequest(): Response {
  return apiError(400, 'invalid-request', 'Request input is invalid');
}

function resourceNotFound(message: string): Response {
  return apiError(404, 'resource-not-found', message);
}

function configurationError(): Response {
  return apiError(500, 'configuration-error', 'Internal configuration error');
}

function internalError(): Response {
  return apiError(500, 'internal-error', 'Internal server error');
}
