import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { describe, expect, it } from "vitest";

import type { TenantDatabase, TenantStatement } from "../../../src/data/tenant";
import {
  buildEvidencePack,
  buildTakedownLetter,
  createD1IncidentRepository,
} from "../../../src/features/incidents";

describe("spoof incident repository", () => {
  it("clusters an idempotent aggregate observation inside the bounded window and separates a later one", async () => {
    const fixture = databaseFixture();
    try {
      let sequence = 0;
      const repository = createD1IncidentRepository(
        fixture.database,
        () => `generated-${++sequence}`,
      );
      const first = observation("tenant-a", "observation-1", "2026-08-24T00:00:00.000Z");
      const second = observation("tenant-a", "observation-2", "2026-08-24T12:00:00.000Z");
      const later = observation("tenant-a", "observation-3", "2026-08-26T00:00:00.000Z");

      const opened = await repository.cluster(first);
      const retried = await repository.cluster(first);
      const clustered = await repository.cluster(second);
      const separated = await repository.cluster(later);

      expect(retried.incidentId).toBe(opened.incidentId);
      expect(clustered.incidentId).toBe(opened.incidentId);
      expect(clustered).toMatchObject({ totalVolume: 14, observationCount: 2 });
      expect(separated.incidentId).not.toBe(opened.incidentId);
      expect(await repository.list("tenant-a")).toHaveLength(2);
    } finally {
      fixture.sqlite.close();
    }
  });

  it("keeps reads and operator updates tenant isolated", async () => {
    const fixture = databaseFixture();
    try {
      let sequence = 0;
      const repository = createD1IncidentRepository(fixture.database, () =>
        sequence++ === 0 ? "incident-a" : `event-${sequence}`,
      );
      await repository.cluster(
        observation("tenant-a", "observation-a", "2026-08-24T00:00:00.000Z"),
      );
      expect(await repository.get("tenant-b", "incident-a")).toBeNull();
      expect(
        await repository.update(
          "tenant-b",
          "incident-a",
          { status: "resolved" },
          "operator",
          "2026-08-24T03:00:00.000Z",
        ),
      ).toBeNull();
      const updated = await repository.update(
        "tenant-a",
        "incident-a",
        { status: "investigating", note: "Escalated for review." },
        "operator",
        "2026-08-24T03:00:00.000Z",
      );
      expect(updated?.status).toBe("investigating");
      expect(updated?.timeline.map((entry) => entry.kind)).toEqual([
        "opened",
        "observation",
        "status",
        "note",
      ]);
    } finally {
      fixture.sqlite.close();
    }
  });

  it("generates aggregate-only artifacts with explicit provenance, quality and review-only state", async () => {
    const fixture = databaseFixture();
    try {
      let sequence = 0;
      const repository = createD1IncidentRepository(fixture.database, () =>
        sequence++ === 0 ? "incident-a" : `event-${sequence}`,
      );
      const incident = await repository.cluster(
        observation("tenant-a", "observation-a", "2026-08-24T00:00:00.000Z"),
      );
      const pack = buildEvidencePack(incident, "2026-08-24T04:00:00.000Z");
      const letter = buildTakedownLetter(incident, null, "2026-08-24T04:00:00.000Z");
      expect(pack).toMatchObject({
        totalVolume: 7,
        verdicts: [{ verdict: "dkim-fail-spf-fail", quality: "observed", volume: 7 }],
        provenance: [expect.objectContaining({ reportId: 1, reporterOrg: "Synthetic reporter" })],
      });
      expect(letter).toMatchObject({ reviewOnly: true, sent: false, abuseContact: null });
      const artifacts = `${JSON.stringify(pack)}\n${letter.body}`.toLowerCase();
      for (const excluded of [
        "message bodies",
        "message subjects",
        "address local parts",
        "unallowlisted headers",
        "raw payload content",
      ])
        expect(artifacts).toContain(excluded);
      expect(artifacts).not.toContain("local-part@example.invalid");
    } finally {
      fixture.sqlite.close();
    }
  });
});

function observation(tenantId: string, observationKey: string, observedAt: string) {
  return {
    tenantId,
    observationKey,
    reportId: tenantId === "tenant-a" ? 1 : 2,
    sourceIp: "192.0.2.10",
    sourceNetwork: "192.0.2.0/24",
    observedAt,
    volume: 7,
    verdict: "dkim-fail-spf-fail",
    verdictQuality: "observed" as const,
    policyDomain: "policy.example.invalid",
    recipientDomain: "recipient.example.invalid",
    reporterOrg: "Synthetic reporter",
    reportPeriodStart: "2026-08-23T00:00:00.000Z",
    reportPeriodEnd: "2026-08-24T00:00:00.000Z",
  };
}

function databaseFixture() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(readFileSync("migrations/0001_initial.sql", "utf8"));
  sqlite.exec(readFileSync("migrations/0038_spoof_incident.sql", "utf8"));
  for (const tenant of ["tenant-a", "tenant-b"])
    sqlite
      .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
      .run(tenant, "Synthetic tenant", "2026-08-24T00:00:00.000Z");
  for (const tenant of ["tenant-a", "tenant-b"])
    sqlite
      .prepare("INSERT INTO source (tenant_id, ip, first_seen, last_seen) VALUES (?, ?, ?, ?)")
      .run(tenant, "192.0.2.10", "2026-08-23T00:00:00.000Z", "2026-08-24T00:00:00.000Z");
  let id = 0;
  for (const tenant of ["tenant-a", "tenant-b"])
    sqlite
      .prepare(
        `INSERT INTO report (id, tenant_id, report_type, reporter_org, reporter_email, external_report_id, policy_domain, period_start, period_end, r2_key, schema_generation, received_at, record_count) VALUES (?, ?, 'dmarc-aggregate', 'Synthetic reporter', 'reports@example.invalid', ?, 'policy.example.invalid', ?, ?, ?, 1, ?, 1)`,
      )
      .run(
        ++id,
        tenant,
        `report-${id}`,
        "2026-08-23T00:00:00.000Z",
        "2026-08-24T00:00:00.000Z",
        `raw/${id}`,
        "2026-08-24T00:00:00.000Z",
      );
  return { sqlite, database: asyncDatabase(sqlite) };
}

function asyncDatabase(sqlite: DatabaseSync): TenantDatabase {
  return {
    prepare(sql: string): TenantStatement {
      let values: unknown[] = [];
      return {
        bind(...bound: unknown[]) {
          values = bound;
          return this;
        },
        async first() {
          return (sqlite.prepare(sql).get(...(values as SQLInputValue[])) as unknown) ?? null;
        },
        async all() {
          return {
            results: sqlite.prepare(sql).all(...(values as SQLInputValue[])) as unknown[],
          };
        },
        async run() {
          return sqlite.prepare(sql).run(...(values as SQLInputValue[]));
        },
      };
    },
  };
}
