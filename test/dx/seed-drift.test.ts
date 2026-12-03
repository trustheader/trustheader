import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { fileURLToPath } from "node:url";

import { describe, expect, it, vi } from "vitest";

import type { ApiAssessmentRunSummary } from "../../src/api/repository";
import { projectAssessmentHistory } from "../../src/features/assessments/projection";
import { createD1SubdomainObservationRepository } from "../../src/features/subdomains/repository";
import { createD1MtaStsPolicyRepository } from "../../src/mta-sts/repository";
import { loadSourceEntities } from "../../src/features/sources/entities";
import { createD1SourceDatabase } from "../../src/features/sources/repository";
import { handleAppRequest } from "../../src/workers/app";

const root = fileURLToPath(new URL("../..", import.meta.url).href);
const fixture = readFileSync(join(root, "test/fixtures/dx/seed.sql"), "utf8");
const fixtureRowClasses = [
  ...new Set([...fixture.matchAll(/^INSERT INTO ([a-z_]+)/gimu)].map((match) => match[1])),
].sort();

const apiCases = [
  {
    path: "/api/v1/domains/example.invalid",
    classes: [
      "tenant",
      "monitored_domain",
      "ingest_address",
      "domain_dns_snapshot",
      "domain_dns_snapshot_record",
    ],
    markers: ["example.invalid", "v=DMARC1"],
  },
  {
    path: "/api/v1/roles",
    classes: ["identity_role"],
    markers: ["local-seeded-admin", "admin"],
  },
  {
    path: "/api/v1/report-surface?policyDomain=example.invalid",
    classes: ["report", "dmarc_row", "dmarc_auth_dkim", "dmarc_auth_spf"],
    markers: ["01J5SYNTHETICREPORT000000000.xml", "192.0.2.1", "seed-arc-2026"],
  },
  {
    path: "/api/v1/sources/192.0.2.1",
    classes: ["source", "source_label"],
    markers: ["mail.example.invalid", "Local development fixture"],
  },
  {
    path: "/api/v1/sources/192.0.2.53",
    classes: ["dmarc_override", "source_decision"],
    markers: ["forwarder.example.invalid", "seed-forwarder", "SEED-ARC-EVIDENCE"],
  },
  {
    path: "/api/v1/source-entities",
    classes: ["source_entity", "source_entity_address", "source_entity_decision"],
    markers: ["address:192.0.2.53", "Fictional benign forwarder", "forwarder"],
  },
  {
    path: "/api/v1/assessment-surface?policyDomain=example.invalid&runId=9201",
    classes: ["assessment_run", "assessment_finding"],
    markers: ["dmarc-policy-published", "Synthetic passing finding"],
  },
  {
    path: "/api/v1/tls?policyDomain=example.invalid",
    classes: ["tlsrpt_policy", "tlsrpt_failure"],
    markers: ["mx-b.example.invalid", "sts-policy-fetch-error"],
  },
  {
    path: "/api/v1/alerts/rules",
    classes: ["alert_rule"],
    markers: ["new-source", "evaluationIntervalSeconds"],
  },
  {
    path: "/api/v1/alerts/history",
    classes: ["alert_event"],
    markers: ["Synthetic alert event", "new-source"],
  },
  {
    path: "/api/v1/dkim-keys?policyDomain=example.invalid",
    classes: ["dkim_key_observation"],
    markers: ["seed-rotate", "rotate-now"],
  },
  {
    path: "/api/v1/registration",
    classes: ["registration_state"],
    markers: ["FICTIONAL-REGISTRANT", "clientTransferProhibited"],
  },
  {
    path: "/api/v1/dependencies?policyDomain=example.invalid",
    classes: ["dependency_state"],
    markers: ["_spf.used.example.invalid", "SEED-DEPENDENCY-HEALTHY"],
  },
  {
    path: "/api/v1/lockdown?policyDomain=archive.example.invalid",
    classes: ["lockdown_state"],
    markers: ["archive.example.invalid", "locked"],
  },
  {
    path: "/api/v1/incidents/seed-spoof-burst",
    classes: ["spoof_incident", "spoof_incident_evidence", "spoof_incident_timeline"],
    markers: ["seed-spoof-observation-01", "SEED-SPOOF-BURST opened"],
  },
] as const;

describe("seed fixture product-read drift", () => {
  it("reads every fixture row class through its product repository or API", async () => {
    const sqlite = migratedDatabase();
    try {
      sqlite.exec(fixture);
      const database = d1Database(sqlite);
      const covered: string[] = apiCases.flatMap(({ classes }) => [...classes]);

      const firstSourceEntity = (
        await loadSourceEntities(createD1SourceDatabase(database), "default")
      )[0];
      expect(firstSourceEntity).toMatchObject({
        addresses: [expect.objectContaining({ ip: "192.0.2.53" })],
        compliancePercent: 87.5,
        showAddressesByDefault: true,
      });

      for (const testCase of apiCases) {
        const response = await api(database, testCase.path);
        expect(response.status, testCase.path).toBe(200);
        const body = await response.text();
        for (const marker of testCase.markers) expect(body, testCase.path).toContain(marker);
      }

      const mtaSts = await createD1MtaStsPolicyRepository(database).inspectInitial(
        "default",
        "example.invalid",
      );
      expect(mtaSts).toMatchObject({
        status: "present",
        version: { tenantId: "default", document: { domain: "example.invalid" } },
      });
      covered.push("mta_sts_policy", "mta_sts_policy_version");

      const subdomains = await createD1SubdomainObservationRepository(database).listObserved(
        "default",
        "example.invalid",
      );
      expect(subdomains.observations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            subdomain: "billing.example.invalid",
            provenance: "certificate-transparency",
          }),
        ]),
      );
      covered.push("subdomain_observation");

      expect([...new Set(covered)].sort()).toEqual(fixtureRowClasses);
    } finally {
      sqlite.close();
    }
  });

  it("reads the seeded MTA-STS policy as present however the clock moves while seeding", async () => {
    // SQLite holds 'now' steady within one statement only. The current policy row and its
    // history row are separate statements, and the product reads them as corrupt unless
    // their publication times are identical, so the fixture must not rely on both
    // statements reading the same second.
    const sqlite = migratedDatabase();
    try {
      advanceClockOnEveryRead(sqlite);
      sqlite.exec(fixture);
      const state = await createD1MtaStsPolicyRepository(d1Database(sqlite)).inspectInitial(
        "default",
        "example.invalid",
      );
      expect(state).toMatchObject({
        status: "present",
        version: { document: { domain: "example.invalid", policyId: "SeedTestingB" } },
      });
    } finally {
      sqlite.close();
    }
  });

  it("gives assessment history identical consecutive finished runs", async () => {
    // Deployed assessment-history proof needs two adjacent identical runs; a freshly built
    // environment has no scheduled runs yet, so the corpus must carry them.
    const sqlite = migratedDatabase();
    try {
      sqlite.exec(fixture);
      const response = await api(
        d1Database(sqlite),
        "/api/v1/assessments?policyDomain=example.invalid&limit=100",
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        data?: { assessments?: ApiAssessmentRunSummary[] };
      };
      const runs = body.data?.assessments ?? [];
      expect(projectAssessmentHistory(runs).some((item) => item.repeatCount >= 2)).toBe(true);
    } finally {
      sqlite.close();
    }
  });

  it("gives every corpus report receipt evidence the product reads as recorded", async () => {
    // A freshly built environment has only the corpus, and the deployed person
    // journey opens the newest report of the first domain with reports.
    const sqlite = migratedDatabase();
    try {
      sqlite.exec(fixture);
      const database = d1Database(sqlite);
      const reportIds = sqlite
        .prepare("SELECT id FROM report WHERE tenant_id = 'default' ORDER BY id")
        .all()
        .map((row) => Number(row.id));
      expect(reportIds.length).toBeGreaterThan(0);
      for (const reportId of reportIds) {
        const response = await api(database, `/api/v1/reports/${String(reportId)}/evidence`, {
          // The route requires an archive binding; evidence is read from D1 alone.
          ARCHIVE: new Proxy(
            {},
            {
              get() {
                throw new Error("receipt evidence must not read the archive");
              },
            },
          ),
        });
        expect(response.status, String(reportId)).toBe(200);
        const body = (await response.json()) as {
          data?: { evidence?: { evidenceRecorded?: unknown; sha256?: unknown } };
        };
        expect(body.data?.evidence?.evidenceRecorded, String(reportId)).toBe(true);
        expect(body.data?.evidence?.sha256, String(reportId)).toMatch(/^[0-9a-f]{64}$/u);
      }
    } finally {
      sqlite.close();
    }
  });
});

function migratedDatabase(): DatabaseSync {
  const database = new DatabaseSync(":memory:");
  for (const migration of readdirSync(join(root, "migrations"))
    .filter((name) => name.endsWith(".sql"))
    .sort()) {
    database.exec(readFileSync(join(root, "migrations", migration), "utf8"));
  }
  return database;
}

/** Replaces datetime() so that each read of 'now' returns one second later than the last. */
function advanceClockOnEveryRead(sqlite: DatabaseSync): void {
  const calendar = new DatabaseSync(":memory:");
  let seconds = Date.UTC(2026, 11, 2, 23, 3, 0) / 1_000;
  sqlite.function(
    "datetime",
    { varargs: true, deterministic: false },
    (time: SQLInputValue, ...modifiers: SQLInputValue[]) => {
      const args = time === "now" ? [seconds++, "unixepoch", ...modifiers] : [time, ...modifiers];
      const row = calendar
        .prepare(`SELECT datetime(${args.map(() => "?").join(", ")}) AS value`)
        .get(...args) as { value: SQLInputValue };
      return row.value;
    },
  );
}

function d1Database(sqlite: DatabaseSync): D1Database {
  return {
    prepare(sql: string) {
      let bindings: readonly SQLInputValue[] = [];
      const statement = {
        bind(...values: unknown[]) {
          bindings = values as readonly SQLInputValue[];
          return statement;
        },
        async first<T>(column?: string) {
          const row = sqlite.prepare(sql).get(...bindings) as Record<string, T> | undefined;
          if (column !== undefined) return row?.[column] ?? null;
          return (row as T | undefined) ?? null;
        },
        async all<T>() {
          return result(sqlite.prepare(sql).all(...bindings) as T[]);
        },
        async run<T>() {
          const output = sqlite.prepare(sql).run(...bindings);
          return result<T>([], Number(output.changes));
        },
        async raw<T>() {
          return sqlite
            .prepare(sql)
            .all(...bindings)
            .map((row) => Object.values(row)) as T[];
        },
      };
      return statement;
    },
    async batch<T>(statements: D1PreparedStatement[]) {
      return Promise.all(statements.map((statement) => statement.all<T>()));
    },
  } as unknown as D1Database;
}

function result<T>(results: T[], changes = 0) {
  return {
    success: true,
    results,
    meta: {
      changes,
      changed_db: changes > 0,
      duration: 0,
      last_row_id: 0,
      rows_read: results.length,
      rows_written: changes,
      size_after: 0,
    },
  };
}

function api(
  database: D1Database,
  path: string,
  bindings: Record<string, unknown> = {},
): Promise<Response> {
  const accessTeamDomain = `https://team.${["cloudflareaccess", "com"].join(".")}`;
  return handleAppRequest(
    new Request(`https://dashboard.example.invalid${path}`, {
      headers: { "cf-access-jwt-assertion": "verified-by-test-double" },
    }),
    {
      ACCESS_TEAM_DOMAIN: accessTeamDomain,
      ACCESS_POLICY_AUD: "a".repeat(32),
      ACCESS_ADMIN_IDENTITIES: "operator@example.invalid",
      ALERT_CHANNEL_APPROVED_HOSTS: "[]",
      APPLICATION_BASE_URL: "https://dashboard.example.invalid",
      AUTHENTICATED_API_RATE_LIMITER: {
        getByName: vi.fn(() => ({
          admit: vi.fn(() => Promise.resolve({ admitted: true, retryAfterSeconds: 0 })),
        })),
      },
      DEFAULT_TENANT_ID: "default",
      REPORTING_DOMAIN: "reports.example.invalid",
      WEBHOOK_SIGNING_SECRET: "synthetic-signing-secret",
      DB: database,
      ...bindings,
    },
    {
      verifyToken: () =>
        Promise.resolve({
          aud: "a".repeat(32),
          iss: accessTeamDomain,
          exp: Math.floor(Date.now() / 1_000) + 60,
          email: "operator@example.invalid",
          sub: "operator",
        }),
    },
  );
}
