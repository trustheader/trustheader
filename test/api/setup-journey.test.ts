import type { DatabaseSync } from "node:sqlite";

import { describe, expect, it, vi } from "vitest";

import { handle } from "../../src/api/modules/setup-journey";
import { createApiReportRepository, createD1TenantReportStore } from "../../src/api/repository";
import type { MonitoredDomainStore } from "../../src/data/domains";
import type { TenantDatabase } from "../../src/data/tenant";
import type { DomainDnsSnapshot } from "../../src/domains/snapshot";
import type { RolloutAssessment } from "../../src/features/rollout/types";
import type { SourceDatabase } from "../../src/features/sources/repository";
import type { MonitoredDomainRow } from "../../src/shared/types";
import type { ApiHandlerDependencies } from "../../src/api/contract";
import { migratedDatabase } from "../support/migrated-database";

const REPORTING_DOMAIN = "reports.example.invalid";
const REPORT_TOKEN = "b".repeat(48);
const accessEnvironment = {
  ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
  ACCESS_POLICY_AUD: "a".repeat(32),
};

interface SetupJourneyResponseBody {
  readonly status: "ok";
  readonly data: {
    readonly policyDomain: string;
    readonly ingestMode: "central" | "per-zone";
    readonly mtaStsApplicability: "applicable" | "no-mx" | "null-mx" | "unavailable";
    readonly observedMessageCount: number | null;
    readonly steps: readonly {
      readonly id: string;
      readonly state: string;
      readonly detail: string;
      readonly action: { readonly label: string; readonly href: string } | null;
    }[];
  };
}

function monitoredDomain(overrides: Partial<MonitoredDomainRow> = {}): MonitoredDomainRow {
  return {
    tenant_id: "tenant-a",
    domain: "mail.example.invalid",
    added_at: "2026-07-01T00:00:00.000Z",
    report_expectation_started_at: "2026-07-01T00:00:00.000Z",
    ingest_mode: "central",
    report_token: REPORT_TOKEN,
    is_active: 1,
    intentionally_non_sending: 0,
    ...overrides,
  };
}

function domainStore(row: MonitoredDomainRow | null, calls: string[]): MonitoredDomainStore {
  return {
    list: vi.fn(() => Promise.resolve(row === null ? [] : [row])),
    find: vi.fn((tenantId, domain) => {
      calls.push("domain");
      return Promise.resolve(
        row !== null && row.tenant_id === tenantId && row.domain === domain ? row : null,
      );
    }),
    insert: vi.fn(() => Promise.resolve()),
    update: vi.fn(() => Promise.resolve(true)),
    remove: vi.fn(() => Promise.resolve(true)),
    retainedCounts: vi.fn(() => Promise.resolve({ reports: 0, assessmentRuns: 0 })),
  };
}

function verifiedSnapshot(mode: "central" | "per-zone"): DomainDnsSnapshot {
  const address =
    mode === "central" ? `${REPORT_TOKEN}@${REPORTING_DOMAIN}` : "dmarc@mail.example.invalid";
  return {
    id: `snapshot-${mode}`,
    tenantId: "tenant-a",
    domain: "mail.example.invalid",
    observedAt: "2026-08-24T18:00:00.000Z",
    trigger: "scheduled",
    records: [
      {
        recordKind: "dmarc",
        lookupName: "_dmarc.mail.example.invalid",
        recordType: "TXT",
        selectorKey: "",
        answerIndex: 0,
        state: "present",
        value: `v=DMARC1; p=none; rua=mailto:${address}`,
        preference: null,
        errorCode: null,
      },
      ...(mode === "central"
        ? [
            {
              recordKind: "external-authorization" as const,
              lookupName: `mail.example.invalid._report._dmarc.${REPORTING_DOMAIN}`,
              recordType: "TXT" as const,
              selectorKey: "",
              answerIndex: 0,
              state: "present" as const,
              value: "v=DMARC1;",
              preference: null,
              errorCode: null,
            },
          ]
        : []),
    ],
  };
}

function rolloutAssessment(
  suitableForEnforcement: boolean,
  blockerCount = suitableForEnforcement ? 0 : 2,
): RolloutAssessment {
  const blockers = Array.from({ length: blockerCount }, (_, index) => ({
    id: `blocker-${String(index + 1)}`,
    kind: "inventory-incomplete" as const,
    severity: "critical" as const,
    sourceIp: null,
    sender: null,
    messageCount: null,
    detail: "Stored source inventory is incomplete.",
    remediation: "Classify every observed source.",
  }));
  return {
    policyDomain: "mail.example.invalid",
    observationWindow: {
      evidenceAvailability: "available",
      observedSince: "2026-07-01T00:00:00.000Z",
      observedUntil: "2026-08-24T00:00:00.000Z",
      observedDays: 54,
      minimumDays: 30,
      adequate: true,
      detail: "Stored report evidence covers the minimum window.",
    },
    currentStage: {
      kind: suitableForEnforcement ? "reject" : "monitoring",
      label: suitableForEnforcement ? "Reject" : "Monitoring",
      policy: suitableForEnforcement ? "reject" : "none",
      effectivePolicy: suitableForEnforcement ? "reject" : "none",
      mechanism: "none",
      pct: null,
      testing: "n",
      observedAt: "2026-08-24T00:00:00.000Z",
      enteredAt: "2026-07-01T00:00:00.000Z",
      daysInStage: 54,
      isStalled: false,
    },
    nextStep: null,
    nextAction: null,
    recommendation: suitableForEnforcement ? "complete" : "hold",
    recommendationDetail: suitableForEnforcement
      ? "The domain is enforcing."
      : "Stored blockers prevent enforcement.",
    readiness: {
      suitableForEnforcement,
      conservative: true,
      hasObservedSources: true,
      basis: "Stored source and report evidence.",
      blockers,
    },
    blockers,
    senderRemediations: [],
    impacts: [],
    warnings: [],
  };
}

function dependencies(
  options: {
    row?: MonitoredDomainRow | null;
    snapshot?: DomainDnsSnapshot | null;
    reports?: readonly {
      id: number;
      reportType: "dmarc-aggregate";
      policyDomain: string;
      periodStart: number;
      periodEnd: number;
      receivedAt: string;
      recordCount: number;
    }[];
    sourceStats?: {
      observed_source_count: number;
      mapped_source_count: number;
      entity_count: number;
      classified_entity_count: number;
    };
    rollout?: readonly RolloutAssessment[];
    calls?: string[];
  } = {},
): ApiHandlerDependencies {
  const calls = options.calls ?? [];
  const row = options.row === undefined ? monitoredDomain() : options.row;
  const snapshot = options.snapshot === undefined ? verifiedSnapshot("central") : options.snapshot;
  const reports = options.reports ?? [
    {
      id: 7,
      reportType: "dmarc-aggregate" as const,
      policyDomain: "mail.example.invalid",
      periodStart: 1_776_902_400,
      periodEnd: 1_776_988_800,
      receivedAt: "2026-08-24T12:00:00.000Z",
      recordCount: 3,
    },
  ];
  const sourceStats = options.sourceStats ?? {
    observed_source_count: 2,
    mapped_source_count: 2,
    entity_count: 1,
    classified_entity_count: 1,
  };
  const sourceSurfaces: SourceDatabase = {
    async first<T>() {
      calls.push("sources");
      return sourceStats as T;
    },
    all: vi.fn(() => Promise.resolve([])),
    run: vi.fn(() => Promise.resolve()),
  };
  return {
    accessEnvironment,
    accessVerification: { verifyToken: vi.fn(() => Promise.resolve({ sub: "operator" })) },
    tenantId: "tenant-a",
    reportingDomain: REPORTING_DOMAIN,
    domains: domainStore(row, calls),
    snapshots: {
      persist: vi.fn(() => Promise.resolve()),
      latest: vi.fn(() => {
        calls.push("snapshot");
        return Promise.resolve(snapshot);
      }),
    },
    reports: {
      listReports: vi.fn(() => {
        calls.push("reports");
        return Promise.resolve(reports);
      }),
      findReport: vi.fn(() => Promise.resolve(null)),
    },
    sourceSurfaces,
    rollout: {
      load: vi.fn(() => {
        calls.push("rollout");
        return Promise.resolve(options.rollout ?? [rolloutAssessment(true)]);
      }),
    },
  };
}

function request(path: string, method = "GET"): Request {
  return new Request(`https://dashboard.example.invalid${path}`, {
    method,
    headers: { "cf-access-jwt-assertion": "synthetic-access-token" },
  });
}

describe("setup journey API module", () => {
  it("derives the ordered central-mode journey through five sequential tenant-scoped reads", async () => {
    const calls: string[] = [];
    const context = dependencies({ calls });
    const response = await handle(
      request("/api/v1/setup-journey?policyDomain=mail.example.invalid"),
      context,
    );

    expect(response?.status).toBe(200);
    const body = (await response?.json()) as SetupJourneyResponseBody;
    expect(body).toMatchObject({
      status: "ok",
      data: {
        policyDomain: "mail.example.invalid",
        ingestMode: "central",
        steps: [
          { id: "monitoring", state: "complete", action: null },
          { id: "report-routing", state: "complete", action: null },
          { id: "first-report", state: "complete", action: null },
          { id: "source-classification", state: "complete", action: null },
          { id: "enforcement-readiness", state: "complete", action: null },
        ],
      },
    });
    expect(body.data.steps[1]?.detail).toContain("central reporting address");
    expect(calls).toEqual(["domain", "snapshot", "reports", "sources", "rollout"]);
    expect(context.domains?.find).toHaveBeenCalledWith("tenant-a", "mail.example.invalid");
    expect(context.reports.listReports).toHaveBeenCalledWith("tenant-a", {
      policyDomain: "mail.example.invalid",
      limit: 1,
      reportType: "dmarc-aggregate",
      liveInboundOnly: true,
    });
  });

  it("keeps direct inbound routing unproven until a real report arrives and links every incomplete step", async () => {
    const row = monitoredDomain({ ingest_mode: "per-zone" });
    const response = await handle(
      request("/api/v1/setup-journey?policyDomain=mail.example.invalid"),
      dependencies({
        row,
        snapshot: verifiedSnapshot("per-zone"),
        reports: [],
        sourceStats: {
          observed_source_count: 0,
          mapped_source_count: 0,
          entity_count: 0,
          classified_entity_count: 0,
        },
        rollout: [],
      }),
    );

    expect(response?.status).toBe(200);
    const body = (await response?.json()) as SetupJourneyResponseBody;
    expect(body.data.ingestMode).toBe("per-zone");
    expect(body.data.steps).toMatchObject([
      { id: "monitoring", state: "complete" },
      { id: "report-routing", state: "waiting" },
      { id: "first-report", state: "waiting" },
      { id: "source-classification", state: "waiting" },
      { id: "enforcement-readiness", state: "waiting" },
    ]);
    expect(body.data.steps[1]?.detail).toContain("direct inbound mail");
    for (const step of body.data.steps.filter(
      ({ state }: { state: string }) => state !== "complete",
    )) {
      expect(step.action).toMatchObject({ label: expect.any(String), href: expect.any(String) });
    }
  });

  it.each([
    ["absent", null, "no-mx"],
    ["present", "0 .", "null-mx"],
    ["present", "10 mx.example.invalid.", "applicable"],
    ["unresolved", null, "unavailable"],
  ] as const)(
    "reports MX applicability from conclusive scoped snapshot: %s",
    async (state, value, applicability) => {
      const snapshot = verifiedSnapshot("central");
      const response = await handle(
        request("/api/v1/setup-journey?policyDomain=mail.example.invalid"),
        dependencies({
          snapshot: {
            ...snapshot,
            records: [
              ...snapshot.records,
              {
                recordKind: "mx",
                lookupName: "mail.example.invalid",
                recordType: "MX",
                selectorKey: "",
                answerIndex: 0,
                state,
                value,
                preference: null,
                errorCode: null,
              },
            ],
          },
        }),
      );
      if (response === null) throw new Error("Expected a setup journey response");
      const body = await response.json<SetupJourneyResponseBody>();
      expect(body.data.mtaStsApplicability).toBe(applicability);
      expect(body.data.observedMessageCount).toBeNull();
    },
  );

  it.each(["absent", "null-mx"])(
    "withholds policy actions for mixed MX evidence: %s",
    async (mixed) => {
      const snapshot = verifiedSnapshot("central");
      const base = {
        recordKind: "mx" as const,
        lookupName: "mail.example.invalid",
        recordType: "MX" as const,
        selectorKey: "",
        preference: 0,
        errorCode: null,
      };
      const response = await handle(
        request("/api/v1/setup-journey?policyDomain=mail.example.invalid"),
        dependencies({
          snapshot: {
            ...snapshot,
            records: [
              { ...base, answerIndex: 0, state: "present", value: "10 mx.example.invalid." },
              {
                ...base,
                answerIndex: 1,
                state: mixed === "absent" ? "absent" : "present",
                value: mixed === "absent" ? null : "0 .",
              },
            ],
          },
        }),
      );
      if (response === null) throw new Error("Expected a setup journey response");
      expect((await response.json<SetupJourneyResponseBody>()).data.mtaStsApplicability).toBe(
        "unavailable",
      );
    },
  );

  it("does not derive MX guidance from another tenant's snapshot", async () => {
    const response = await handle(
      request("/api/v1/setup-journey?policyDomain=mail.example.invalid"),
      dependencies({ snapshot: { ...verifiedSnapshot("central"), tenantId: "tenant-b" } }),
    );
    if (response === null) throw new Error("Expected a setup journey response");
    expect((await response.json<SetupJourneyResponseBody>()).data.mtaStsApplicability).toBe(
      "unavailable",
    );
  });

  it("rejects ambiguous input before storage and returns tenant-scoped absence as not found", async () => {
    const invalidContext = dependencies();
    const invalid = await handle(
      request("/api/v1/setup-journey?policyDomain=mail.example.invalid&policyDomain=other.invalid"),
      invalidContext,
    );
    expect(invalid?.status).toBe(400);
    expect(invalidContext.domains?.find).not.toHaveBeenCalled();

    const missing = await handle(
      request("/api/v1/setup-journey?policyDomain=mail.example.invalid"),
      dependencies({ row: null }),
    );
    expect(missing?.status).toBe(404);
  });

  it("does not complete per-zone routing or first-report from TLS-RPT, failure, operator-upload, or excluded reports", async () => {
    const sqlite = migratedDatabase();
    try {
      seedReportContext(sqlite, "per-zone");
      insertReportRow(sqlite, {
        id: 101,
        reportType: "tlsrpt",
        receivedAt: "2026-08-24T15:00:00.000Z",
        authenticity: null,
      });
      insertReportRow(sqlite, {
        id: 102,
        reportType: "dmarc-failure",
        receivedAt: "2026-08-24T14:00:00.000Z",
        authenticity: null,
      });
      insertReportRow(sqlite, {
        id: 103,
        reportType: "dmarc-aggregate",
        receivedAt: "2026-08-24T13:00:00.000Z",
        authenticity: {
          provenanceSource: "operator-upload",
          observedAt: "2026-08-24T13:00:00.000Z",
          sourceEventId: null,
          effectiveDisposition: "include",
        },
      });
      insertReportRow(sqlite, {
        id: 104,
        reportType: "dmarc-aggregate",
        receivedAt: "2026-08-24T12:00:00.000Z",
        authenticity: {
          provenanceSource: null,
          observedAt: null,
          sourceEventId: null,
          effectiveDisposition: "exclude",
        },
      });

      const response = await handle(
        request("/api/v1/setup-journey?policyDomain=mail.example.invalid"),
        sqliteBackedDependencies(sqlite, "per-zone"),
      );

      expect(response?.status).toBe(200);
      const body = (await response?.json()) as SetupJourneyResponseBody;
      const routing = body.data.steps.find((step) => step.id === "report-routing");
      const firstReport = body.data.steps.find((step) => step.id === "first-report");
      expect(routing?.state).toBe("waiting");
      expect(firstReport?.state).toBe("waiting");
      expect(firstReport?.action).toEqual({
        label: "Review direct inbound routing",
        href: "/domains/mail.example.invalid",
      });
      expect(firstReport?.detail).not.toMatch(/tlsrpt|dmarc-aggregate|dmarc-failure/u);
    } finally {
      sqlite.close();
    }
  });

  it("ignores operator uploads in central mode and completes with plain words once a live DMARC aggregate report arrives", async () => {
    const sqlite = migratedDatabase();
    try {
      seedReportContext(sqlite, "central");
      insertReportRow(sqlite, {
        id: 201,
        reportType: "dmarc-aggregate",
        receivedAt: "2026-08-24T10:00:00.000Z",
        authenticity: {
          provenanceSource: "operator-upload",
          observedAt: "2026-08-24T10:00:00.000Z",
          sourceEventId: null,
          effectiveDisposition: "include",
        },
      });

      const beforeLive = await handle(
        request("/api/v1/setup-journey?policyDomain=mail.example.invalid"),
        sqliteBackedDependencies(sqlite, "central"),
      );
      expect(beforeLive?.status).toBe(200);
      const beforeBody = (await beforeLive?.json()) as SetupJourneyResponseBody;
      expect(beforeBody.data.steps.find((step) => step.id === "report-routing")?.state).toBe(
        "complete",
      );
      expect(beforeBody.data.steps.find((step) => step.id === "first-report")?.state).toBe(
        "waiting",
      );

      insertReportRow(sqlite, {
        id: 202,
        reportType: "dmarc-aggregate",
        receivedAt: "2026-08-24T12:00:00.000Z",
        authenticity: {
          provenanceSource: "arc-sealed-receipt",
          observedAt: "2026-08-24T12:00:00.000Z",
          sourceEventId: "arc-sha256:synthetic-event-1",
          effectiveDisposition: "include",
        },
      });

      const afterLive = await handle(
        request("/api/v1/setup-journey?policyDomain=mail.example.invalid"),
        sqliteBackedDependencies(sqlite, "central"),
      );
      expect(afterLive?.status).toBe(200);
      const afterBody = (await afterLive?.json()) as SetupJourneyResponseBody;
      const firstReport = afterBody.data.steps.find((step) => step.id === "first-report");
      expect(firstReport).toMatchObject({
        id: "first-report",
        state: "complete",
        action: null,
      });
      expect(firstReport?.detail).toContain("DMARC aggregate report");
      expect(firstReport?.detail).toContain("2026-08-24T12:00:00.000Z");
      expect(firstReport?.detail).not.toContain("dmarc-aggregate");
    } finally {
      sqlite.close();
    }
  });

  it("surfaces DNS-blocked guidance on first-report when DNS verification is incomplete", async () => {
    const incompleteSnapshot: DomainDnsSnapshot = {
      ...verifiedSnapshot("per-zone"),
      records: [
        {
          recordKind: "dmarc",
          lookupName: "_dmarc.mail.example.invalid",
          recordType: "TXT",
          selectorKey: "",
          answerIndex: 0,
          state: "absent",
          value: null,
          preference: null,
          errorCode: null,
        },
      ],
    };

    const response = await handle(
      request("/api/v1/setup-journey?policyDomain=mail.example.invalid"),
      dependencies({
        row: monitoredDomain({ ingest_mode: "per-zone" }),
        snapshot: incompleteSnapshot,
        reports: [],
      }),
    );

    expect(response?.status).toBe(200);
    const body = (await response?.json()) as SetupJourneyResponseBody;
    const firstReport = body.data.steps.find((step) => step.id === "first-report");
    expect(firstReport?.state).toBe("action-needed");
    expect(firstReport?.detail).toContain("DNS");
    expect(firstReport?.action).toEqual({
      label: "Review and verify records",
      href: "/domains/mail.example.invalid",
    });
  });

  it("completes per-zone routing and first-report once a qualifying DMARC aggregate report arrives", async () => {
    const sqlite = migratedDatabase();
    try {
      seedReportContext(sqlite, "per-zone");
      insertReportRow(sqlite, {
        id: 301,
        reportType: "dmarc-aggregate",
        receivedAt: "2026-08-24T12:30:00.000Z",
        authenticity: {
          provenanceSource: "arc-sealed-receipt",
          observedAt: "2026-08-24T12:30:00.000Z",
          sourceEventId: "arc-sha256:synthetic-per-zone",
          effectiveDisposition: "include",
        },
      });

      const response = await handle(
        request("/api/v1/setup-journey?policyDomain=mail.example.invalid"),
        sqliteBackedDependencies(sqlite, "per-zone"),
      );

      expect(response?.status).toBe(200);
      const body = (await response?.json()) as SetupJourneyResponseBody;
      expect(body.data.steps.find((step) => step.id === "report-routing")).toMatchObject({
        id: "report-routing",
        state: "complete",
        action: null,
      });
      const firstReport = body.data.steps.find((step) => step.id === "first-report");
      expect(firstReport).toMatchObject({
        id: "first-report",
        state: "complete",
        action: null,
      });
      expect(firstReport?.detail).toContain("DMARC aggregate report");
      expect(firstReport?.detail).not.toContain("dmarc-aggregate");
    } finally {
      sqlite.close();
    }
  });
});

function tenantDatabase(sqlite: DatabaseSync): TenantDatabase {
  return {
    prepare(query: string) {
      const statement = sqlite.prepare(query);
      let bindings: unknown[] = [];
      const bound = {
        bind(...values: unknown[]) {
          bindings = values;
          return bound;
        },
        async first() {
          return statement.get(...(bindings as never[])) ?? null;
        },
        async all() {
          return { results: statement.all(...(bindings as never[])) };
        },
        async run() {
          return statement.run(...(bindings as never[]));
        },
      };
      return bound;
    },
  };
}

function sqliteBackedDependencies(
  sqlite: DatabaseSync,
  ingestMode: "central" | "per-zone",
): ApiHandlerDependencies {
  const base = dependencies({
    row: monitoredDomain({ ingest_mode: ingestMode }),
    snapshot: verifiedSnapshot(ingestMode),
  });
  return {
    ...base,
    reports: createApiReportRepository(createD1TenantReportStore(tenantDatabase(sqlite))),
  };
}

function seedReportContext(sqlite: DatabaseSync, ingestMode: "central" | "per-zone"): void {
  sqlite
    .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
    .run("tenant-a", "Tenant A", "2026-07-01T00:00:00.000Z");
  sqlite
    .prepare(
      `INSERT INTO monitored_domain (
        tenant_id, domain, added_at, ingest_mode, report_token, is_active, intentionally_non_sending
      ) VALUES (?, ?, ?, ?, ?, 1, 0)`,
    )
    .run("tenant-a", "mail.example.invalid", "2026-07-01T00:00:00.000Z", ingestMode, REPORT_TOKEN);
}

function insertReportRow(
  sqlite: DatabaseSync,
  options: {
    readonly id: number;
    readonly reportType: "dmarc-aggregate" | "dmarc-failure" | "tlsrpt";
    readonly receivedAt: string;
    readonly authenticity: {
      readonly provenanceSource: "arc-sealed-receipt" | "operator-upload" | null;
      readonly observedAt: string | null;
      readonly sourceEventId: string | null;
      readonly effectiveDisposition: "include" | "exclude";
    } | null;
  },
): void {
  const auth = options.authenticity;
  sqlite
    .prepare(
      `INSERT INTO report (
        id, tenant_id, report_type, reporter_org, reporter_email, external_report_id,
        policy_domain, period_start, period_end, r2_key, schema_generation, received_at,
        record_count, authenticity_provenance_source, authenticity_provenance_observed_at,
        authenticity_source_event_id, authenticity_confidence_score, authenticity_flagged,
        authenticity_excluded_by_default, authenticity_effective_disposition
      ) VALUES (?, 'tenant-a', ?, 'Synthetic Receiver', 'reports@receiver.example.invalid', ?,
        'mail.example.invalid', 1787529600, 1787616000, ?, 'rfc9990', ?, 1,
        ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      options.id,
      options.reportType,
      `ext-${String(options.id)}`,
      `raw/${options.reportType}/2026-08-24/${String(options.id)}.xml`,
      options.receivedAt,
      auth?.provenanceSource ?? null,
      auth?.observedAt ?? null,
      auth?.sourceEventId ?? null,
      auth === null ? null : auth.effectiveDisposition === "include" ? 90 : 10,
      auth === null ? null : auth.effectiveDisposition === "include" ? 0 : 1,
      auth === null ? null : auth.effectiveDisposition === "include" ? 0 : 1,
      auth?.effectiveDisposition ?? null,
    );
}
