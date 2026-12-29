import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { createD1AlertDatabase } from "../../src/alerting/repository";
import { createAlertApiStore } from "../../src/api/alert-store";
import { handleAlertsRequest } from "../../src/api/alerts";
import { handleDiagnosticsRequest } from "../../src/api/diagnostics";
import { handleDomainsRequest } from "../../src/api/domains";
import { handle as handleHostedBimi } from "../../src/api/modules/hosted-bimi";
import { handle as handleCorrespondents } from "../../src/api/modules/inbound-correspondents";
import { handle as handleIncidents } from "../../src/api/modules/incidents";
import { createLockdownVerifier, handle as handleLockdown } from "../../src/api/modules/lockdown";
import { handle as handlePendingChanges } from "../../src/api/modules/pending-changes";
import { handle as handleProbe } from "../../src/api/modules/probe";
import { handle as handleProofDns } from "../../src/api/modules/proof-dns";
import {
  createD1RegistrationStore,
  handle as handleRegistration,
} from "../../src/api/modules/registration";
import relayWorker from "../../src/workers/relay";
import { handle as handleSourceEntities } from "../../src/api/modules/source-entities";
import { handleMtastsPreviewRequest } from "../../src/api/mtasts";
import { handleScheduledExportsRequest } from "../../src/api/scheduled-exports";
// @ts-expect-error The client component is intentionally authored as JSX.
import { IncidentsView, loadIncidents } from "../../src/client/incidents.jsx";
import type { TenantDatabase } from "../../src/data/tenant";
import type { AbuseEvidencePack, TakedownLetter } from "../../src/features/incidents";
import { createD1IncidentRepository } from "../../src/features/incidents/repository";
import { createD1ReportsFeatureRepository } from "../../src/features/reports/repository";
import { createD1SearchRepository } from "../../src/features/search/repository";
import { createD1SourceDatabase } from "../../src/features/sources/repository";
import { createUsageRepository } from "../../src/features/usage/repository";
import { createD1ChatSecurityEventStore } from "../../src/integrations/chat/security-events";
import { maintainAuditRetention } from "../../src/maintenance/audit-retention";
import {
  createD1DetailRetentionDatabase,
  expireReportDetails,
  measureReportDetailRetentionBacklog,
} from "../../src/storage/detail-retention";
import { handleAppRequest } from "../../src/workers/app";
import { loadMigrations } from "../support/migrated-database";

const issuer = "https://example-team.cloudflareaccess.com";
const ACCESS_ENV = {
  ACCESS_TEAM_DOMAIN: issuer,
  ACCESS_POLICY_AUD: "a".repeat(32),
};

function authHeaders(extra: Record<string, string> = {}): Headers {
  const headers = new Headers(extra);
  headers.set("cf-access-jwt-assertion", "synthetic-access-token");
  return headers;
}

function authVerification(
  payload: Record<string, unknown> = { email: "admin@example.invalid", sub: "admin-sub" },
) {
  return {
    verifyToken: vi.fn(() => Promise.resolve({ iss: issuer, ...payload })),
  };
}

function allowRateLimiter() {
  return {
    getByName: vi.fn(() => ({
      admit: vi.fn(() => Promise.resolve({ admitted: true, retryAfterSeconds: 0 })),
    })),
  };
}

function applyAllMigrations(sqlite: DatabaseSync): void {
  loadMigrations(sqlite);
}

function seedTenant(sqlite: DatabaseSync, tenantId: string): void {
  sqlite
    .prepare(
      `INSERT OR IGNORE INTO tenant (tenant_id, name, created_at)
       VALUES (?, ?, '2026-08-01T00:00:00.000Z')`,
    )
    .run(tenantId, tenantId);
}

function sqliteAsD1(sqlite: DatabaseSync, maxParams = 100): D1Database {
  const boundStatement = (sql: string, params: unknown[]) => {
    if (params.length > maxParams) {
      throw new Error(`D1_ERROR: too many SQL variables (${params.length} > ${maxParams})`);
    }
    return {
      first: async <T>() => {
        const row = sqlite.prepare(sql).get(...(params as never[])) as T | undefined;
        return row ?? null;
      },
      all: async <T>() => {
        const results = sqlite.prepare(sql).all(...(params as never[])) as T[];
        return { results, success: true, meta: { changes: 0, rows_read: results.length } };
      },
      run: async () => {
        const info = sqlite.prepare(sql).run(...(params as never[]));
        return { success: true, meta: { changes: Number(info.changes) } };
      },
      raw: async () => [],
      bind: (...next: unknown[]) => boundStatement(sql, next),
    };
  };
  return {
    prepare: (sql: string) => boundStatement(sql, []),
    batch: async (
      statements: Array<{ run?: () => Promise<unknown>; all?: () => Promise<unknown> }>,
    ) => {
      const results = [];
      for (const stmt of statements) {
        if (typeof stmt.run === "function") results.push(await stmt.run());
        else if (typeof stmt.all === "function") results.push(await stmt.all());
      }
      return results;
    },
    exec: async (sql: string) => {
      sqlite.exec(sql);
      return { count: 1, duration: 0 };
    },
    dump: async () => new ArrayBuffer(0),
  } as unknown as D1Database;
}

describe("D1 100-bound-parameter chunking", () => {
  it("chunks report repository IN queries above 100 report IDs without exceeding D1 parameter limits", async () => {
    const sqlite = new DatabaseSync(":memory:");
    applyAllMigrations(sqlite);
    seedTenant(sqlite, "tenant-a");

    const insertReport = sqlite.prepare(
      `INSERT INTO report (
        tenant_id, report_type, reporter_org, reporter_email, external_report_id,
        policy_domain, period_start, period_end, r2_key, schema_generation, received_at,
        record_count, raw_size, sha256
      ) VALUES (
        ?, 'dmarc-aggregate', 'Reporter', 'reports@reporter.example.invalid', ?,
        'example.invalid', 1700000000, 1700086400, ?, 'rfc9990', '2026-08-01T00:00:00.000Z',
        1, 128, ?
      )`,
    );
    const insertRow = sqlite.prepare(
      `INSERT INTO dmarc_row (
        tenant_id, report_id, source_ip, count, disposition, dkim_evaluated, spf_evaluated, header_from
      ) VALUES (?, ?, '192.0.2.1', 5, 'none', 'pass', 'pass', 'example.invalid')`,
    );
    const insertWarning = sqlite.prepare(
      `INSERT INTO report_warning (tenant_id, report_id, warning_index, code, path, message)
       VALUES (?, ?, 0, 'warn-code', 'row', 'Warning')`,
    );

    for (let i = 1; i <= 115; i += 1) {
      const info = insertReport.run(
        "tenant-a",
        `ext-${i}`,
        `raw/dmarc-aggregate/2026-08-01/r-${i}.xml`,
        String(i).padStart(64, "a"),
      );
      const reportId = Number(info.lastInsertRowid);
      insertRow.run("tenant-a", reportId);
      insertWarning.run("tenant-a", reportId);
    }

    const db = sqliteAsD1(sqlite, 100) as unknown as TenantDatabase;
    const repository = createD1ReportsFeatureRepository(db);

    const observations = await repository.listAlignmentObservations(
      "tenant-a",
      "example.invalid",
      100,
    );
    expect(observations).toHaveLength(100);

    const browserItems = await repository.listReportBrowserItems("tenant-a", {
      policyDomain: "example.invalid",
      limit: 100,
    });
    expect(browserItems).toHaveLength(100);
    expect(browserItems[0]?.warnings.items).toHaveLength(1);

    sqlite.close();
  });

  it("chunks alert store listDigests IN queries when 100 digests exist", async () => {
    const sqlite = new DatabaseSync(":memory:");
    applyAllMigrations(sqlite);
    seedTenant(sqlite, "tenant-a");

    const insertDigest = sqlite.prepare(
      `INSERT INTO alert_digest (tenant_id, digest_id, channel_id, period_start, period_end, state)
       VALUES ('tenant-a', ?, 'ch-1', ?, '2026-08-01T01:00:00.000Z', 'pending')`,
    );
    for (let i = 1; i <= 100; i += 1) {
      const hour = String(Math.floor(i / 60)).padStart(2, "0");
      const minute = String(i % 60).padStart(2, "0");
      insertDigest.run(`dig-${i}`, `2026-08-01T${hour}:${minute}:00.000Z`);
    }

    const store = createAlertApiStore(
      createD1AlertDatabase(sqliteAsD1(sqlite, 100)),
      { listRules: vi.fn(), listHistory: vi.fn() },
      { test: vi.fn() },
    );
    const digests = await store.listDigests("tenant-a", 100);
    expect(digests).toHaveLength(100);
    sqlite.close();
  });

  it("chunks audit retention deletes above 100 rows into <=90-parameter batches", async () => {
    const boundCounts: number[] = [];
    const database = {
      all: async <T>() =>
        Array.from({ length: 210 }, (_, idx) => ({ id: idx + 1 })) as unknown as readonly T[],
      run: vi.fn(async (command: { params: readonly unknown[] }) => {
        boundCounts.push(command.params.length);
        expect(command.params.length).toBeLessThanOrEqual(90);
        return { changes: command.params.length - 1 };
      }),
    };

    const result = await maintainAuditRetention({
      database,
      now: new Date("2026-09-01T00:00:00.000Z"),
    });
    expect(result.deleted).toBe(210);
    expect(boundCounts).toEqual([90, 90, 33]);
  });

  it("chunks chat security event purgeExpired deletes into <=90-parameter batches", async () => {
    const boundCounts: number[] = [];
    const tenantDb = {
      prepare: vi.fn((sql: string) => ({
        bind: (...params: unknown[]) => ({
          all: async () => ({
            results: Array.from({ length: 205 }, (_, idx) => ({ id: idx + 1 })),
          }),
          run: async () => {
            if (sql.includes("DELETE FROM chat_security_event")) {
              boundCounts.push(params.length);
              expect(params.length).toBeLessThanOrEqual(90);
            }
            return { meta: { changes: params.length - 1 } };
          },
        }),
      })),
    } as unknown as TenantDatabase;

    const store = createD1ChatSecurityEventStore(tenantDb);
    const deleted = await store.purgeExpired(new Date("2026-09-01T00:00:00.000Z"), 205);
    expect(deleted).toBe(205);
    expect(boundCounts).toEqual([90, 90, 28]);
  });
});

describe("Migration 0100 indexes and detail-retention query plan", () => {
  it("uses report_by_received_at index for detail-retention expiry and backlog measurement", async () => {
    const sqlite = new DatabaseSync(":memory:");
    applyAllMigrations(sqlite);

    const db = createD1DetailRetentionDatabase(sqliteAsD1(sqlite));
    const reads = vi.spyOn(db, "all");
    const expiry = await expireReportDetails({
      database: db,
      now: new Date("2026-09-01T00:00:00.000Z"),
      retentionDays: 90,
    });
    expect(expiry.dmarcRowsDeleted).toBe(0);
    const backlog = await measureReportDetailRetentionBacklog({
      database: db,
      now: new Date("2026-09-01T00:00:00.000Z"),
      retentionDays: 90,
    });
    expect(backlog.eligible).toBe(0);
    expect(reads).toHaveBeenCalledTimes(2);
    for (const [command] of reads.mock.calls) {
      const plan = sqlite
        .prepare(`EXPLAIN QUERY PLAN ${command.sql}`)
        .all(...(command.params as SQLInputValue[])) as Array<{ detail: string }>;
      expect(plan.filter((row) => row.detail.includes("report_by_received_at"))).toHaveLength(2);
    }
    sqlite.close();
  });
});

describe("Incident queue limit", () => {
  it.each([
    { count: 200, truncated: false },
    { count: 201, truncated: true },
  ])(
    "reports truncation and renders the queue notice with $count incidents",
    async ({ count, truncated }) => {
      const sqlite = new DatabaseSync(":memory:");
      try {
        applyAllMigrations(sqlite);
        seedTenant(sqlite, "tenant-a");
        seedTenant(sqlite, "tenant-b");
        sqlite.exec(`INSERT INTO source (tenant_id, ip, first_seen, last_seen) VALUES
        ('tenant-a', '192.0.2.10', '2026-08-24T00:00:00.000Z', '2026-08-25T00:00:00.000Z'),
        ('tenant-b', '192.0.2.20', '2026-08-24T00:00:00.000Z', '2026-08-25T00:00:00.000Z')`);
        sqlite
          .prepare(`WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<?)
          INSERT INTO spoof_incident (tenant_id, incident_id, source_ip, source_network,
            status, opened_at, last_observed_at, updated_at, updated_by)
          SELECT 'tenant-a', printf('incident-%03d',n), '192.0.2.10', '192.0.2.0/24', 'open',
            '2026-08-24T00:00:00.000Z',
            CASE WHEN n=201 THEN '2026-08-24T00:00:00.000Z' ELSE '2026-08-25T00:00:00.000Z' END,
            '2026-08-25T00:00:00.000Z', 'processor'
          FROM ids`)
          .run(count);
        sqlite.exec(`INSERT INTO spoof_incident (tenant_id, incident_id, source_ip, source_network,
        status, opened_at, last_observed_at, updated_at, updated_by) VALUES
        ('tenant-b', 'other-tenant', '192.0.2.20', '192.0.2.0/24', 'open',
          '2026-08-24T00:00:00.000Z', '2026-08-25T00:00:00.000Z', '2026-08-25T00:00:00.000Z', 'processor')`);
        const response = await handleIncidents(
          new Request("https://dashboard.example.invalid/api/v1/incidents", {
            headers: authHeaders(),
          }),
          {
            tenantId: "tenant-a",
            incidents: createD1IncidentRepository(sqliteAsD1(sqlite) as unknown as TenantDatabase),
            accessEnvironment: ACCESS_ENV,
            accessVerification: authVerification(),
          } as never,
        );
        if (!response) throw new Error("Incident route did not match.");
        expect(response.status).toBe(200);
        const { data } = await response.clone().json<{
          data: { incidents: { incidentId: string }[]; truncated?: boolean };
        }>();
        expect(data.truncated).toBe(truncated);
        expect(data.incidents).toHaveLength(200);
        expect(data.incidents.at(0)?.incidentId).toBe("incident-001");
        expect(data.incidents.at(-1)?.incidentId).toBe("incident-200");

        const queue = await loadIncidents(async () => response);
        const markup = renderToStaticMarkup(createElement(IncidentsView, queue));
        expect(/role="note"[^>]*>Older incidents are not shown/.test(markup)).toBe(truncated);
      } finally {
        sqlite.close();
      }
    },
  );
});

describe("Incident atomic acknowledge and usage pagination cap", () => {
  it("counts all 501 observations in both artifacts while bounding provenance", async () => {
    const sqlite = new DatabaseSync(":memory:");
    try {
      applyAllMigrations(sqlite);
      seedTenant(sqlite, "tenant-a");
      sqlite.exec(`INSERT INTO report (
        id, tenant_id, report_type, reporter_org, reporter_email, external_report_id,
        policy_domain, period_start, period_end, r2_key, schema_generation, received_at, record_count
      ) VALUES (1, 'tenant-a', 'dmarc-aggregate', 'Reporter', 'reports@example.invalid', 'first',
        'example.invalid', 1700000000, 1700086400, 'raw/1', 1, '2026-08-24T00:00:00.000Z', 1)`);
      const incidents = createD1IncidentRepository(sqliteAsD1(sqlite) as unknown as TenantDatabase);
      const first = {
        tenantId: "tenant-a",
        observationKey: "first",
        reportId: 1,
        sourceIp: "192.0.2.10",
        sourceNetwork: "192.0.2.0/24",
        observedAt: "2026-08-24T00:00:00.000Z",
        volume: 1,
        verdict: "dkim-fail-spf-fail",
        verdictQuality: "observed" as const,
        policyDomain: "policy.example.invalid",
        recipientDomain: "recipient.example.invalid",
        reporterOrg: "Reporter",
        reportPeriodStart: "2026-08-23T00:00:00.000Z",
        reportPeriodEnd: "2026-08-24T00:00:00.000Z",
      };
      const { incidentId } = await incidents.cluster(first);
      sqlite
        .prepare(`WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<499)
        INSERT INTO spoof_incident_evidence
        SELECT tenant_id, incident_id, printf('observation-%03d',n), report_id, source_ip,
          source_network, observed_at, volume, verdict, verdict_quality, policy_domain,
          NULL, reporter_org, report_period_start, report_period_end
        FROM spoof_incident_evidence CROSS JOIN ids WHERE observation_key = 'first'`)
        .run();
      const incident = await incidents.cluster({
        ...first,
        volume: 7,
        observationKey: "last",
        observedAt: "2026-08-24T01:00:00.000Z",
        verdictQuality: "inferred",
        policyDomain: "late.example.invalid",
        recipientDomain: "other.example.invalid",
        reporterOrg: "Last reporter",
      });
      expect(incident).toMatchObject({ observationCount: 501, totalVolume: 507 });
      expect(incident.evidence).toHaveLength(500);
      async function artifact<T>(kind: string) {
        const response = await handleIncidents(
          new Request(`https://dashboard.example.invalid/api/v1/incidents/${incidentId}/${kind}`, {
            headers: authHeaders(),
          }),
          {
            tenantId: "tenant-a",
            incidents,
            accessEnvironment: ACCESS_ENV,
            accessVerification: authVerification(),
          } as never,
        );
        if (!response) throw new Error("Incident route did not match.");
        expect(response.status).toBe(200);
        return (await response.json<{ data: T }>()).data;
      }
      const { pack } = await artifact<{ pack: AbuseEvidencePack }>("evidence");
      const { letter } = await artifact<{ letter: TakedownLetter }>("takedown");
      expect(pack.provenance).toHaveLength(500);
      expect.soft(pack.totalVolume).toBe(507);
      expect.soft(pack.verdicts).toEqual(
        expect.arrayContaining([
          { verdict: first.verdict, quality: "observed", volume: 500 },
          { verdict: first.verdict, quality: "inferred", volume: 7 },
        ]),
      );
      const domains = [
        "late.example.invalid",
        "other.example.invalid",
        first.policyDomain,
        first.recipientDomain,
      ];
      expect.soft(pack.affectedDomains).toEqual(domains);
      expect.soft(letter.body).toContain("Observed volume: 507");
      expect.soft(letter.body).toContain("dkim-fail-spf-fail/inferred: 7");
      expect.soft(letter.body).toContain(domains.join(", "));
      expect(letter.body).not.toContain("Last reporter");
    } finally {
      sqlite.close();
    }
  });

  it("does not reopen a resolved incident or append a timeline event on acknowledge", async () => {
    const sqlite = new DatabaseSync(":memory:");
    applyAllMigrations(sqlite);
    seedTenant(sqlite, "tenant-a");

    sqlite
      .prepare(
        `INSERT INTO source (tenant_id, ip, first_seen, last_seen)
         VALUES ('tenant-a', '192.0.2.50', '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z')`,
      )
      .run();
    sqlite
      .prepare(
        `INSERT INTO spoof_incident (
          tenant_id, incident_id, source_ip, source_network, status,
          opened_at, last_observed_at, resolution, updated_at, updated_by
        ) VALUES (
          'tenant-a', 'inc-1', '192.0.2.50', 'AS64512', 'resolved',
          '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z', 'Closed',
          '2026-08-02T00:00:00.000Z', 'admin@example.invalid'
        )`,
      )
      .run();

    const repo = createD1IncidentRepository(sqliteAsD1(sqlite) as unknown as TenantDatabase);
    const result = await repo.acknowledge(
      "tenant-a",
      "inc-1",
      { note: "Checking" },
      "operator@example.invalid",
      "2026-08-03T00:00:00.000Z",
    );
    expect(result?.status).toBe("resolved");

    const row = sqlite
      .prepare("SELECT status FROM spoof_incident WHERE incident_id = 'inc-1'")
      .get() as { status: string };
    const timeline = sqlite
      .prepare("SELECT COUNT(*) AS total FROM spoof_incident_timeline WHERE incident_id = 'inc-1'")
      .get() as { total: number };
    expect(row.status).toBe("resolved");
    expect(timeline.total).toBe(0);
    sqlite.close();
  });

  it("caps R2 and KV pagination and reports truncation on usage reads", async () => {
    let r2Calls = 0;
    const repo = createUsageRepository({
      database: {
        prepare: () => ({
          bind: () => ({
            first: async () => ({
              total: 0,
              recent_count: 0,
              previous_count: 0,
              recent_bytes: 0,
              previous_bytes: 0,
            }),
            all: async () => ({ results: [] }),
          }),
        }),
      },
      archive: {
        list: async () => {
          r2Calls += 1;
          return {
            objects: [{ size: 128, uploaded: new Date("2026-08-19T00:00:00.000Z") }],
            truncated: r2Calls < 4,
            cursor: `cursor-${r2Calls}`,
          };
        },
      },
      cache: {
        list: async () => ({ keys: [{ name: "k1" }], list_complete: true }),
      },
      maxListPages: 2,
    });

    const summary = await repo.load("tenant-a", new Date("2026-08-20T00:00:00.000Z"));
    expect(r2Calls).toBe(2);
    const r2Store = summary.stores.find((s) => s.store === "r2");
    expect(r2Store?.truncated).toBe(true);
    expect(r2Store?.count).toBe(2);
  });
});

describe("Handler-level auth, registration EXISTS, DEMO_MODE role tenant, and Delegation Exit", () => {
  it("requires authentication directly inside registration and hosted-bimi module handlers", async () => {
    const reqReg = new Request("https://dashboard.example.invalid/api/v1/registration");
    const resReg = await handleRegistration(reqReg, {
      accessEnvironment: ACCESS_ENV,
      accessVerification: authVerification(),
      tenantId: "tenant-a",
      reports: {} as never,
    });
    expect(resReg?.status).toBe(401);

    const reqBimi = new Request(
      "https://dashboard.example.invalid/api/v1/domains/example.invalid/hosted-bimi",
    );
    const resBimi = await handleHostedBimi(reqBimi, {
      accessEnvironment: ACCESS_ENV,
      accessVerification: authVerification(),
      tenantId: "tenant-a",
      reports: {} as never,
    });
    expect(resBimi?.status).toBe(401);
  });

  it("uses EXISTS instead of SUM(count) when checking observed mail in registration store", async () => {
    const queries: string[] = [];
    const database = {
      prepare: vi.fn((sql: string) => {
        queries.push(sql);
        return {
          bind: () => ({
            all: async () => ({ results: [] }),
          }),
        };
      }),
    } as unknown as TenantDatabase;

    const store = createD1RegistrationStore(database);
    await store.list("tenant-a");

    const mailQuery = queries.find((sql) => sql.includes("dmarc_row"));
    expect(mailQuery).toContain("EXISTS");
    expect(mailQuery).not.toContain("SUM(");
  });

  it("resolves /api/v1/roles against the demo tenant when DEMO_MODE is enabled", async () => {
    const sqlite = new DatabaseSync(":memory:");
    applyAllMigrations(sqlite);
    seedTenant(sqlite, "default");
    seedTenant(sqlite, "demo");
    sqlite
      .prepare(
        `INSERT INTO identity_role (tenant_id, identity_key, role, updated_at, updated_by)
         VALUES
           ('default', 'operator@example.invalid', 'admin', '2026-08-01T00:00:00.000Z', 'seed'),
           ('demo', 'operator@example.invalid', 'operator', '2026-08-01T00:00:00.000Z', 'seed')`,
      )
      .run();

    const verification = {
      verifyToken: vi.fn(() =>
        Promise.resolve({ email: "operator@example.invalid", sub: "operator-sub" }),
      ),
    };
    const baseEnv = {
      ...ACCESS_ENV,
      DEFAULT_TENANT_ID: "default",
      AUTHENTICATED_API_RATE_LIMITER: allowRateLimiter(),
      DB: sqliteAsD1(sqlite),
    };

    const defaultRes = await handleAppRequest(
      new Request("https://dashboard.example.invalid/api/v1/roles", {
        method: "GET",
        headers: authHeaders(),
      }),
      baseEnv as never,
      verification,
    );
    expect(defaultRes.status).toBe(200);

    const demoRes = await handleAppRequest(
      new Request("https://dashboard.example.invalid/api/v1/roles", {
        method: "GET",
        headers: authHeaders(),
      }),
      { ...baseEnv, DEMO_MODE: "true" } as never,
      verification,
    );
    expect(demoRes.status).toBe(403);
    sqlite.close();
  });

  it("accepts SQLite datetime published_at format in Delegation Exit", async () => {
    const sqlite = new DatabaseSync(":memory:");
    applyAllMigrations(sqlite);
    seedTenant(sqlite, "tenant-a");
    sqlite
      .prepare(
        `INSERT INTO monitored_domain (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
         VALUES ('tenant-a', 'example.invalid', '2026-08-01T00:00:00.000Z', 'central', ?, 1)`,
      )
      .run("a".repeat(48));
    sqlite
      .prepare(
        `INSERT INTO mta_sts_policy (
          tenant_id, domain, policy_id, mode, mx_patterns, max_age, published_at
        ) VALUES (
          'tenant-a', 'example.invalid', '20260801000000', 'testing', '["mail.example.invalid"]',
          86400, '2026-08-01 12:34:56'
        )`,
      )
      .run();
    sqlite
      .prepare(
        `INSERT INTO mta_sts_policy_version (
          tenant_id, domain, policy_id, mode, mx_patterns, max_age, body, created_at, published_at
        ) VALUES (
          'tenant-a', 'example.invalid', '20260801000000', 'testing', '["mail.example.invalid"]',
          86400, 'version: STSv1\nmode: testing\nmx: mail.example.invalid\nmax_age: 86400\n',
          '2026-08-01T12:00:00.000Z', '2026-08-01 12:34:56'
        )`,
      )
      .run();

    const response = await handleAppRequest(
      new Request("https://dashboard.example.invalid/api/v1/domains/example.invalid/exit", {
        headers: authHeaders(),
      }),
      {
        ...ACCESS_ENV,
        DEFAULT_TENANT_ID: "tenant-a",
        REPORTING_DOMAIN: "reports.example.invalid",
        AUTHENTICATED_API_RATE_LIMITER: allowRateLimiter(),
        DB: sqliteAsD1(sqlite),
      } as never,
      authVerification(),
    );

    const body = (await response.json()) as {
      data?: { bundle?: { retainedData?: { mtaStsPolicy?: { publishedAt: string } } } };
    };
    expect(response.status, JSON.stringify(body)).toBe(200);
    expect(body.data?.bundle?.retainedData?.mtaStsPolicy?.publishedAt).toBe("2026-08-01T12:34:56Z");
    sqlite.close();
  });
});

describe("API contract bugs and domain removal cleanup", () => {
  it("deletes hosted BIMI R2 objects on domain removal and returns 409 on duplicate domain", async () => {
    const deletedKeys: string[] = [];
    const remove = vi.fn(() => Promise.resolve(true));
    const insert = vi.fn(() =>
      Promise.reject(
        new Error("UNIQUE constraint failed: monitored_domain.tenant_id, monitored_domain.domain"),
      ),
    );
    const baseDeps = {
      accessEnvironment: ACCESS_ENV,
      accessVerification: authVerification(),
      tenantId: "tenant-a",
      reportingDomain: "reports.example.invalid",
      snapshots: {
        latest: vi.fn(() => Promise.resolve(null)),
        record: vi.fn(() => Promise.resolve()),
      },
      cleanup: {
        removeAndEnqueue: vi.fn(() => Promise.resolve(true)),
      },
      domains: {
        list: vi.fn(() => Promise.resolve([])),
        find: vi.fn(() =>
          Promise.resolve({
            tenant_id: "tenant-a",
            domain: "example.invalid",
            added_at: "2026-08-01T00:00:00.000Z",
            ingest_mode: "per-zone",
            report_token: "tok",
            is_active: 1,
          }),
        ),
        insert,
        update: vi.fn(() => Promise.resolve(true)),
        remove,
        retainedCounts: vi.fn(() => Promise.resolve({ reports: 0, assessmentRuns: 0 })),
      },
      hostedBimiRepository: {
        find: vi.fn(() =>
          Promise.resolve({
            domain: "example.invalid",
            logoKey: "hosted-bimi/tenant-a/example.invalid/logo.svg",
            certificateKey: "hosted-bimi/tenant-a/example.invalid/cert.pem",
          }),
        ),
        recordAsset: vi.fn(),
      },
      hostedBimiAssets: {
        put: vi.fn(),
        delete: vi.fn((key: string) => {
          deletedKeys.push(key);
          return Promise.resolve();
        }),
      },
    };

    const deleteRes = await handleDomainsRequest(
      new Request("https://dashboard.example.invalid/api/v1/domains/example.invalid", {
        method: "DELETE",
        headers: authHeaders(),
      }),
      baseDeps as never,
    );
    expect(deleteRes.status).toBe(200);
    expect(deletedKeys).toEqual([
      "hosted-bimi/tenant-a/example.invalid/logo.svg",
      "hosted-bimi/tenant-a/example.invalid/cert.pem",
    ]);

    const dupRes = await handleDomainsRequest(
      new Request("https://dashboard.example.invalid/api/v1/domains", {
        method: "POST",
        headers: authHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({ domain: "example.invalid", ingestMode: "per-zone" }),
      }),
      {
        ...baseDeps,
        domains: { ...baseDeps.domains, find: vi.fn(() => Promise.resolve(null)) },
      } as never,
    );
    expect(dupRes.status).toBe(409);
  });

  it("handles RFC 7505 null-MX domains cleanly on GET /api/v1/mta-sts/preview without 503", async () => {
    const response = await handleMtastsPreviewRequest(
      new Request(
        "https://dashboard.example.invalid/api/v1/mta-sts/preview?policyDomain=parked.example.invalid",
        { headers: authHeaders() },
      ),
      {
        accessEnvironment: ACCESS_ENV,
        accessVerification: authVerification(),
        tenantId: "tenant-a",
        domains: {
          find: vi.fn(() =>
            Promise.resolve({ tenant_id: "tenant-a", domain: "parked.example.invalid" }),
          ),
        } as never,
        createVerificationResolver: () =>
          ({
            query: vi.fn(() =>
              Promise.resolve({
                transport: "json",
                resolver: "primary",
                message: {
                  Status: 0,
                  Answer: [{ name: "parked.example.invalid", type: 15, TTL: 300, data: "0 ." }],
                },
              }),
            ),
          }) as never,
      },
    );

    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toMatchObject({
      status: "error",
      error: { code: "invalid-request" },
    });
  });

  it("enforces exact pathname and Allow headers on diagnostics endpoints", async () => {
    const deps = {
      accessEnvironment: ACCESS_ENV,
      accessVerification: authVerification(),
      tenantId: "tenant-a",
      diagnostics: {} as never,
    };

    const wrongDiag = await handleDiagnosticsRequest(
      new Request("https://dashboard.example.invalid/api/v1/diagnostics", {
        method: "POST",
        headers: authHeaders(),
      }),
      deps,
    );
    expect(wrongDiag.status).toBe(405);
    expect(wrongDiag.headers.get("allow")).toBe("GET");

    const wrongRebuild = await handleDiagnosticsRequest(
      new Request("https://dashboard.example.invalid/api/v1/diagnostics/counters/rebuild", {
        method: "GET",
        headers: authHeaders(),
      }),
      deps,
    );
    expect(wrongRebuild.status).toBe(405);
    expect(wrongRebuild.headers.get("allow")).toBe("POST");
  });

  it("returns 405 on wrong HTTP methods for proof-dns, pending-changes, and scheduled-exports artifacts", async () => {
    const baseCtx = {
      accessEnvironment: ACCESS_ENV,
      accessVerification: authVerification(),
      tenantId: "tenant-a",
      reports: {} as never,
    };

    const proofMethod = await handleProofDns(
      new Request("https://dashboard.example.invalid/api/v1/proof-dns/scratch", {
        method: "GET",
        headers: authHeaders(),
      }),
      baseCtx as never,
    );
    expect(proofMethod?.status).toBe(405);
    expect(proofMethod?.headers.get("allow")).toBe("POST");

    const proofConflict = await handleProofDns(
      new Request("https://dashboard.example.invalid/api/v1/proof-dns/scratch", {
        method: "POST",
        headers: authHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({
          name: "_dmarc.example.invalid",
          type: "TXT",
          value: "v=DMARC1; p=none",
        }),
      }),
      {
        ...baseCtx,
        proofDns: {
          proofScratchWrite: vi.fn(() => Promise.resolve({ status: "conflict" })),
        },
      } as never,
    );
    expect(proofConflict?.status).toBe(409);
    await expect(proofConflict?.json()).resolves.toMatchObject({ status: "error" });

    const pendingMethod = await handlePendingChanges(
      new Request("https://dashboard.example.invalid/api/v1/pending-changes", {
        method: "DELETE",
        headers: authHeaders(),
      }),
      { ...baseCtx, pendingChanges: {} } as never,
    );
    expect(pendingMethod?.status).toBe(405);
    expect(pendingMethod?.headers.get("allow")).toBe("GET");

    const exportMethod = await handleScheduledExportsRequest(
      new Request(
        "https://dashboard.example.invalid/api/v1/scheduled-exports/sched-1/artifacts/art-1",
        {
          method: "POST",
          headers: authHeaders(),
        },
      ),
      {
        accessEnvironment: ACCESS_ENV,
        accessVerification: authVerification(),
        tenantId: "tenant-a",
        exports: {} as never,
      },
    );
    expect(exportMethod.status).toBe(405);
    expect(exportMethod.headers.get("allow")).toBe("GET");
  });

  it("returns 401 on relay auth failure and 404 on probe issue for unmonitored domains", async () => {
    const send = vi.fn();
    const relayRes = await relayWorker.fetch(
      new Request("https://relay.example.invalid/v1/send", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer invalid-relay-token",
        },
        body: JSON.stringify({
          from: "a@example.invalid",
          to: "b@example.invalid",
          subject: "s",
          text: "t",
        }),
      }),
      {
        RELAY_FROM_ADDRESS: "a@example.invalid",
        RELAY_CONTROL: {
          admit: async () => ({ outcome: "rejected-authentication", sendId: null }),
          admitAggregateProof: vi.fn(),
          complete: vi.fn(),
        },
        EMAIL: { send },
      },
    );
    expect(relayRes.status).toBe(401);
    expect(send).not.toHaveBeenCalled();

    const probeRes = await handleProbe(
      new Request(
        "https://dashboard.example.invalid/api/v1/domains/unmonitored.example.invalid/probe",
        {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({ action: "issue" }),
        },
      ),
      {
        accessEnvironment: ACCESS_ENV,
        accessVerification: authVerification(),
        tenantId: "tenant-a",
        reports: {} as never,
        reportingDomain: "reports.example.invalid",
        domains: { find: vi.fn(() => Promise.resolve(null)) } as never,
        probes: { find: vi.fn(), listResults: vi.fn(), upsert: vi.fn() } as never,
      },
    );
    expect(probeRes?.status).toBe(404);
  });

  it("returns 409 on duplicate alert channel and 400 on alert validation errors", async () => {
    const sqlite = new DatabaseSync(":memory:");
    applyAllMigrations(sqlite);
    seedTenant(sqlite, "tenant-a");
    const store = createAlertApiStore(
      createD1AlertDatabase(sqliteAsD1(sqlite)),
      { listRules: vi.fn(), listHistory: vi.fn() },
      { test: vi.fn() },
      { approvedExternalHosts: new Set(["hooks.example.com"]) },
    );

    const payload = {
      channelId: "ops-webhook",
      kind: "webhook",
      target: "https://hooks.example.com/alerts",
    };
    const deps = {
      accessEnvironment: ACCESS_ENV,
      accessVerification: authVerification(),
      tenantId: "tenant-a",
      alerts: store,
    };

    const first = await handleAlertsRequest(
      new Request("https://dashboard.example.invalid/api/v1/alerts/channels", {
        method: "POST",
        headers: authHeaders({ "content-type": "application/json" }),
        body: JSON.stringify(payload),
      }),
      deps as never,
    );
    expect(first.status).toBe(201);

    const duplicate = await handleAlertsRequest(
      new Request("https://dashboard.example.invalid/api/v1/alerts/channels", {
        method: "POST",
        headers: authHeaders({ "content-type": "application/json" }),
        body: JSON.stringify(payload),
      }),
      deps as never,
    );
    expect(duplicate.status).toBe(409);

    const invalid = await handleAlertsRequest(
      new Request("https://dashboard.example.invalid/api/v1/alerts/channels", {
        method: "POST",
        headers: authHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({ kind: "webhook", target: "http://insecure.example.invalid/x" }),
      }),
      deps as never,
    );
    expect(invalid.status).toBe(400);
    sqlite.close();
  });

  it("accepts mixed-case Content-Type on source-entities and surfaces truncated flag", async () => {
    const sqlite = new DatabaseSync(":memory:");
    applyAllMigrations(sqlite);
    seedTenant(sqlite, "tenant-a");
    const db = createD1SourceDatabase(sqliteAsD1(sqlite));

    const getRes = await handleSourceEntities(
      new Request("https://dashboard.example.invalid/api/v1/source-entities", {
        headers: authHeaders(),
      }),
      {
        accessEnvironment: ACCESS_ENV,
        accessVerification: authVerification(),
        tenantId: "tenant-a",
        reports: {} as never,
        sourceSurfaces: db,
      } as never,
    );
    expect(getRes?.status).toBe(200);
    await expect(getRes?.json()).resolves.toMatchObject({
      data: { entities: [], truncated: false },
    });

    const patchRes = await handleSourceEntities(
      new Request("https://dashboard.example.invalid/api/v1/source-entities/ip%3A192.0.2.10", {
        method: "PATCH",
        headers: authHeaders({ "Content-Type": "Application/JSON; charset=utf-8" }),
        body: JSON.stringify({ decision: "authorized" }),
      }),
      {
        accessEnvironment: ACCESS_ENV,
        accessVerification: authVerification(),
        tenantId: "tenant-a",
        reports: {} as never,
        sourceSurfaces: db,
      } as never,
    );
    expect(patchRes?.status).toBe(404);
    sqlite.close();
  });

  it("filters apex SPF TXT records, compares parsed DMARC tags, and supports subdomain on lockdown", async () => {
    const verifier = createLockdownVerifier({
      resolver: {
        query: vi.fn(async (name: string, type: string) => {
          if (type === "MX") {
            return {
              transport: "json",
              resolver: "primary",
              message: {
                Status: 0,
                Answer: [{ name, type: 15, TTL: 300, data: "0 ." }],
              },
            };
          }
          if (name === "_dmarc.example.invalid") {
            return {
              transport: "json",
              resolver: "primary",
              message: {
                Status: 0,
                Answer: [
                  {
                    name,
                    type: 16,
                    TTL: 300,
                    data: "v=DMARC1; rua=mailto:tok123@reports.example.invalid; sp=reject; p=reject",
                  },
                ],
              },
            };
          }
          return {
            transport: "json",
            resolver: "primary",
            message: {
              Status: 0,
              Answer: [
                { name, type: 16, TTL: 300, data: "google-site-verification=abc" },
                { name, type: 16, TTL: 300, data: "v=spf1 -all" },
              ],
            },
          };
        }),
      } as never,
      observedMessageCount: vi.fn(() => Promise.resolve(0)),
    });

    const verification = await verifier.verify(
      "tenant-a",
      "example.invalid",
      "tok123@reports.example.invalid",
    );
    expect(verification.status).toBe("locked");
    expect(verification.records.every((r) => r.status === "matching")).toBe(true);

    const response = await handleLockdown(
      new Request(
        "https://dashboard.example.invalid/api/v1/lockdown?policyDomain=example.invalid&subdomain=parked.example.invalid",
        { headers: authHeaders() },
      ),
      {
        accessEnvironment: ACCESS_ENV,
        accessVerification: authVerification(),
        tenantId: "tenant-a",
        reports: {} as never,
        lockdown: {
          loadDomain: vi.fn(() =>
            Promise.resolve({
              intentionallyNonSending: true,
              isActive: true,
              reportAddress: "tok123@reports.example.invalid",
            }),
          ),
          load: vi.fn(() => Promise.resolve(null)),
          save: vi.fn(),
          listEligible: vi.fn(() => Promise.resolve([])),
        },
      } as never,
    );

    expect(response?.status).toBe(200);
    const body = (await response?.json()) as {
      data: { records: Array<{ name: string }> };
    };
    expect(body.data.records.some((r) => r.name === "parked.example.invalid")).toBe(true);
  });

  it("matches external_report_id in search without exposing external_report_id in output", async () => {
    const sqlite = new DatabaseSync(":memory:");
    applyAllMigrations(sqlite);
    seedTenant(sqlite, "tenant-a");
    sqlite
      .prepare(
        `INSERT INTO report (
          tenant_id, report_type, reporter_org, reporter_email, external_report_id,
          policy_domain, period_start, period_end, r2_key, schema_generation, received_at, record_count
        ) VALUES (
          'tenant-a', 'dmarc-aggregate', 'Reporter', 'reports@reporter.example.invalid', 'unique-ext-id-98765',
          'example.invalid', 1700000000, 1700086400,
          'raw/dmarc-aggregate/2026-08-01/r1.xml', 'rfc9990', '2026-08-01T00:00:00.000Z', 1
        )`,
      )
      .run();

    const repo = createD1SearchRepository(sqliteAsD1(sqlite) as unknown as TenantDatabase);
    const results = await repo.search("tenant-a", "unique-ext-id-98765");
    const reportGroup = results.groups.find((group) => group.kind === "reports");
    expect(reportGroup?.results).toHaveLength(1);
    expect(JSON.stringify(results.groups)).not.toContain("unique-ext-id-98765");
    sqlite.close();
  });
});

describe("correspondent collection and detail limits", () => {
  it("keeps quieter senders visible and finds older senders outside the collection", async () => {
    const sqlite = new DatabaseSync(":memory:");
    try {
      applyAllMigrations(sqlite);
      seedTenant(sqlite, "tenant-a");
      sqlite.exec(`
        INSERT INTO correspondent (tenant_id,sender_domain,first_seen_at,last_seen_at,observed_count) VALUES ('tenant-a','busy.invalid','2026-01-01','2026-03-01',2001),
          ('tenant-a','quiet.invalid','2026-01-01','2026-02-01',1),
          ('tenant-a','old.invalid','2026-01-01','2026-01-01',1);
        WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<2001)
        INSERT INTO inbound_evidence (tenant_id,evidence_id,correspondent_sender_domain,received_at,classification,dimensions_json,verdicts_json,verdict_provenance,first_contact)
        SELECT 'tenant-a',printf('%04d',n),'busy.invalid','2026-03-01','dual-delivery','{}','[{"method":"dmarc","result":"pass"}]','unverified-channel', n=1 FROM ids;
      `);
      const get = (suffix: string) =>
        handleCorrespondents(
          new Request("https://dashboard.example.invalid/api/v1/inbound/correspondents" + suffix, {
            headers: authHeaders(),
          }),
          {
            accessEnvironment: ACCESS_ENV,
            accessVerification: authVerification(),
            tenantId: "tenant-a",
            reports: {} as never,
            sourceSurfaces: createD1SourceDatabase(sqliteAsD1(sqlite)),
          },
        );
      const list = await get("");
      await expect(list?.json()).resolves.toMatchObject({
        data: {
          correspondents: [
            {
              domain: "busy.invalid",
              volume: 2001,
              firstContact: true,
              verdictMix: { pass: 2001 },
            },
            { domain: "quiet.invalid" },
            { domain: "old.invalid" },
          ],
        },
      });
      sqlite.exec(`UPDATE inbound_evidence SET dimensions_json = '{"arcSeals":["seal"]}'
        WHERE tenant_id = 'tenant-a' AND evidence_id <= '0040';
        UPDATE inbound_evidence SET verdicts_json = '[{"method":"dmarc","result":"fail"}]'
        WHERE tenant_id = 'tenant-a' AND evidence_id = '2001';`);
      const busy = await get("/busy.invalid");
      await expect(busy?.json()).resolves.toMatchObject({
        data: {
          correspondent: {
            volume: 2001,
            forwardedVolume: 40,
            firstContact: true,
            verdictMix: { pass: 1960, fail: 1 },
            arcEvidence: expect.objectContaining({ length: 32 }),
          },
        },
      });
      sqlite
        .prepare(
          "UPDATE inbound_evidence SET dimensions_json = ? WHERE tenant_id = 'tenant-a' AND evidence_id = '2001'",
        )
        .run(
          JSON.stringify({
            arcAuthenticationResults: Array(3).fill("a".repeat(3072)),
            arcSeals: [],
            listIdDomains: ["list.example.invalid"],
          }),
        );
      await expect((await get("/busy.invalid"))?.json()).resolves.toMatchObject({
        data: {
          correspondent: {
            volume: 2001,
            forwardedVolume: 41,
            listVolume: 1,
            verdictMix: { pass: 1960, fail: 0 },
          },
        },
      });
      sqlite.exec(`WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<200)
        INSERT INTO correspondent (tenant_id,sender_domain,first_seen_at,last_seen_at,observed_count) SELECT 'tenant-a', n||'.invalid','2026-01-01','2026-02-01',1 FROM ids`);
      const detail = await get("/old.invalid");
      expect(detail?.status).toBe(200);
      await expect(detail?.json()).resolves.toMatchObject({
        data: { correspondent: { domain: "old.invalid" } },
      });
    } finally {
      sqlite.close();
    }
  });
});
