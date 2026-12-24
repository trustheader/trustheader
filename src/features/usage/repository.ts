const PAGE_SIZE = 1_000;
const DEFAULT_MAX_LIST_PAGES = 10;
const TREND_WINDOW_DAYS = 30;
const BYTES_PER_GIGABYTE = 1_000_000_000;
const R2_STANDARD_LEGACY_USD_PER_GB_MONTH = 0.015;
const R2_STANDARD_2027_USD_PER_GB_MONTH = 0.0185;
const R2_NEW_SUBSCRIPTION_RATE_START = Date.parse("2027-01-01T00:00:00.000Z");
const R2_EXISTING_SUBSCRIPTION_RATE_START = Date.parse("2027-03-15T00:00:00.000Z");
const R2_INCLUDED_GB_MONTH = 10;
const D1_PAID_STORAGE_USD_PER_GB_MONTH = 0.75;
const D1_PAID_INCLUDED_GB_MONTH = 5;
const MAX_LARGEST_CONSUMERS = 10;

export type UsageStoreName = "r2" | "d1" | "kv";

export interface UsageStoreMeasurement {
  readonly store: UsageStoreName;
  readonly label: string;
  readonly count: number | null;
  readonly bytes: number | null;
  readonly trend: UsageTrend | null;
  readonly unavailable: string | null;
  readonly truncated?: boolean;
}

export interface UsageTrend {
  readonly recentCount: number | null;
  readonly previousCount: number | null;
  readonly recentBytes: number | null;
  readonly previousBytes: number | null;
  readonly windowDays: number;
  readonly detail: string;
}

export interface UsageConsumer {
  readonly store: UsageStoreName;
  readonly policyDomain: string;
  readonly count: number;
  readonly bytes: null;
}

export interface UsageSnapshot {
  readonly measuredAt: string;
  readonly stores: readonly UsageStoreMeasurement[];
  readonly largestConsumers: readonly UsageConsumer[];
  readonly approximateCost: {
    readonly label: "Approximate monthly storage cost";
    readonly amountUsd: number;
    readonly assumptions: readonly string[];
  };
}

export interface UsageRepository {
  load(tenantId: string, measuredAt: Date): Promise<UsageSnapshot>;
}

interface UsageArchiveObject {
  readonly key?: string;
  readonly size: number;
  readonly uploaded: Date;
}

export interface UsageArchiveBucket {
  list(options?: {
    readonly limit?: number;
    readonly cursor?: string;
    readonly prefix?: string;
  }): Promise<{
    readonly objects: readonly UsageArchiveObject[];
    readonly truncated: boolean;
    readonly cursor?: string;
  }>;
}

export interface UsageCache {
  list(options?: {
    readonly limit?: number;
    readonly cursor?: string | null;
    readonly prefix?: string;
  }): Promise<{
    readonly keys: readonly unknown[];
    readonly list_complete: boolean;
    readonly cursor?: string;
  }>;
}

export interface UsageDatabase {
  prepare(sql: string): {
    bind(...values: readonly unknown[]): {
      all(): Promise<{ readonly results: readonly Record<string, unknown>[] }>;
    };
  };
}

const reportCountsSql = `
  SELECT
    COUNT(*) AS report_count,
    SUM(CASE WHEN received_at >= ? AND received_at < ? THEN 1 ELSE 0 END) AS recent_report_count,
    SUM(CASE WHEN received_at >= ? AND received_at < ? THEN 1 ELSE 0 END) AS previous_report_count
  FROM report
  WHERE tenant_id = ?
`;

const largestD1ConsumersSql = `
  SELECT report.policy_domain, COUNT(*) AS report_count
  FROM report
  INNER JOIN monitored_domain
    ON monitored_domain.tenant_id = report.tenant_id
    AND monitored_domain.domain = report.policy_domain
  WHERE report.tenant_id = ?
  GROUP BY report.policy_domain
  ORDER BY report_count DESC, report.policy_domain ASC
  LIMIT ?
`;

/**
 * Reads storage values from the bound services. A value is absent when its
 * binding does not expose it; this repository never derives a byte count from
 * a key count or from input metadata.
 */
export function createUsageRepository(options: {
  readonly archive: UsageArchiveBucket;
  readonly cache: UsageCache;
  readonly database: UsageDatabase;
  readonly maxListPages?: number;
  readonly sharedBindings?: boolean;
}): UsageRepository {
  const maxListPages = requiredPositiveInteger(
    options.maxListPages ?? DEFAULT_MAX_LIST_PAGES,
    "maxListPages",
  );
  return {
    async load(tenantId, measuredAt) {
      const tenant = requiredTenantId(tenantId);
      const at = requiredMeasurementTime(measuredAt);
      const archive = await measureArchive(
        options.archive,
        at,
        maxListPages,
        options.sharedBindings ? { database: options.database, tenant } : undefined,
      );
      const cachePrefix = options.sharedBindings
        ? "portfolio-monitor:rotation:" + encodeURIComponent(tenant)
        : undefined;
      const d1 = await measureD1(options.database, tenant, at);
      const kv = await measureKv(options.cache, maxListPages, cachePrefix);
      const largestConsumers = await largestD1Consumers(options.database, tenant);

      return {
        measuredAt: at.toISOString(),
        stores: [archive, d1, kv],
        largestConsumers,
        approximateCost: approximateStorageCost(archive.bytes, d1.bytes, at),
      };
    },
  };
}

async function measureArchive(
  archive: UsageArchiveBucket,
  measuredAt: Date,
  maxListPages: number,
  scope?: { database: UsageDatabase; tenant: string },
): Promise<UsageStoreMeasurement> {
  try {
    let cursor: string | undefined;
    let truncated = true;
    let pages = 0;
    let count = 0;
    let bytes = 0;
    let recentCount = 0;
    let recentBytes = 0;
    let previousCount = 0;
    let previousBytes = 0;
    const recentStart = new Date(measuredAt.valueOf() - TREND_WINDOW_DAYS * 24 * 60 * 60 * 1_000);
    const previousStart = new Date(
      recentStart.valueOf() - TREND_WINDOW_DAYS * 24 * 60 * 60 * 1_000,
    );

    while (truncated && pages < maxListPages) {
      pages += 1;
      const page = await archive.list({
        limit: PAGE_SIZE,
        ...(cursor === undefined ? {} : { cursor }),
        ...(scope === undefined ? {} : { prefix: "raw/" }),
      });
      // Raw archive keys contain the report type and date, never the tenant.
      // Use the indexed report reference to establish ownership for each page.
      const owned =
        scope === undefined
          ? null
          : new Set(
              (
                await scope.database
                  .prepare(
                    `SELECT r2_key FROM report WHERE tenant_id = ? AND r2_key IN (SELECT value FROM json_each(?))`,
                  )
                  .bind(scope.tenant, JSON.stringify(page.objects.map((object) => object.key)))
                  .all()
              ).results.map((row) => row.r2_key),
            );
      for (const object of page.objects) {
        if (owned !== null && !owned.has(object.key)) continue;
        const size = requiredNonNegativeInteger(object.size, "R2 object size");
        if (!(object.uploaded instanceof Date) || Number.isNaN(object.uploaded.valueOf())) {
          throw new Error("R2 object upload time is invalid");
        }
        count += 1;
        bytes += size;
        if (object.uploaded >= recentStart && object.uploaded <= measuredAt) {
          recentCount += 1;
          recentBytes += size;
        } else if (object.uploaded >= previousStart && object.uploaded < recentStart) {
          previousCount += 1;
          previousBytes += size;
        }
      }
      truncated = page.truncated;
      cursor = page.cursor;
      if (truncated && (cursor === undefined || cursor === "")) {
        throw new Error("R2 list response omitted its continuation cursor");
      }
    }

    return {
      store: "r2",
      label: scope === undefined ? "Archive (R2)" : "Tenant report archive (R2)",
      count,
      bytes,
      trend: {
        recentCount,
        previousCount,
        recentBytes,
        previousBytes,
        windowDays: TREND_WINDOW_DAYS,
        detail: truncated
          ? "Bounded sample of retained archive objects grouped by upload time; listing reached the pagination cap."
          : "Current retained archive objects grouped by upload time.",
      },
      unavailable: truncated
        ? "R2 listing reached the per-request pagination cap; counts and bytes reflect a partial scan."
        : null,
      ...(truncated ? { truncated: true } : {}),
    };
  } catch {
    return unavailableStore("r2", "Archive (R2)", "R2 object measurements are unavailable.");
  }
}

async function measureD1(
  database: UsageDatabase,
  tenantId: string,
  measuredAt: Date,
): Promise<UsageStoreMeasurement> {
  const reports = await reportCounts(database, tenantId, measuredAt);
  try {
    const pageCount = rowInteger(
      await database.prepare("PRAGMA page_count").bind().all(),
      "page_count",
    );
    const pageSize = rowInteger(
      await database.prepare("PRAGMA page_size").bind().all(),
      "page_size",
    );
    return {
      store: "d1",
      label: "Database (D1)",
      count: reports?.count ?? null,
      bytes: pageCount * pageSize,
      trend: reports?.trend ?? null,
      unavailable: null,
    };
  } catch {
    return {
      store: "d1",
      label: "Database (D1)",
      count: reports?.count ?? null,
      bytes: null,
      trend: null,
      unavailable: "D1 allocation bytes are unavailable from this database binding.",
    };
  }
}

async function measureKv(
  cache: UsageCache,
  maxListPages: number,
  prefix?: string,
): Promise<UsageStoreMeasurement> {
  try {
    let cursor: string | undefined;
    let complete = false;
    let pages = 0;
    let count = 0;
    while (!complete && pages < maxListPages) {
      pages += 1;
      const page = await cache.list({
        limit: PAGE_SIZE,
        ...(cursor === undefined ? {} : { cursor }),
        ...(prefix === undefined ? {} : { prefix }),
      });
      count +=
        prefix === undefined
          ? page.keys.length
          : page.keys.filter(
              (key) =>
                typeof key === "object" && key !== null && "name" in key && key.name === prefix,
            ).length;
      complete = page.list_complete;
      cursor = page.cursor;
      if (!complete && (cursor === undefined || cursor === "")) {
        throw new Error("KV list response omitted its continuation cursor");
      }
    }
    const truncated = !complete;
    return {
      store: "kv",
      label: prefix === undefined ? "Cache (KV)" : "Tenant rotation state (KV)",
      count,
      bytes: null,
      trend: null,
      unavailable: truncated
        ? "Workers KV list results do not include stored value sizes; listing reached the per-request pagination cap."
        : "Workers KV list results do not include stored value sizes.",
      ...(truncated ? { truncated: true } : {}),
    };
  } catch {
    return unavailableStore("kv", "Cache (KV)", "Workers KV measurements are unavailable.");
  }
}

async function reportCounts(
  database: UsageDatabase,
  tenantId: string,
  measuredAt: Date,
): Promise<{ readonly count: number; readonly trend: UsageTrend } | null> {
  try {
    const recentStart = new Date(measuredAt.valueOf() - TREND_WINDOW_DAYS * 24 * 60 * 60 * 1_000);
    const previousStart = new Date(
      recentStart.valueOf() - TREND_WINDOW_DAYS * 24 * 60 * 60 * 1_000,
    );
    const result = await database
      .prepare(reportCountsSql)
      .bind(
        recentStart.toISOString(),
        measuredAt.toISOString(),
        previousStart.toISOString(),
        recentStart.toISOString(),
        tenantId,
      )
      .all();
    const row = result.results[0];
    if (row === undefined) throw new Error("report count result is absent");
    return {
      count: requiredNonNegativeInteger(row.report_count, "report_count"),
      trend: {
        recentCount: requiredNonNegativeInteger(row.recent_report_count, "recent_report_count"),
        previousCount: requiredNonNegativeInteger(
          row.previous_report_count,
          "previous_report_count",
        ),
        recentBytes: null,
        previousBytes: null,
        windowDays: TREND_WINDOW_DAYS,
        detail:
          "Current retained D1 report records grouped by receipt time; this is not database-byte growth.",
      },
    };
  } catch {
    return null;
  }
}

async function largestD1Consumers(
  database: UsageDatabase,
  tenantId: string,
): Promise<readonly UsageConsumer[]> {
  try {
    const result = await database
      .prepare(largestD1ConsumersSql)
      .bind(tenantId, MAX_LARGEST_CONSUMERS)
      .all();
    return result.results.map((row) => ({
      store: "d1",
      policyDomain: requiredNonBlankText(row.policy_domain, "policy_domain").toLowerCase(),
      count: requiredNonNegativeInteger(row.report_count, "report_count"),
      bytes: null,
    }));
  } catch {
    return [];
  }
}

function unavailableStore(
  store: UsageStoreName,
  label: string,
  unavailable: string,
): UsageStoreMeasurement {
  return { store, label, count: null, bytes: null, trend: null, unavailable };
}

function r2StandardPricing(measuredAt: Date): {
  readonly usdPerGbMonth: number;
  readonly assumption: string;
} {
  const timestamp = measuredAt.valueOf();
  if (timestamp < R2_NEW_SUBSCRIPTION_RATE_START) {
    return {
      usdPerGbMonth: R2_STANDARD_LEGACY_USD_PER_GB_MONTH,
      assumption:
        "Assumes R2 Standard storage at $0.015 per GB-month (rising to $0.0185 for PAYG subscriptions started or restarted from 2027-01-01 and existing PAYG from 2027-03-15; contract rates hold until renewal) with the account's 10 GB-month included allowance available to this deployment.",
    };
  }
  if (timestamp < R2_EXISTING_SUBSCRIPTION_RATE_START) {
    return {
      usdPerGbMonth: R2_STANDARD_LEGACY_USD_PER_GB_MONTH,
      assumption:
        "Assumes existing-cohort PAYG R2 Standard storage at $0.015 per GB-month (PAYG subscriptions started or restarted from 2027-01-01 pay $0.0185; existing PAYG moves to $0.0185 on 2027-03-15; contract rates hold until renewal) with the account's 10 GB-month included allowance available to this deployment.",
    };
  }
  return {
    usdPerGbMonth: R2_STANDARD_2027_USD_PER_GB_MONTH,
    assumption:
      "Assumes PAYG R2 Standard storage at $0.0185 per GB-month (contract rates hold until renewal) with the account's 10 GB-month included allowance available to this deployment.",
  };
}

function approximateStorageCost(
  r2Bytes: number | null,
  d1Bytes: number | null,
  measuredAt: Date,
): UsageSnapshot["approximateCost"] {
  const r2Pricing = r2StandardPricing(measuredAt);
  const r2Gb = r2Bytes === null ? 0 : r2Bytes / BYTES_PER_GIGABYTE;
  const d1Gb = d1Bytes === null ? 0 : d1Bytes / BYTES_PER_GIGABYTE;
  const amountUsd =
    Math.max(0, r2Gb - R2_INCLUDED_GB_MONTH) * r2Pricing.usdPerGbMonth +
    Math.max(0, d1Gb - D1_PAID_INCLUDED_GB_MONTH) * D1_PAID_STORAGE_USD_PER_GB_MONTH;
  return {
    label: "Approximate monthly storage cost",
    amountUsd: Math.round(amountUsd * 10_000) / 10_000,
    assumptions: [
      "Uses current measured storage as a 30-day average; actual billing uses daily peak storage.",
      r2Pricing.assumption,
      "Assumes D1 paid-plan storage at $0.75 per GB-month after 5 GB included.",
      "Excludes request, row-read, row-write, retrieval, egress, plan-base, and KV charges.",
    ],
  };
}

function requiredTenantId(value: string): string {
  return requiredNonBlankText(value, "tenantId");
}

function requiredMeasurementTime(value: Date): Date {
  if (!(value instanceof Date) || Number.isNaN(value.valueOf())) {
    throw new Error("measuredAt must be a valid date");
  }
  return value;
}

function rowInteger(
  result: { readonly results: readonly Record<string, unknown>[] },
  field: string,
): number {
  const row = result.results[0];
  if (row === undefined) throw new Error(`${field} result is absent`);
  return requiredNonNegativeInteger(row[field], field);
}

function requiredPositiveInteger(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${field} must be a positive safe integer`);
  }
  return value;
}

function requiredNonNegativeInteger(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${field} must be a non-negative safe integer`);
  }
  return value;
}

function requiredNonBlankText(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`${field} is required`);
  return value.trim();
}
