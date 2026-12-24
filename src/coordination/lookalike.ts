import { loadPublicSuffixIndex } from "../assessment/checks/dmarc/public-suffix";
import {
  type CachedCommunitySupplement,
  type CommunitySupplementCache,
  createPrimaryCtClient,
  KvLookalikeDismissalStore,
  type LookalikeCronResult,
  runLookalikeCron,
  type SkippedCtCandidate,
} from "../assessment/checks/lookalike";
import { persistFindings } from "../features/lookalike";
import {
  createD1SubdomainObservationRepository,
  persistReturnedCtSubdomains,
} from "../features/subdomains/repository";
import { defaultFetch } from "../shared/fetcher";
import { createResolver } from "../shared/resolver";

const SCHEDULER_KEY_PREFIX = "lookalike:scheduler:v1";
const CURSOR_KEY_PREFIX = "lookalike:cursor:v1";
const DEFAULT_MAX_DOMAINS = 8;
const DEFAULT_MAX_QUERIES = 16;
const DEFAULT_CONCURRENCY = 4;
const DEFAULT_MIN_INTERVAL_MS = 800;
const MODULE_WALL_CLOCK_BUDGET_MS = 45_000;
const MAX_CONSECUTIVE_CURSOR_STALLS = 3;

export interface ScheduledLookalikeEnvironment {
  readonly DB: D1Database;
  readonly CACHE: KVNamespace;
  readonly REFERENCE_DATA: R2Bucket;
  readonly DEFAULT_TENANT_ID: string;
  readonly DNS_RESOLVER_PRIMARY?: string;
  readonly DNS_RESOLVER_SECONDARY?: string;
  readonly LOOKALIKE_ENABLED?: string;
  readonly LOOKALIKE_MAX_DOMAINS?: string;
  readonly LOOKALIKE_CT_QUERY_BUDGET?: string;
  readonly LOOKALIKE_COMMUNITY_ENDPOINT?: string;
}

export interface ScheduledLookalikeSummary {
  readonly enabled: boolean;
  readonly domainsExamined: number;
  readonly queriesExecuted: number;
  readonly findings: number;
  readonly unavailableQueries: number;
  readonly unavailableSupplements: number;
  readonly failedDomains: number;
  readonly stoppedByBudget: boolean;
  readonly nextDomainCursor: string | null;
  readonly skippedCandidates: readonly SkippedCtCandidate[];
}

export interface ScheduledLookalikeOptions {
  readonly now?: () => number;
  readonly scheduleAlertEvaluation?: (tenantId: string) => Promise<void>;
  readonly fetcher?: typeof fetch;
  readonly minIntervalMs?: number;
  readonly wallClockBudgetMs?: number;
  readonly communityTimeoutMs?: number;
}

interface LookalikeScheduleCursor {
  readonly domain: string;
}

interface LookalikeCandidateCursor {
  readonly nextStartAt: number;
  readonly consecutiveFailures?: number;
}

interface MonitoredDomainRow {
  readonly domain: string;
}

interface LookalikeCommunityCache extends CommunitySupplementCache {
  get(key: string): Promise<CachedCommunitySupplement | null>;
}

/**
 * Runs the CT monitor from the processor cron only. It is deliberately not a
 * coordinator handler: the coordinator's existing `assessment` kind is also
 * reachable through the authenticated API, and attaching CT work there would
 * turn an on-demand assessment into an external scan.
 */
export async function runScheduledLookalikeMonitoring(
  env: ScheduledLookalikeEnvironment,
  options: ScheduledLookalikeOptions = {},
): Promise<ScheduledLookalikeSummary> {
  if (!isEnabled(env.LOOKALIKE_ENABLED)) {
    return {
      enabled: false,
      domainsExamined: 0,
      queriesExecuted: 0,
      findings: 0,
      unavailableQueries: 0,
      unavailableSupplements: 0,
      failedDomains: 0,
      stoppedByBudget: false,
      nextDomainCursor: null,
      skippedCandidates: Object.freeze([]),
    };
  }

  const now = options.now ?? Date.now;
  const wallClockBudgetMs = options.wallClockBudgetMs ?? MODULE_WALL_CLOCK_BUDGET_MS;
  const startedAt = now();
  const defaultTenantId = requiredTenantId(env.DEFAULT_TENANT_ID);
  const maxDomains = boundedConfig(
    env.LOOKALIKE_MAX_DOMAINS,
    DEFAULT_MAX_DOMAINS,
    1,
    64,
    "LOOKALIKE_MAX_DOMAINS",
  );
  const maxQueries = boundedConfig(
    env.LOOKALIKE_CT_QUERY_BUDGET,
    DEFAULT_MAX_QUERIES,
    1,
    100,
    "LOOKALIKE_CT_QUERY_BUDGET",
  );
  const tenants = await listActiveTenants(env.DB, defaultTenantId);
  const tenantCursorKey = "lookalike:last-tenant:v1";
  const lastTenant = tenants.length > 1 ? await env.CACHE.get(tenantCursorKey) : null;
  const start = lastTenant === null ? 0 : tenants.indexOf(lastTenant) + 1;
  const tenantPages: Array<{
    readonly tenantId: string;
    readonly schedulerKey: string;
    readonly scheduleCursor: LookalikeScheduleCursor | null;
    readonly rows: readonly MonitoredDomainRow[];
  }> = [];
  for (const tenantId of [...tenants.slice(start), ...tenants.slice(0, start)]) {
    const schedulerKey = scheduleKey(tenantId);
    let scheduleCursor = await readScheduleCursor(env.CACHE, schedulerKey);
    let rows = await listDomains(env.DB, tenantId, scheduleCursor?.domain ?? null, maxDomains);
    if (rows.length === 0 && scheduleCursor !== null) {
      await env.CACHE.delete(schedulerKey);
      scheduleCursor = null;
      rows = await listDomains(env.DB, tenantId, null, maxDomains);
    }
    if (rows.length > 0) {
      tenantPages.push({ tenantId, schedulerKey, scheduleCursor, rows });
    }
  }
  const totalDomains = tenantPages.reduce((sum, page) => sum + page.rows.length, 0);
  if (totalDomains === 0) {
    return {
      enabled: true,
      domainsExamined: 0,
      queriesExecuted: 0,
      findings: 0,
      unavailableQueries: 0,
      unavailableSupplements: 0,
      failedDomains: 0,
      stoppedByBudget: false,
      nextDomainCursor: null,
      skippedCandidates: Object.freeze([]),
    };
  }

  const fetcher = options.fetcher ?? defaultFetch;
  const primary = createPrimaryCtClient({
    fetcher,
    now,
    minIntervalMs: options.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS,
  });
  const publicSuffixIndex = await loadPublicSuffixIndex({
    bucket: env.REFERENCE_DATA,
  }).catch(() => undefined);
  const dismissalStore = new KvLookalikeDismissalStore(env.CACHE);
  const community = createCommunityCache(env.CACHE);
  const communityEndpoint = env.LOOKALIKE_COMMUNITY_ENDPOINT?.trim() ?? "";
  let findings = 0;
  let queriesExecuted = 0;
  let remainingQueries = maxQueries;
  let unavailableQueries = 0;
  let unavailableSupplements = 0;
  let failedDomains = 0;
  let domainsExamined = 0;
  let nextDomainCursor: string | null = null;
  let stoppedByBudget = false;
  const skippedCandidates: SkippedCtCandidate[] = [];

  let lastExaminedTenant: string | null = null;
  for (const page of tenantPages) {
    const { tenantId, schedulerKey, scheduleCursor, rows } = page;
    let tenantExamined = 0;
    let hasPersistedFindings = false;
    let tenantLastDomain: string | null = null;

    for (const row of rows) {
      if (remainingQueries <= 0) {
        break;
      }
      if (now() - startedAt >= wallClockBudgetMs) {
        stoppedByBudget = true;
        break;
      }
      const remainingDomains = Math.max(1, totalDomains - domainsExamined);
      const domainBudget = Math.max(1, Math.ceil(remainingQueries / remainingDomains));
      const domain = row.domain.trim().toLowerCase();
      try {
        const cursorKey = candidateCursorKey(tenantId, domain);
        const cursor = await readCandidateCursor(env.CACHE, cursorKey);
        const result = await runLookalikeCron({
          trigger: "cron",
          domain,
          primary,
          tenantId,
          ...(publicSuffixIndex === undefined ? {} : { publicSuffixIndex }),
          dismissalStore,
          maxQueries: domainBudget,
          startAt: cursor?.nextStartAt ?? 0,
          concurrency: DEFAULT_CONCURRENCY,
          now,
          ...(communityEndpoint === ""
            ? {}
            : {
                community: {
                  endpoint: communityEndpoint,
                  cache: community,
                  fetcher,
                  ...(options.communityTimeoutMs === undefined
                    ? {}
                    : { timeoutMs: options.communityTimeoutMs }),
                },
              }),
        });
        await persistFindings(
          env.DB,
          tenantId,
          domain,
          result.findings,
          env.DNS_RESOLVER_PRIMARY && env.DNS_RESOLVER_SECONDARY
            ? createResolver({
                primaryEndpoint: env.DNS_RESOLVER_PRIMARY,
                secondaryEndpoint: env.DNS_RESOLVER_SECONDARY,
              })
            : undefined,
        );
        hasPersistedFindings ||= result.findings.length > 0;
        await persistReturnedCtSubdomains(
          createD1SubdomainObservationRepository(env.DB),
          tenantId,
          domain,
          result.findings,
        );
        // Observation upserts are idempotent. Advance only after they persist so
        // a transient D1 failure retries this candidate batch on the next run.
        const cursorOutcome = await persistCandidateCursor(env.CACHE, cursorKey, cursor, result);
        const domainSkipped =
          cursorOutcome.skippedByStall === null
            ? result.skippedCandidates
            : Object.freeze([...result.skippedCandidates, cursorOutcome.skippedByStall]);
        skippedCandidates.push(...domainSkipped);
        queriesExecuted += result.queriedCount;
        remainingQueries = Math.max(0, remainingQueries - result.queriedCount);
        findings += result.findings.length;
        unavailableQueries += result.unavailableQueries;
        if (result.community !== null && result.community.status !== "fresh") {
          unavailableSupplements += 1;
        }
        await persistScheduleCursor(env.CACHE, schedulerKey, { domain });
        logLookalikeResult(tenantId, domain, result, cursorOutcome, domainSkipped);
      } catch (error: unknown) {
        failedDomains += 1;
        remainingQueries = Math.max(0, remainingQueries - domainBudget);
        logLookalikeDomainFailure(tenantId, domain, error);
        try {
          await persistScheduleCursor(env.CACHE, schedulerKey, { domain });
        } catch {
          console.error(
            JSON.stringify({
              timestamp: new Date(now()).toISOString(),
              level: "error",
              event: "lookalike-monitoring-cursor-failed",
              worker: "processor",
              tenantId,
              domain,
            }),
          );
        }
      } finally {
        domainsExamined += 1;
        tenantExamined += 1;
        lastExaminedTenant = tenantId;
        tenantLastDomain = domain;
      }
    }

    if (hasPersistedFindings) await options.scheduleAlertEvaluation?.(tenantId);
    const exhaustedDomainPage =
      !stoppedByBudget && tenantExamined === rows.length && rows.length < maxDomains;
    if (exhaustedDomainPage) {
      await env.CACHE.delete(schedulerKey);
    }
    nextDomainCursor = exhaustedDomainPage
      ? null
      : (tenantLastDomain ?? scheduleCursor?.domain ?? null);

    if (stoppedByBudget || remainingQueries <= 0) {
      break;
    }
  }

  if (tenants.length > 1 && lastExaminedTenant !== null) {
    await env.CACHE.put(tenantCursorKey, lastExaminedTenant);
  }

  return {
    enabled: true,
    domainsExamined,
    queriesExecuted,
    findings,
    unavailableQueries,
    unavailableSupplements,
    failedDomains,
    stoppedByBudget,
    nextDomainCursor,
    skippedCandidates: Object.freeze(skippedCandidates),
  };
}

async function listActiveTenants(
  database: D1Database,
  defaultTenantId: string,
): Promise<readonly string[]> {
  try {
    const result = await database
      .prepare(
        `SELECT DISTINCT tenant_id FROM monitored_domain
         WHERE is_active = 1
         ORDER BY tenant_id`,
      )
      .all<{ readonly tenant_id?: unknown }>();
    const tenants = result.results
      .map((row) => (typeof row.tenant_id === "string" ? row.tenant_id.trim() : ""))
      .filter((tenantId) => tenantId !== "");
    return tenants.length > 0 ? tenants : [defaultTenantId];
  } catch {
    return [defaultTenantId];
  }
}

async function listDomains(
  database: D1Database,
  tenantId: string,
  after: string | null,
  limit: number,
): Promise<readonly MonitoredDomainRow[]> {
  const result =
    after === null
      ? await database
          .prepare(
            `SELECT domain FROM monitored_domain
             WHERE tenant_id = ? AND is_active = 1
             ORDER BY domain LIMIT ?`,
          )
          .bind(tenantId, limit)
          .all<MonitoredDomainRow>()
      : await database
          .prepare(
            `SELECT domain FROM monitored_domain
             WHERE tenant_id = ? AND is_active = 1 AND domain > ?
             ORDER BY domain LIMIT ?`,
          )
          .bind(tenantId, after, limit)
          .all<MonitoredDomainRow>();
  return result.results;
}

function createCommunityCache(kv: KVNamespace): LookalikeCommunityCache {
  return {
    async get(key: string): Promise<CachedCommunitySupplement | null> {
      return kv.get<CachedCommunitySupplement>(key, "json");
    },
    async put(key: string, value: CachedCommunitySupplement): Promise<void> {
      await kv.put(key, JSON.stringify(value));
    },
  };
}

async function readScheduleCursor(
  kv: KVNamespace,
  key: string,
): Promise<LookalikeScheduleCursor | null> {
  const value = await kv.get<LookalikeScheduleCursor>(key, "json");
  return value !== null && typeof value.domain === "string" && value.domain !== "" ? value : null;
}

async function persistScheduleCursor(
  kv: KVNamespace,
  key: string,
  cursor: LookalikeScheduleCursor,
): Promise<void> {
  await kv.put(key, JSON.stringify(cursor));
}

async function readCandidateCursor(
  kv: KVNamespace,
  key: string,
): Promise<LookalikeCandidateCursor | null> {
  const value = await kv.get<LookalikeCandidateCursor>(key, "json");
  if (value === null || !Number.isSafeInteger(value.nextStartAt) || value.nextStartAt < 0) {
    return null;
  }
  const consecutiveFailures =
    Number.isSafeInteger(value.consecutiveFailures) && (value.consecutiveFailures ?? 0) > 0
      ? value.consecutiveFailures
      : undefined;
  return consecutiveFailures === undefined
    ? { nextStartAt: value.nextStartAt }
    : { nextStartAt: value.nextStartAt, consecutiveFailures };
}

async function persistCandidateCursor(
  kv: KVNamespace,
  key: string,
  previousCursor: LookalikeCandidateCursor | null,
  result: Pick<
    LookalikeCronResult,
    "candidates" | "nextStartAt" | "exhausted" | "stalledCandidate"
  >,
): Promise<{
  readonly nextStartAt: number;
  readonly exhausted: boolean;
  readonly skippedByStall: SkippedCtCandidate | null;
}> {
  if (result.stalledCandidate === null) {
    const nextStartAt = result.exhausted ? 0 : result.nextStartAt;
    await kv.put(key, JSON.stringify({ nextStartAt }));
    return { nextStartAt, exhausted: result.exhausted, skippedByStall: null };
  }
  const priorFailures =
    previousCursor !== null && previousCursor.nextStartAt === result.nextStartAt
      ? (previousCursor.consecutiveFailures ?? 0)
      : 0;
  const consecutiveFailures = priorFailures + 1;
  if (consecutiveFailures >= MAX_CONSECUTIVE_CURSOR_STALLS) {
    const advanced = result.nextStartAt + 1;
    const exhausted = advanced >= result.candidates.length;
    const nextStartAt = exhausted ? 0 : advanced;
    await kv.put(key, JSON.stringify({ nextStartAt }));
    return { nextStartAt, exhausted, skippedByStall: result.stalledCandidate };
  }
  await kv.put(key, JSON.stringify({ nextStartAt: result.nextStartAt, consecutiveFailures }));
  return { nextStartAt: result.nextStartAt, exhausted: false, skippedByStall: null };
}

function logLookalikeResult(
  tenantId: string,
  domain: string,
  result: LookalikeCronResult,
  cursorOutcome: { readonly nextStartAt: number; readonly exhausted: boolean },
  skippedCandidates: readonly SkippedCtCandidate[],
): void {
  console.log(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      level: "info",
      event: "lookalike-monitoring-complete",
      worker: "processor",
      tenantId,
      domain,
      findings: result.findings.length,
      unavailableQueries: result.unavailableQueries,
      nextStartAt: cursorOutcome.nextStartAt,
      exhausted: cursorOutcome.exhausted,
      skippedCandidates,
      communityStatus: result.community?.status ?? null,
      communityReason: result.community?.reason ?? null,
    }),
  );
}

function logLookalikeDomainFailure(tenantId: string, domain: string, error: unknown): void {
  console.error(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      level: "error",
      event: "lookalike-monitoring-domain-failed",
      worker: "processor",
      tenantId,
      domain,
      error: error instanceof Error ? error.name : "unknown-error",
    }),
  );
}

function scheduleKey(tenantId: string): string {
  return `${SCHEDULER_KEY_PREFIX}:${encodeURIComponent(tenantId)}`;
}

function candidateCursorKey(tenantId: string, domain: string): string {
  return `${CURSOR_KEY_PREFIX}:${encodeURIComponent(tenantId)}:${encodeURIComponent(domain)}`;
}

function isEnabled(value: string | undefined): boolean {
  return value?.trim().toLowerCase() === "true";
}

function requiredTenantId(value: string): string {
  const tenantId = value.trim();
  if (tenantId === "") throw new Error("DEFAULT_TENANT_ID is invalid.");
  return tenantId;
}

function boundedConfig(
  value: string | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
  name: string,
): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${name} must be an integer from ${String(minimum)} to ${String(maximum)}.`);
  }
  return parsed;
}
