import { afterEach, describe, expect, it, vi } from "vitest";
import processor from "../../src/workers/processor";

// Reference refreshes normally fetch public datasets. Keep those inputs synthetic;
// the scheduler, maintenance jobs and binding calls below are not mocked modules.
vi.mock("../../src/enrichment/asn-index", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/enrichment/asn-index")>()),
  refreshAsnIndex: async () => ({ status: "unchanged", ipv4Records: 0, ipv6Records: 0 }),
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
  } = {},
) {
  const lookalikeEnabled =
    overrides.failLookalikeCursor || overrides.communityEndpoint !== undefined;
  const prepare = vi.fn((sql: string) => {
    const statement = {
      bind: () => statement,
      async all() {
        if (sql.includes("AS eligible_count")) {
          return { results: [{ eligible_count: 0, oldest_received_at: null }] };
        }
        if (sql === "SELECT tenant_id FROM tenant ORDER BY tenant_id") {
          return { results: [{ tenant_id: "tenant-synthetic" }] };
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
  const env = {
    DB: {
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
    REFERENCE_DATA: {},
    DEFAULT_TENANT_ID: "tenant-synthetic",
    TENANT_COORDINATOR: {
      getByName: () => ({
        enqueueSubject: vi.fn(async () => undefined),
        scheduleNextRun,
      }),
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
  refreshSpf
    .mockReset()
    .mockResolvedValue({ status: "unchanged", platformCount: 0, candidateRejected: false });
  function run(cron: string) {
    return processor.scheduled({ cron, scheduledTime: SCHEDULED_AT } as ScheduledController, env, {
      waitUntil: vi.fn(),
    } as unknown as ExecutionContext);
  }
  return { run, events, lines, metrics };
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
