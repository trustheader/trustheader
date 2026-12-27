import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseJsonc } from "../../scripts/shared/jsonc.mjs";
import { TWICE_DAILY_ASSESSMENT_CRON } from "../../src/coordination/tenant-coordinator";
import processor from "../../src/workers/processor";
import { loadMigrations } from "../support/migrated-database";

// Reference refreshes normally fetch public datasets. Keep those inputs synthetic;
// the scheduler, maintenance jobs and binding calls below are not mocked modules.
const refreshAsn = vi.hoisted(() => vi.fn());
vi.mock("../../src/enrichment/asn-index", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/enrichment/asn-index")>()),
  refreshAsnIndex: refreshAsn,
}));
vi.mock("../../src/assessment/checks/dmarc/public-suffix", async (importOriginal) => {
  const suffix =
    await importOriginal<typeof import("../../src/assessment/checks/dmarc/public-suffix")>();
  return {
    ...suffix,
    refreshPublicSuffixIndex: async () => ({ status: "unchanged", ruleCount: 1 }),
    loadPublicSuffixIndex: async () =>
      suffix.decodePublicSuffixIndex(suffix.buildPublicSuffixIndex("invalid\n")),
  };
});
vi.mock("../../src/reference-data/sending-platform-catalogue", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/reference-data/sending-platform-catalogue")>()),
  promoteSendingPlatformCatalogue: async () => ({ status: "unchanged", snapshot: { records: [] } }),
}));
const refreshSpf = vi.hoisted(() => vi.fn());
vi.mock("../../src/enrichment/platform-refresh", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/enrichment/platform-refresh")>()),
  refreshPlatformSourceIntelligence: refreshSpf,
}));

const SCHEDULED_AT = Date.UTC(2026, 0, 1, 12);
const DAILY = "0 12 * * *";
const FIVE_MINUTES = "*/5 * * * *";
// The trigger table the processor is deployed with.
const SHIPPED_CRONS = (
  parseJsonc(readFileSync("wrangler.jsonc", "utf8")) as {
    env: { processor: { triggers: { crons: readonly string[] } } };
  }
).env.processor.triggers.crons;
const FIXTURE_DETAIL = "synthetic-private-detail";
const COMMUNITY_ENDPOINT = "https://community.example.invalid/";

function fixture(
  overrides: {
    readonly metrics?: () => Promise<QueueMetrics>;
    readonly sweepUnavailable?: boolean;
    readonly failAlertSchedule?: boolean;
    readonly failLookalikeCursor?: boolean;
    readonly communityEndpoint?: string;
    readonly portfolioDomains?: readonly string[];
    readonly capturePurgeDeferred?: boolean;
    readonly captureExpiryUnavailable?: boolean;
    readonly tenantIds?: readonly string[];
    readonly activeDomainsByTenant?: Readonly<Record<string, readonly string[]>>;
    readonly referenceDataCurrentKeys?: readonly string[];
    readonly assessmentSchedule?: string;
    readonly db?: D1Database;
  } = {},
) {
  const lookalikeEnabled =
    overrides.failLookalikeCursor || overrides.communityEndpoint !== undefined;
  const tenantIds = overrides.tenantIds ?? ["tenant-synthetic"];
  const prepare = vi.fn((sql: string) => {
    let boundArgs: readonly unknown[] = [];
    const statement = {
      bind: (...args: readonly unknown[]) => {
        boundArgs = args;
        return statement;
      },
      async all() {
        if (sql.includes("AS eligible_count")) {
          return { results: [{ eligible_count: 0, oldest_received_at: null }] };
        }
        if (sql === "SELECT tenant_id FROM tenant ORDER BY tenant_id") {
          return { results: tenantIds.map((tenant_id) => ({ tenant_id })) };
        }
        if (
          overrides.activeDomainsByTenant !== undefined &&
          sql.includes("SELECT domain FROM monitored_domain") &&
          sql.includes("WHERE tenant_id = ? AND is_active = 1")
        ) {
          const tenantId = String(boundArgs[0] ?? "");
          return {
            results: (overrides.activeDomainsByTenant[tenantId] ?? []).map((domain) => ({
              domain,
            })),
          };
        }
        if (overrides.portfolioDomains !== undefined && sql.includes("FROM monitored_domain")) {
          return {
            results: overrides.portfolioDomains.map((domain) => ({
              tenant_id: "tenant-synthetic",
              domain,
              is_active: 1,
            })),
          };
        }
        if (lookalikeEnabled && sql.includes("ORDER BY domain LIMIT")) {
          return { results: [{ domain: "synthetic.example.invalid" }] };
        }
        return { results: [] };
      },
      async first() {
        return overrides.capturePurgeDeferred && sql.includes("FROM inbound_capture_window")
          ? { present: 1 }
          : null;
      },
      async run() {
        if (overrides.captureExpiryUnavailable && sql.startsWith("DELETE FROM inbound_capture\n")) {
          throw new Error(FIXTURE_DETAIL);
        }
        return { meta: { changes: 0 } };
      },
    };
    return statement;
  });
  const metrics = vi.fn(overrides.metrics ?? (async () => ({ backlogCount: 0, backlogBytes: 0 })));
  const scheduleNextRun = vi.fn(async () => {
    if (overrides.failAlertSchedule)
      throw new Error(`D1_ERROR: DB is overloaded\n${FIXTURE_DETAIL}`);
  });
  const coordinatorsByTenant = new Map<
    string,
    {
      enqueueSubject: ReturnType<typeof vi.fn>;
      scheduleNextRun: ReturnType<typeof vi.fn>;
    }
  >();
  const getCoordinator = (tenantId: string) => {
    let coordinator = coordinatorsByTenant.get(tenantId);
    if (coordinator === undefined) {
      coordinator = {
        enqueueSubject: vi.fn(async () => undefined),
        scheduleNextRun: vi.fn(async () => scheduleNextRun()),
      };
      coordinatorsByTenant.set(tenantId, coordinator);
    }
    return coordinator;
  };
  const referenceDataCurrentKeys = new Set(overrides.referenceDataCurrentKeys ?? []);
  const env = {
    DB: overrides.db ?? {
      prepare,
      batch: vi.fn(async (statements: readonly { run(): Promise<unknown> }[]) =>
        Promise.all(statements.map((statement) => statement.run())),
      ),
    },
    ARCHIVE: {
      async list() {
        if (overrides.sweepUnavailable) throw new Error(FIXTURE_DETAIL);
        return { objects: [], truncated: false };
      },
    },
    CACHE: {
      async get(key: string) {
        if (overrides.failLookalikeCursor && key.startsWith("lookalike:cursor:")) {
          throw new Error(FIXTURE_DETAIL);
        }
        return null;
      },
      put: async () => undefined,
      delete: async () => undefined,
    },
    INGEST_QUEUE: { metrics },
    REFERENCE_DATA: {
      async head(key: string) {
        return referenceDataCurrentKeys.has(key) ? { key } : null;
      },
    },
    ASSESSMENT_SCHEDULE: overrides.assessmentSchedule,
    DEFAULT_TENANT_ID: "tenant-synthetic",
    TENANT_COORDINATOR: {
      getByName: (name: string) => getCoordinator(name),
    },
    DNS_RESOLVER_PRIMARY: "https://resolver.example.invalid/primary",
    DNS_RESOLVER_SECONDARY: "https://resolver.example.invalid/secondary",
    REPORTING_DOMAIN: "example.invalid",
    NOTIFICATION_FROM_ADDRESS: "notify@example.invalid",
    APPLICATION_BASE_URL: "https://app.example.invalid",
    CORRESPONDENT_ASSESSMENT_BUDGET: "1",
    ALERT_CHANNEL_APPROVED_HOSTS: "[]",
    MAX_RAW_REPORT_BYTES: "1024",
    MAX_DECOMPRESSED_BYTES: "2048",
    LOOKALIKE_ENABLED: lookalikeEnabled ? "true" : "false",
    LOOKALIKE_CT_QUERY_BUDGET: "1",
    LOOKALIKE_COMMUNITY_ENDPOINT: overrides.communityEndpoint,
  } as unknown as Cloudflare.ProcessorEnv;
  const lines: unknown[] = [];
  vi.spyOn(console, "log").mockImplementation((line) => {
    lines.push(line);
  });
  vi.spyOn(console, "error").mockImplementation((line) => {
    lines.push(line);
  });
  const events = (event: string) =>
    lines
      .map((line) => JSON.parse(String(line)) as { event?: string })
      .filter((record) => record.event === event);
  refreshAsn.mockReset().mockResolvedValue({ status: "unchanged", ipv4Records: 0, ipv6Records: 0 });
  refreshSpf
    .mockReset()
    .mockResolvedValue({ status: "unchanged", platformCount: 0, candidateRejected: false });
  function run(cron: string) {
    return processor.scheduled({ cron, scheduledTime: SCHEDULED_AT } as ScheduledController, env, {
      waitUntil: vi.fn(),
    } as unknown as ExecutionContext);
  }
  return { run, events, lines, metrics, coordinatorsByTenant };
}

function fixtureWithSupplementOutage(primaryStatus: 200 | 400) {
  vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0]) => {
    if (input instanceof URL) {
      if (`${input.origin}${input.pathname}` === COMMUNITY_ENDPOINT) {
        return new Response(FIXTURE_DETAIL, { status: 503 });
      }
      if (input.pathname === "/v1/issuances" && input.searchParams.has("domain")) {
        return new Response("[]", { status: primaryStatus });
      }
    }
    throw new Error("Unexpected fetch in scheduled outcome fixture.");
  });
  return fixture({ communityEndpoint: COMMUNITY_ENDPOINT });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("native daily processor outcomes", () => {
  it("reports an idle noon run only after the last required job resolves", async () => {
    const { run, events, metrics } = fixture();
    const started = Promise.withResolvers<void>();
    const refresh = Promise.withResolvers<{ status: string }>();
    refreshSpf.mockImplementationOnce(() => {
      started.resolve();
      return refresh.promise;
    });
    const pending = run(DAILY);
    try {
      await Promise.race([started.promise, pending]);
      expect(events("processor-daily-completed")).toEqual([]);
    } finally {
      refresh.resolve({ status: "unchanged" });
      await pending;
    }
    expect(events("processor-daily-completed")).toEqual([
      expect.objectContaining({ cron: DAILY, scheduledTime: SCHEDULED_AT, worker: "processor" }),
    ]);
    expect(events("processor-daily-failed")).toEqual([]);
    expect(events("assessment-scheduling-completed")).toEqual([
      expect.objectContaining({ subjects: 0 }),
    ]);
    expect(events("authenticity-replay-drain-completed")).toHaveLength(1);
    expect(events("receipt-event-retention-completed")).toEqual([
      expect.objectContaining({ deleted: 0 }),
    ]);
    expect(events("lookalike-monitoring-skipped")).toEqual([
      expect.objectContaining({ reason: "disabled" }),
    ]);
    expect(events("raw-archive-retention-skipped")).toEqual([
      expect.objectContaining({ reason: "keep-forever" }),
    ]);
    expect(metrics).not.toHaveBeenCalled();
  });

  it.each([
    [
      "sweep failure returned by R2 cleanup",
      { sweepUnavailable: true },
      "export-payload-sweep",
      "failed",
    ],
    [
      "deferred capture-window retention",
      { capturePurgeDeferred: true },
      "inbound-capture-window-retention",
      "incomplete",
    ],
    [
      "caught lookalike cursor failure",
      { failLookalikeCursor: true },
      "lookalike-monitoring",
      "unavailable",
    ],
    ["a rejected reference candidate", {}, "sending-platform-spf", "unavailable"],
  ] as const)("does not complete after %s", async (_label, overrides, job, reason) => {
    const { run, events, lines } = fixture(overrides);
    if (job === "sending-platform-spf") {
      refreshSpf.mockResolvedValueOnce({
        status: "retained",
        candidateRejected: true,
        platformCount: 0,
      });
    }
    await run(DAILY);
    expect(events("processor-daily-failed")).toEqual([
      expect.objectContaining({
        cron: DAILY,
        scheduledTime: SCHEDULED_AT,
        failures: [{ job, reason }],
      }),
    ]);
    expect(events("processor-daily-completed")).toEqual([]);
    expect(events("receipt-event-retention-completed")).toHaveLength(1);
    expect(events("reference-data-refreshed")).toContainEqual(
      expect.objectContaining({ dataset: "sending-platform-spf" }),
    );
    expect(JSON.stringify(lines)).not.toContain(FIXTURE_DETAIL);
  });

  it("completes the daily cycle as degraded when only the lookalike supplement is unavailable", async () => {
    const { run, events, lines } = fixtureWithSupplementOutage(200);
    await run(DAILY);
    expect(events("lookalike-monitoring-complete")).toEqual([
      expect.objectContaining({ unavailableQueries: 0, communityStatus: "unavailable" }),
    ]);
    expect(events("processor-daily-completed")).toEqual([
      expect.objectContaining({
        cron: DAILY,
        scheduledTime: SCHEDULED_AT,
        degradedJobs: [{ job: "lookalike-monitoring", reason: "supplement-unavailable" }],
      }),
    ]);
    expect(events("processor-daily-failed")).toEqual([]);
    expect(events("lookalike-monitoring-failed")).toEqual([]);
    expect(events("lookalike-monitoring-degraded")).toEqual([
      expect.objectContaining({ reason: "supplement-unavailable", unavailableSupplements: 1 }),
    ]);
    expect(events("lookalike-monitoring-complete")).toEqual([
      expect.objectContaining({ communityReason: "provider-error" }),
    ]);
    expect(JSON.stringify(lines)).not.toContain(FIXTURE_DETAIL);
  });

  it("fails the daily cycle when a primary lookalike domain query is unavailable", async () => {
    const { run, events } = fixtureWithSupplementOutage(400);
    await run(DAILY);
    expect(events("lookalike-monitoring-failed")).toEqual([
      expect.objectContaining({
        reason: "unavailable",
        failedDomains: 0,
        unavailableQueries: 1,
        unavailableSupplements: 1,
      }),
    ]);
    expect(events("processor-daily-failed")).toEqual([
      expect.objectContaining({
        cron: DAILY,
        scheduledTime: SCHEDULED_AT,
        failures: [{ job: "lookalike-monitoring", reason: "unavailable" }],
      }),
    ]);
    expect(events("processor-daily-completed")).toEqual([]);
  });

  it("completes the daily cycle as degraded when only a subset of portfolio registrations hit RDAP 429", async () => {
    vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0]) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://data.iana.org/rdap/dns.json") {
        return new Response(
          JSON.stringify({
            services: [[["invalid"], ["https://rdap.example.invalid/"]]],
          }),
          { status: 200, headers: { "content-type": "application/rdap+json" } },
        );
      }
      if (url.endsWith("/domain/limited.invalid")) {
        return new Response("rate limited", { status: 429, headers: { "retry-after": "0" } });
      }
      if (url.endsWith("/domain/healthy.invalid")) {
        return new Response(JSON.stringify({ objectClassName: "domain" }), {
          status: 200,
          headers: { "content-type": "application/rdap+json" },
        });
      }
      if (url.startsWith("https://resolver.example.invalid/")) {
        return new Response(JSON.stringify({ Status: 0, Answer: [] }), {
          status: 200,
          headers: { "content-type": "application/dns-json" },
        });
      }
      throw new Error(`Unexpected fetch in portfolio fixture: ${url}`);
    });
    const { run, events } = fixture({
      portfolioDomains: ["healthy.invalid", "limited.invalid"],
    });
    await run(DAILY);

    expect(events("portfolio-monitoring-degraded")).toEqual([
      expect.objectContaining({
        reason: "registration-unavailable",
        domains: 2,
        registrationUnavailable: 1,
      }),
    ]);
    expect(events("processor-daily-completed")).toEqual([
      expect.objectContaining({
        cron: DAILY,
        scheduledTime: SCHEDULED_AT,
        degradedJobs: [{ job: "portfolio-monitoring", reason: "registration-unavailable" }],
      }),
    ]);
    expect(events("processor-daily-failed")).toEqual([]);
  });

  it("still fails the daily cycle when every portfolio registration lookup is unavailable", async () => {
    vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0]) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://data.iana.org/rdap/dns.json") {
        return new Response(
          JSON.stringify({
            services: [[["invalid"], ["https://rdap.example.invalid/"]]],
          }),
          { status: 200, headers: { "content-type": "application/rdap+json" } },
        );
      }
      if (url.includes("/domain/")) {
        return new Response("rate limited", { status: 429, headers: { "retry-after": "0" } });
      }
      if (url.startsWith("https://resolver.example.invalid/")) {
        return new Response(JSON.stringify({ Status: 0, Answer: [] }), {
          status: 200,
          headers: { "content-type": "application/dns-json" },
        });
      }
      throw new Error(`Unexpected fetch in portfolio fixture: ${url}`);
    });
    const { run, events } = fixture({
      portfolioDomains: ["limited-a.invalid", "limited-b.invalid"],
    });
    await run(DAILY);

    expect(events("processor-daily-failed")).toEqual([
      expect.objectContaining({
        cron: DAILY,
        scheduledTime: SCHEDULED_AT,
        failures: [{ job: "portfolio-monitoring", reason: "unavailable" }],
      }),
    ]);
    expect(events("processor-daily-completed")).toEqual([]);
  });

  it("reports an assessment prerequisite failure, still runs later jobs and rejects safely", async () => {
    const { run, events, lines } = fixture({ failAlertSchedule: true });
    await expect(run(DAILY)).rejects.toThrow(/^Scheduled processor work failed\.$/u);
    expect(events("processor-daily-failed")).toEqual([
      expect.objectContaining({ failures: [{ job: "assessment-scheduling", reason: "failed" }] }),
    ]);
    expect(events("assessment-scheduling-failed")).toContainEqual(
      expect.objectContaining({ errorCode: "overloaded" }),
    );
    expect(events("assessment-scheduling-completed")).toEqual([]);
    expect(events("processor-daily-completed")).toEqual([]);
    expect(events("receipt-event-retention-completed")).toHaveLength(1);
    expect(JSON.stringify(lines)).not.toContain(FIXTURE_DETAIL);
  });

  it("does not report a different cron as the daily cycle", async () => {
    const { run, events } = fixture();
    await run("0 0 * * *");
    expect(events("processor-daily-completed")).toEqual([]);
    expect(events("processor-daily-failed")).toEqual([]);
  });

  it("enqueues scheduled assessments for every active tenant rather than only DEFAULT_TENANT_ID", async () => {
    const { run, events, coordinatorsByTenant } = fixture({
      tenantIds: ["tenant-alpha", "tenant-beta"],
      activeDomainsByTenant: {
        "tenant-alpha": ["alpha.example.invalid"],
        "tenant-beta": ["beta-one.example.invalid", "beta-two.example.invalid"],
      },
    });
    await run(DAILY);
    expect(events("processor-daily-completed")).toHaveLength(1);
    expect(events("assessment-scheduling-completed")).toEqual([
      expect.objectContaining({ subjects: 3 }),
    ]);
    expect(coordinatorsByTenant.get("tenant-alpha")?.enqueueSubject).toHaveBeenCalledWith(
      "assessment",
      "alpha.example.invalid",
      "scheduled",
    );
    expect(coordinatorsByTenant.get("tenant-beta")?.enqueueSubject).toHaveBeenCalledWith(
      "assessment",
      "beta-one.example.invalid",
      "scheduled",
    );
    expect(coordinatorsByTenant.get("tenant-beta")?.enqueueSubject).toHaveBeenCalledWith(
      "assessment",
      "beta-two.example.invalid",
      "scheduled",
    );
    expect(coordinatorsByTenant.get("tenant-alpha")?.scheduleNextRun).toHaveBeenCalledWith(
      "alert-evaluation",
      expect.any(Number),
      "assessment",
    );
    expect(coordinatorsByTenant.get("tenant-beta")?.scheduleNextRun).toHaveBeenCalledWith(
      "alert-evaluation",
      expect.any(Number),
      "assessment",
    );
  });

  it("completes the daily cycle as degraded when optional reference-data feeds retain a prior good version", async () => {
    const { run, events } = fixture({
      referenceDataCurrentKeys: ["iptoasn/current.v1.bin"],
    });
    refreshAsn.mockRejectedValueOnce(new Error("upstream 503"));
    refreshSpf.mockResolvedValueOnce({
      status: "retained",
      candidateRejected: true,
      platformCount: 12,
    });
    await run(DAILY);
    expect(events("processor-daily-failed")).toEqual([]);
    expect(events("processor-daily-completed")).toEqual([
      expect.objectContaining({
        cron: DAILY,
        scheduledTime: SCHEDULED_AT,
        degradedJobs: expect.arrayContaining([
          { job: "iptoasn", reason: "reference-data-retained" },
          { job: "sending-platform-spf", reason: "reference-data-retained" },
        ]),
      }),
    ]);
  });

  it("suppresses unhandled late rejections when a daily job times out", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(SCHEDULED_AT);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    const lateReject = Promise.withResolvers<never>();
    const { run, events } = fixture();
    refreshSpf.mockImplementationOnce(() => lateReject.promise);
    try {
      const pending = run(DAILY);
      const settled = pending.catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(120_000);
      const outcome = await settled;
      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as Error).message).toBe("Scheduled processor work failed.");
      lateReject.reject(new Error("late failure after timeout"));
      await Promise.resolve();
      await Promise.resolve();
      expect(events("processor-daily-failed")).toHaveLength(1);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("drains more than 500 expired receipt events across bounded batches within the daily cycle", async () => {
    const { db, sqlite } = createAppliedSqliteD1();
    try {
      sqlite
        .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
        .run("tenant-receipt-drain", "Receipt Drain Tenant", "2024-01-01T00:00:00.000Z");
      const insert = sqlite.prepare(
        `INSERT INTO ingest_receipt_event (
           tenant_id, r2_key, reporter_domain, received_at, ingest_origin
         ) VALUES (?, ?, ?, ?, 'smtp')`,
      );
      sqlite.exec("BEGIN");
      for (let index = 0; index < 1200; index += 1) {
        insert.run(
          "tenant-receipt-drain",
          `raw/dmarc-aggregate/2024-01-01/expired-${String(index).padStart(4, "0")}.eml`,
          "reporter.example.invalid",
          "2024-01-01T00:00:00.000Z",
        );
      }
      insert.run(
        "tenant-receipt-drain",
        "raw/dmarc-aggregate/2026-12-27/recent.eml",
        "reporter.example.invalid",
        new Date().toISOString(),
      );
      sqlite.exec("COMMIT");

      const { run, events } = fixture({ db });
      await run(DAILY);

      expect(events("receipt-event-retention-completed")).toEqual([
        expect.objectContaining({
          deleted: 1200,
          purged: 1200,
          batches: 3,
          hasMore: false,
        }),
      ]);
      expect(events("processor-daily-completed")).toHaveLength(1);
      expect(events("processor-daily-failed")).toEqual([]);
      const remaining = sqlite
        .prepare("SELECT COUNT(*) AS count FROM ingest_receipt_event WHERE tenant_id = ?")
        .get("tenant-receipt-drain") as { count: number };
      expect(remaining.count).toBe(1);
    } finally {
      sqlite.close();
    }
  });

  it("reports hasMore and marks the daily cycle incomplete when receipt-event retention exhausts its batch budget", async () => {
    const { RECEIPT_EVENT_RETENTION_BATCHES_PER_DAILY_RUN } = await import(
      "../../src/workers/processor"
    );
    const { MAX_RECEIPT_EVENT_RETENTION_DELETES_PER_RUN } = await import(
      "../../src/storage/receipt-events"
    );
    const perRunLimit =
      RECEIPT_EVENT_RETENTION_BATCHES_PER_DAILY_RUN * MAX_RECEIPT_EVENT_RETENTION_DELETES_PER_RUN;
    const { db, sqlite } = createAppliedSqliteD1();
    try {
      sqlite
        .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
        .run("tenant-receipt-budget", "Receipt Budget Tenant", "2024-01-01T00:00:00.000Z");
      const insert = sqlite.prepare(
        `INSERT INTO ingest_receipt_event (
           tenant_id, r2_key, reporter_domain, received_at, ingest_origin
         ) VALUES (?, ?, ?, ?, 'smtp')`,
      );
      sqlite.exec("BEGIN");
      for (let index = 0; index < perRunLimit + 1; index += 1) {
        insert.run(
          "tenant-receipt-budget",
          `raw/dmarc-aggregate/2024-01-01/expired-${String(index).padStart(5, "0")}.eml`,
          "reporter.example.invalid",
          "2024-01-01T00:00:00.000Z",
        );
      }
      sqlite.exec("COMMIT");

      const { run, events } = fixture({ db });
      await run(DAILY);

      expect(events("receipt-event-retention-completed")).toEqual([
        expect.objectContaining({
          deleted: perRunLimit,
          purged: perRunLimit,
          batches: RECEIPT_EVENT_RETENTION_BATCHES_PER_DAILY_RUN,
          hasMore: true,
        }),
      ]);
      expect(events("processor-daily-completed")).toEqual([]);
      expect(events("processor-daily-failed")).toEqual([
        expect.objectContaining({
          failures: [{ job: "receipt-event-retention", reason: "incomplete" }],
        }),
      ]);
      const remaining = sqlite
        .prepare("SELECT COUNT(*) AS count FROM ingest_receipt_event WHERE tenant_id = ?")
        .get("tenant-receipt-budget") as { count: number };
      expect(remaining.count).toBe(1);
    } finally {
      sqlite.close();
    }
  });
});

function createAppliedSqliteD1(): { readonly db: D1Database; readonly sqlite: DatabaseSync } {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON;");
  loadMigrations(sqlite);
  const prepare = (sql: string) => {
    const createBound = (params: readonly SQLInputValue[]) => ({
      async all() {
        const statement = sqlite.prepare(sql);
        return { results: statement.all(...params) };
      },
      async first() {
        const statement = sqlite.prepare(sql);
        return statement.get(...params) ?? null;
      },
      async run() {
        const statement = sqlite.prepare(sql);
        const info = statement.run(...params);
        return { meta: { changes: Number(info.changes) }, results: [] };
      },
      execSync() {
        const statement = sqlite.prepare(sql);
        if (sql.trimStart().toUpperCase().startsWith("SELECT") || sql.includes("RETURNING")) {
          return { results: statement.all(...params), meta: { changes: 0 } };
        }
        const info = statement.run(...params);
        return { results: [], meta: { changes: Number(info.changes) } };
      },
    });
    return {
      bind: (...params: SQLInputValue[]) => createBound(params),
      ...createBound([]),
    };
  };
  const db = {
    prepare,
    async batch(
      statements: readonly { execSync(): { results: unknown[]; meta: { changes: number } } }[],
    ) {
      sqlite.exec("BEGIN");
      try {
        const out = statements.map((statement) => statement.execSync());
        sqlite.exec("COMMIT");
        return out;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  } as unknown as D1Database;
  return { db, sqlite };
}

describe("scheduled export wiring", () => {
  it("rejects blank WEBHOOK_SIGNING_SECRET_STORE values with nonBlankStoreValue validation", async () => {
    const { runScheduledExportWork } = await import("../../src/workers/processor");
    const env = {
      DB: { prepare: vi.fn(), batch: vi.fn() },
      ARCHIVE: {},
      EMAIL: { send: vi.fn() },
      WEBHOOK_SIGNING_SECRET_STORE: { get: async () => "   " },
      REPORTING_DOMAIN: "example.invalid",
      NOTIFICATION_FROM_ADDRESS: "notify@example.invalid",
      APPLICATION_BASE_URL: "https://app.example.invalid",
      ALERT_CHANNEL_APPROVED_HOSTS: "[]",
    } as unknown as Cloudflare.ProcessorEnv;
    await expect(runScheduledExportWork(env)).rejects.toMatchObject({
      name: "AccessConfigurationError",
      secretName: "WEBHOOK_SIGNING_SECRET",
    });
  });

  it("passes durable chatCeiling to createAlertChannelDelivery during scheduled export delivery", async () => {
    const { runScheduledExportWork } = await import("../../src/workers/processor");
    const { db, sqlite } = createAppliedSqliteD1();
    try {
      sqlite
        .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
        .run("tenant-export", "Tenant Export", "2025-12-01T00:00:00.000Z");
      sqlite
        .prepare(
          `INSERT INTO alert_channel (tenant_id, channel_id, kind, enabled, target, created_at)
           VALUES (?, ?, 'slack', 1, ?, ?)`,
        )
        .run(
          "tenant-export",
          "chan-slack",
          "https://hooks.example.com/services/T00000000/B00000000/synthetic",
          "2025-12-01T00:00:00.000Z",
        );
      sqlite
        .prepare(
          `INSERT INTO export_schedule (
            tenant_id, schedule_id, scope_kind, policy_domain,
            cadence_unit, cadence_interval, at_utc, weekday, day_of_month,
            anchor_at, enabled, last_completed_period_end, email_channel_id,
            output_format, created_at, updated_at
          ) VALUES (?, ?, 'all-domains', NULL, 'day', 1, '00:00', NULL, NULL, ?, 1, NULL, ?, 'json', ?, ?)`,
        )
        .run(
          "tenant-export",
          "sched-1",
          "2026-01-01T00:00:00.000Z",
          "chan-slack",
          "2026-01-01T00:00:00.000Z",
          "2026-01-01T00:00:00.000Z",
        );

      const claimEvent = vi.fn(async () => ({ claimed: true, claimToken: "tok-1" }));
      const confirmEvent = vi.fn(async () => true);
      const releaseClaim = vi.fn(async () => true);
      const getByName = vi.fn(() => ({ claimEvent, confirmEvent, releaseClaim }));
      const fetchSpy = vi.fn(async () => new Response("ok", { status: 200 }));
      vi.stubGlobal("fetch", fetchSpy);
      const archiveObjects = new Map<string, Uint8Array>();
      const env = {
        DB: db,
        ARCHIVE: {
          put: vi.fn(async (key: string, body: ArrayBuffer | Uint8Array | string) => {
            const encoded =
              typeof body === "string"
                ? new TextEncoder().encode(body)
                : body instanceof Uint8Array
                  ? body.slice()
                  : new Uint8Array(body);
            archiveObjects.set(key, encoded);
            return { key, etag: "etag-1", size: encoded.byteLength };
          }),
          get: vi.fn(async (key: string) => {
            const bytes = archiveObjects.get(key);
            return bytes === undefined
              ? null
              : {
                  body: new ReadableStream({
                    start(controller) {
                      controller.enqueue(bytes);
                      controller.close();
                    },
                  }),
                  arrayBuffer: async () => bytes.slice().buffer,
                };
          }),
        },
        EMAIL: { send: vi.fn() },
        TENANT_COORDINATOR: { getByName },
        REPORTING_DOMAIN: "example.invalid",
        NOTIFICATION_FROM_ADDRESS: "notify@example.invalid",
        APPLICATION_BASE_URL: "https://app.example.invalid",
        ALERT_CHANNEL_APPROVED_HOSTS: JSON.stringify(["hooks.example.com"]),
      } as unknown as Cloudflare.ProcessorEnv;

      const result = await runScheduledExportWork(env);
      expect(result.tenants).toBe(1);
      expect(result.failures).toEqual([]);
      expect(result.results["tenant-export"]?.failures).toEqual([]);
      expect(getByName).toHaveBeenCalledWith("tenant-export");
      expect(claimEvent).toHaveBeenCalled();
    } finally {
      sqlite.close();
    }
  });
});

describe("native ingest backlog observations", () => {
  it.each([
    [{ backlogCount: 0, backlogBytes: 0 }, 0],
    [
      {
        backlogCount: 3,
        backlogBytes: 91,
        oldestMessageTimestamp: new Date(SCHEDULED_AT - 301_999),
      },
      301,
    ],
    [
      {
        backlogCount: 1,
        backlogBytes: 12,
        oldestMessageTimestamp: new Date(SCHEDULED_AT + 1),
      },
      0,
    ],
    [
      {
        backlogCount: 2,
        backlogBytes: 24,
        oldestMessageTimestamp: new Date(SCHEDULED_AT + 60_000),
      },
      0,
    ],
  ] as const)("emits the current queue age for %j", async (sample, age) => {
    vi.useFakeTimers();
    vi.setSystemTime(SCHEDULED_AT);
    const { run, events, metrics } = fixture({ metrics: async () => sample });
    await run(FIVE_MINUTES);
    expect(events("ingest-queue-backlog-observed")).toEqual([
      {
        event: "ingest-queue-backlog-observed",
        worker: "processor",
        level: "info",
        cron: FIVE_MINUTES,
        timestamp: "2026-01-01T12:00:00.000Z",
        backlogCount: sample.backlogCount,
        oldestAgeSeconds: age,
      },
    ]);
    expect(events("ingest-queue-backlog-failed")).toEqual([]);
    expect(events("inbound-capture-expiry-completed")).toEqual([
      expect.objectContaining({ deleted: 0 }),
    ]);
    expect(events("processor-daily-completed")).toEqual([]);
    expect(metrics).toHaveBeenCalledOnce();
  });

  it.each([
    ["missing oldest", { backlogCount: 1, backlogBytes: 0 }, "invalid-oldest-timestamp"],
    [
      "invalid oldest",
      { backlogCount: 1, backlogBytes: 0, oldestMessageTimestamp: new Date(NaN) },
      "invalid-oldest-timestamp",
    ],
    [
      "far-future oldest",
      { backlogCount: 1, backlogBytes: 0, oldestMessageTimestamp: new Date(SCHEDULED_AT + 60_001) },
      "invalid-oldest-timestamp",
    ],
    [
      "unsafe count",
      { backlogCount: Number.MAX_SAFE_INTEGER + 1, backlogBytes: 0 },
      "invalid-count",
    ],
    ["read failure", null, "metrics-unavailable"],
  ] as const)("does not report a healthy sample on %s", async (_label, sample, reason) => {
    vi.useFakeTimers();
    vi.setSystemTime(SCHEDULED_AT);
    const { run, events, lines } = fixture({
      metrics: async () => {
        if (sample === null) throw new Error(FIXTURE_DETAIL);
        return sample;
      },
    });
    await run(FIVE_MINUTES);
    expect(events("ingest-queue-backlog-failed")).toEqual([
      expect.objectContaining({ reason, cron: FIVE_MINUTES, worker: "processor" }),
    ]);
    expect(events("ingest-queue-backlog-observed")).toEqual([]);
    expect(events("inbound-evidence-retention-completed")).toEqual([
      expect.objectContaining({ deleted: 0 }),
    ]);
    expect(JSON.stringify(lines)).not.toContain(FIXTURE_DETAIL);
  });

  it("observes the queue even when maintenance fails", async () => {
    const { run, events, lines } = fixture({ captureExpiryUnavailable: true });
    await expect(run(FIVE_MINUTES)).rejects.toThrow(/^Scheduled processor work failed\.$/u);
    expect(events("inbound-capture-expiry-failed")).toHaveLength(1);
    expect(events("ingest-queue-backlog-observed")).toEqual([
      expect.objectContaining({ backlogCount: 0, oldestAgeSeconds: 0 }),
    ]);
    expect(JSON.stringify(lines)).not.toContain(FIXTURE_DETAIL);
  });

  it("runs maintenance while a queue metrics read is pending and ignores its late result", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(SCHEDULED_AT);
    const read = Promise.withResolvers<QueueMetrics>();
    const { run, events } = fixture({ metrics: () => read.promise });
    const settled = run(FIVE_MINUTES);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(events("inbound-evidence-retention-completed")).toHaveLength(1);
      expect(events("ingest-queue-backlog-observed")).toEqual([]);
      await vi.runAllTimersAsync();
      expect(events("ingest-queue-backlog-failed")).toEqual([
        expect.objectContaining({ reason: "metrics-unavailable" }),
      ]);
    } finally {
      read.resolve({ backlogCount: 0, backlogBytes: 0 });
      await settled;
    }
    expect(events("ingest-queue-backlog-observed")).toEqual([]);
  });
});

describe("shipped assessment schedule", () => {
  it.each([
    ["daily", 1],
    ["twice-daily", 2],
  ])("ASSESSMENT_SCHEDULE=%s queues each domain %i time(s) a day", async (schedule, runs) => {
    const { run, events, coordinatorsByTenant } = fixture({
      assessmentSchedule: schedule,
      activeDomainsByTenant: { "tenant-synthetic": ["one.example.invalid"] },
    });
    for (const cron of SHIPPED_CRONS) await run(cron);
    expect(events("assessment-scheduling-completed")).toHaveLength(runs);
    expect(coordinatorsByTenant.get("tenant-synthetic")?.enqueueSubject).toHaveBeenCalledTimes(
      runs,
    );
  });

  it.each([
    ["daily", "assessment-scheduling-skipped"],
    ["twice-daily", "assessment-scheduling-completed"],
  ])(
    "does nothing but assessment scheduling on the second trigger (%s)",
    async (schedule, event) => {
      const { run, lines } = fixture({ assessmentSchedule: schedule });
      await run(TWICE_DAILY_ASSESSMENT_CRON);
      expect(lines.map((line) => (JSON.parse(String(line)) as { event: string }).event)).toEqual([
        event,
      ]);
    },
  );

  it("fails the second run when assessments cannot be queued", async () => {
    const { run, events } = fixture({ assessmentSchedule: "twice-daily", failAlertSchedule: true });
    await expect(run(TWICE_DAILY_ASSESSMENT_CRON)).rejects.toThrow(
      "Scheduled processor work failed.",
    );
    expect(events("assessment-scheduling-failed")).toHaveLength(1);
  });
});
