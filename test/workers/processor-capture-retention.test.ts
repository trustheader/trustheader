import { describe, expect, it, vi } from "vitest";

const maintenance = vi.hoisted(() => ({
  audit: vi.fn(async () => ({ retentionDays: 365, deleted: 0, deferred: false })),
  capturePurge: vi.fn(async (_cutoff: Date) => ({ deleted: 7, deferred: true })),
  chat: vi.fn(async () => ({ retentionDays: 30, deleted: 0, deferred: false })),
}));

vi.mock("../../src/maintenance/audit-retention", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/maintenance/audit-retention")>()),
  createD1AuditRetentionDatabase: vi.fn(),
  maintainAuditRetention: maintenance.audit,
  maintainChatSecurityRetention: maintenance["chat"],
}));
vi.mock("../../src/features/inbound/capture-window", () => ({
  createD1InboundCaptureWindowStore: vi.fn(() => ({
    purgeRetainedBefore: maintenance.capturePurge,
  })),
}));
vi.mock("../../src/storage/detail-retention", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/storage/detail-retention")>()),
  createD1DetailRetentionDatabase: vi.fn(),
  measureReportDetailRetentionBacklog: vi.fn(async () => ({
    eligible: 0,
    oldestEligibleAt: null,
  })),
  drainReportDetails: vi.fn(async () => ({
    dmarcRowsDeleted: 0,
    tlsrptPoliciesDeleted: 0,
    batches: 1,
    hasMore: false,
  })),
}));
vi.mock("../../src/storage/raw-archive-retention", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/storage/raw-archive-retention")>()),
  createD1RawArchiveRetentionDatabase: vi.fn(),
  maintainRawArchives: vi.fn(async () => ({
    mode: "keep-forever",
    retentionDays: null,
    rawDeleted: 0,
    decision: { disposition: "admit" },
  })),
}));
vi.mock("../../src/storage/resolved-archive-retention", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/storage/resolved-archive-retention")>()),
  createD1ResolvedArchiveRetentionDatabase: vi.fn(),
  maintainResolvedNonReportArchives: vi.fn(async () => ({
    rawDeleted: 0,
    lifecycleDeleted: 0,
    decision: { disposition: "admit" },
  })),
}));
vi.mock("../../src/storage/pre-resolution-retention", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/storage/pre-resolution-retention")>()),
  createD1PreResolutionArchiveDatabase: vi.fn(),
  measurePreResolutionRetentionBacklog: vi.fn(async () => ({
    eligible: 0,
    oldestEligibleAt: null,
  })),
  drainPreResolutionArchives: vi.fn(async () => ({
    rawDeleted: 0,
    lifecycleDeleted: 0,
    batches: 1,
    hasMore: false,
    decision: { disposition: "admit" },
  })),
}));
vi.mock("../../src/storage/receipt-events", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/storage/receipt-events")>()),
  createD1ReceiptEventDatabase: vi.fn(() => ({ deleteBefore: vi.fn(async () => 0) })),
}));
vi.mock("../../src/storage/report-authenticity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/storage/report-authenticity")>()),
  drainPendingAuthenticityReplays: vi.fn(async () => undefined),
}));
vi.mock("../../src/features/exports/processor", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/features/exports/processor")>()),
  runScheduledExports: vi.fn(async () => ({ tenants: 0, results: {}, failures: [] })),
}));
vi.mock("../../src/enrichment/asn-index", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/enrichment/asn-index")>()),
  refreshAsnIndex: vi.fn(async () => ({ status: "unchanged", ipv4Records: 0, ipv6Records: 0 })),
}));
vi.mock("../../src/assessment/checks/dmarc/public-suffix", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/assessment/checks/dmarc/public-suffix")>()),
  refreshPublicSuffixIndex: vi.fn(async () => ({ status: "unchanged", ruleCount: 0 })),
}));
vi.mock("../../src/reference-data/sending-platform-catalogue", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/reference-data/sending-platform-catalogue")>()),
  promoteSendingPlatformCatalogue: vi.fn(async () => ({
    status: "unchanged",
    snapshot: { records: [] },
  })),
}));
vi.mock("../../src/enrichment/platform-refresh", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/enrichment/platform-refresh")>()),
  refreshPlatformSourceIntelligence: vi.fn(async () => ({ status: "unchanged" })),
}));

import { createProcessorHandler } from "../../src/workers/processor";

function database(
  overrides: {
    readonly assessmentDomains?: () => Promise<never>;
    readonly tenants?: () => Promise<{ results: readonly { tenant_id: string }[] }>;
  } = {},
): D1Database {
  const all = vi.fn(async (sql: string) => {
    if (
      sql.startsWith("SELECT domain FROM monitored_domain") &&
      !sql.includes("LIMIT") &&
      overrides.assessmentDomains
    ) {
      return overrides.assessmentDomains();
    }
    if (sql === "SELECT tenant_id FROM tenant ORDER BY tenant_id" && overrides.tenants) {
      return overrides.tenants();
    }
    if (sql.includes("COUNT(*)")) {
      return { results: [{ eligible_count: 0, oldest_received_at: null }] };
    }
    return { results: [] };
  });
  const first = vi.fn(async () => null);
  const run = vi.fn(async () => ({ meta: { changes: 0 } }));
  const prepare = vi.fn((sql: string) => ({
    bind: vi.fn(() => ({ all: () => all(sql), first, run })),
    all: () => all(sql),
    first,
    run,
  }));
  return {
    prepare,
    batch: vi.fn(async () => []),
  } as unknown as D1Database;
}

function environment(): Cloudflare.ProcessorEnv {
  return {
    DB: database(),
    CACHE: {
      get: vi.fn(async () => null),
      put: vi.fn(async () => undefined),
      delete: vi.fn(async () => undefined),
    },
    ARCHIVE: {},
    INGEST_QUEUE: {},
    REFERENCE_DATA: {},
    REPORTING_DOMAIN: "example.invalid",
    NOTIFICATION_FROM_ADDRESS: "reports@example.invalid",
    APPLICATION_BASE_URL: "https://app.example.invalid",
    ALERT_CHANNEL_APPROVED_HOSTS: "[]",
    DNS_RESOLVER_PRIMARY: "https://resolver.example.invalid/primary",
    DNS_RESOLVER_SECONDARY: "https://resolver.example.invalid/secondary",
    CORRESPONDENT_ASSESSMENT_BUDGET: "1",
    DEFAULT_TENANT_ID: "tenant-synthetic",
    TENANT_COORDINATOR: {},
  } as unknown as Cloudflare.ProcessorEnv;
}

function events(calls: readonly (readonly unknown[])[]): readonly Record<string, unknown>[] {
  return calls.flatMap(([line]) => {
    try {
      return [JSON.parse(String(line)) as Record<string, unknown>];
    } catch {
      return [];
    }
  });
}

describe("processor daily job isolation", () => {
  it("reports an assessment D1 failure and runs lookalike monitoring while portfolio D1 is still pending", async () => {
    vi.useFakeTimers();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const release = Promise.withResolvers<{ results: readonly { tenant_id: string }[] }>();
    const tenants = vi.fn(async () => ({ results: [] as readonly { tenant_id: string }[] }));
    // Assessments enumerate tenants before the independent portfolio job starts.
    tenants.mockResolvedValueOnce({ results: [{ tenant_id: "tenant-synthetic" }] });
    tenants.mockImplementationOnce(() => release.promise);
    const assessmentDomains = vi.fn(() => Promise.reject(new Error("D1_ERROR: DB is overloaded")));
    const env = {
      ...environment(),
      DB: database({ assessmentDomains, tenants }),
      LOOKALIKE_ENABLED: "true",
    };
    const prepare = vi.spyOn(env.DB, "prepare");
    // Attach the rejection handler before advancing the clock.
    const settled = createProcessorHandler()
      .scheduled({ cron: "0 12 * * *" } as ScheduledController, env)
      .then(
        () => "success",
        () => "failure",
      );
    try {
      await vi.runAllTimersAsync();
      expect(events(error.mock.calls)).toContainEqual(
        expect.objectContaining({
          event: "assessment-scheduling-failed",
          errorCode: "overloaded",
        }),
      );
      expect(events(log.mock.calls).map(({ event }) => event)).toContain(
        "lookalike-monitoring-scheduled",
      );
      expect(events(error.mock.calls)).toContainEqual(
        expect.objectContaining({
          event: "portfolio-monitoring-failed",
          errorCode: "job-timeout",
        }),
      );
      expect(await settled).toBe("failure");
      expect(events(log.mock.calls)).toContainEqual(
        expect.objectContaining({
          event: "reference-data-refreshed",
          dataset: "sending-platform-spf",
        }),
      );
      release.resolve({ results: [{ tenant_id: "tenant-synthetic" }] });
      await vi.advanceTimersByTimeAsync(0);
      expect(prepare).not.toHaveBeenCalledWith(expect.stringContaining("ORDER BY is_active DESC"));
      expect(events(log.mock.calls).map(({ event }) => event)).not.toContain(
        "portfolio-monitoring-completed",
      );
    } finally {
      release.resolve({ results: [] });
      await settled;
      prepare.mockRestore();
      log.mockRestore();
      error.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe("processor inbound capture-window retention maintenance", () => {
  it("reports capture-window purge failures separately from audit retention", async () => {
    maintenance.audit.mockResolvedValue({ retentionDays: 365, deleted: 0, deferred: false });
    maintenance.capturePurge.mockRejectedValue(new Error("capture ledger unavailable"));
    maintenance["chat"].mockClear();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const handler = createProcessorHandler();

    try {
      await expect(
        handler.scheduled({ cron: "0 0 * * *" } as ScheduledController, environment()),
      ).rejects.toThrow("capture ledger unavailable");
      const events = error.mock.calls
        .map(([value]) => {
          try {
            return JSON.parse(String(value)) as { event?: string };
          } catch {
            return null;
          }
        })
        .filter((value): value is { event?: string } => value !== null)
        .map((value) => value.event);
      expect(events).toContain("inbound-capture-window-retention-failed");
      expect(events).not.toContain("audit-retention-failed");
      expect(maintenance["chat"]).toHaveBeenCalledOnce();
    } finally {
      error.mockRestore();
    }
  });

  it("logs the bounded purge result with the audit retention duration", async () => {
    const now = new Date("2026-09-08T16:00:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(now);
    maintenance.audit.mockResolvedValue({ retentionDays: 14, deleted: 0, deferred: false });
    maintenance.capturePurge.mockResolvedValue({ deleted: 7, deferred: true });
    maintenance.capturePurge.mockClear();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const handler = createProcessorHandler();
    const env = { ...environment(), AUDIT_RETENTION_DAYS: "14" };

    try {
      await handler.scheduled({ cron: "0 0 * * *" } as ScheduledController, env);
      expect(maintenance.capturePurge).toHaveBeenCalledOnce();
      expect(maintenance.capturePurge.mock.calls[0]?.[0]).toEqual(
        new Date("2026-08-25T16:00:00.000Z"),
      );
      const completion = log.mock.calls
        .map(([value]) => {
          try {
            return JSON.parse(String(value)) as Record<string, unknown>;
          } catch {
            return null;
          }
        })
        .find((value) => value?.event === "inbound-capture-window-retention-completed");
      expect(completion).toMatchObject({
        retentionDays: 14,
        deleted: 7,
        deferred: true,
      });
    } finally {
      log.mockRestore();
      vi.useRealTimers();
    }
  });
});
