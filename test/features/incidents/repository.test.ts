import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { describe, expect, it } from "vitest";

import type { TenantDatabase, TenantStatement } from "../../../src/data/tenant";
import {
  buildEvidencePack,
  buildTakedownLetter,
  createD1IncidentRepository,
} from "../../../src/features/incidents";
import { loadMigrations } from "../../support/migrated-database";

describe("spoof incident repository", () => {
  it("annotates authorized and forwarder entities without trusting a provider name or another tenant", async () => {
    const fixture = databaseFixture();
    try {
      for (const tenant of ["tenant-a", "tenant-b"]) {
        fixture.sqlite
          .prepare(`INSERT INTO source_entity
          (tenant_id, entity_key, name, attribution, weak) VALUES (?, 'catalogue:synthetic', 'Synthetic sending service', 'catalogue', 0)`)
          .run(tenant);
        fixture.sqlite
          .prepare(`INSERT INTO source_entity_address
          (tenant_id, source_ip, entity_key) VALUES (?, '192.0.2.10', 'catalogue:synthetic')`)
          .run(tenant);
      }
      // Incident lookup must not inherit the Sources inventory's 100-entity cap.
      for (let index = 1; index <= 110; index += 1) {
        const ip = `198.51.100.${index}`;
        const key = `address:${ip}`;
        fixture.sqlite
          .prepare(
            `INSERT INTO source (tenant_id, ip, first_seen, last_seen) VALUES ('tenant-a', ?, '2026-08-23T00:00:00.000Z', '2026-08-24T00:00:00.000Z')`,
          )
          .run(ip);
        fixture.sqlite
          .prepare(
            `INSERT INTO source_entity (tenant_id, entity_key, name, attribution, weak) VALUES ('tenant-a', ?, 'A synthetic filler', 'unresolved', 0)`,
          )
          .run(key);
        fixture.sqlite
          .prepare(
            `INSERT INTO source_entity_address (tenant_id, source_ip, entity_key) VALUES ('tenant-a', ?, ?)`,
          )
          .run(ip, key);
      }
      fixture.sqlite
        .prepare(`INSERT INTO source_entity_decision
        (tenant_id, entity_key, decision) VALUES ('tenant-a', 'catalogue:synthetic', 'authorized')`)
        .run();
      let sequence = 0;
      const repository = createD1IncidentRepository(
        fixture.database,
        () => `generated-${++sequence}`,
      );
      const own = await repository.cluster(
        observation("tenant-a", "own", "2026-08-24T00:00:00.000Z"),
      );
      expect(fixture.queries.some((sql) => sql.includes("JOIN dmarc_row"))).toBe(false);
      expect(own).toMatchObject({
        sourceEntity: { name: "Synthetic sending service", decision: "authorized" },
      });
      expect(buildEvidencePack(own, "2026-08-24T04:00:00.000Z")).toMatchObject({
        incident: { sourceEntity: { decision: "authorized" } },
      });
      expect(buildTakedownLetter(own, null, "2026-08-24T04:00:00.000Z").body).toContain(
        "authentication failures alone do not establish spoofing",
      );
      expect((await repository.list("tenant-a")).incidents).toEqual([
        expect.objectContaining({
          sourceEntity: expect.objectContaining({ decision: "authorized" }),
        }),
      ]);
      const unknown = await repository.cluster(
        observation("tenant-b", "unknown", "2026-08-24T00:00:00.000Z"),
      );
      expect(unknown.status).toBe("open");
      expect(unknown).toMatchObject({ sourceEntity: { decision: "uncategorized" } });
      fixture.sqlite
        .prepare(
          `UPDATE source_entity_decision SET decision = 'forwarder' WHERE tenant_id = 'tenant-a'`,
        )
        .run();
      expect(await repository.get("tenant-a", own.incidentId)).toMatchObject({
        sourceEntity: { decision: "forwarder" },
      });
      expect(await repository.get("tenant-b", unknown.incidentId)).toMatchObject({
        sourceEntity: { decision: "uncategorized" },
      });
      fixture.sqlite
        .prepare(
          `UPDATE source_entity SET attribution = 'asn-weak', weak = 1 WHERE tenant_id = 'tenant-b'`,
        )
        .run();
      expect(await repository.get("tenant-b", unknown.incidentId)).toMatchObject({
        status: "open",
        sourceEntity: { decision: "uncategorized" },
      });
      for (let index = 1; index <= 110; index += 1) {
        fixture.sqlite
          .prepare(`INSERT INTO spoof_incident
          (tenant_id, incident_id, source_ip, source_network, status, opened_at, last_observed_at, updated_at, updated_by)
          VALUES ('tenant-a', ?, ?, '198.51.100.0/24', 'open', '2026-08-24T00:00:00.000Z', '2026-08-24T00:00:00.000Z', '2026-08-24T00:00:00.000Z', 'processor')`)
          .run(`filler-${index}`, `198.51.100.${index}`);
      }
      const { incidents: listed } = await repository.list("tenant-a");
      expect(listed).toHaveLength(111);
      expect(
        listed.find(({ incidentId }) => incidentId === own.incidentId)?.sourceEntity?.decision,
      ).toBe("forwarder");
      expect(
        listed.filter(({ sourceEntity }) => sourceEntity?.decision === "uncategorized"),
      ).toHaveLength(110);
      for (const sql of fixture.queries.filter((sql) => sql.includes("FROM source_entity_address")))
        expect(sql.match(/\?/g)?.length).toBeLessThanOrEqual(99);
    } finally {
      fixture.sqlite.close();
    }
  });
  it("creates the parent source row when clustering a first-seen IP with foreign keys enforced", async () => {
    const fixture = databaseFixture();
    try {
      fixture.sqlite.exec("PRAGMA foreign_keys = ON;");
      let sequence = 0;
      const repository = createD1IncidentRepository(
        fixture.database,
        () => `generated-${++sequence}`,
      );
      const firstSeenIp = "203.0.113.42";
      const opened = await repository.cluster({
        ...observation("tenant-a", "first-seen-ip", "2026-08-24T00:00:00.000Z"),
        sourceIp: firstSeenIp,
        sourceNetwork: "203.0.113.0/24",
      });
      expect(opened).toMatchObject({
        sourceIp: firstSeenIp,
        status: "open",
        totalVolume: 7,
        observationCount: 1,
      });
      const sourceRow = fixture.sqlite
        .prepare("SELECT ip, first_seen, last_seen FROM source WHERE tenant_id = ? AND ip = ?")
        .get("tenant-a", firstSeenIp);
      expect(sourceRow).toEqual({
        ip: firstSeenIp,
        first_seen: "2026-08-24T00:00:00.000Z",
        last_seen: "2026-08-24T00:00:00.000Z",
      });
    } finally {
      fixture.sqlite.close();
    }
  });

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

      expect(opened.sourceEntity).toBeNull();
      expect(retried.incidentId).toBe(opened.incidentId);
      expect(clustered.incidentId).toBe(opened.incidentId);
      expect(clustered).toMatchObject({ totalVolume: 14, observationCount: 2 });
      expect(separated.incidentId).not.toBe(opened.incidentId);
      expect((await repository.list("tenant-a")).incidents).toHaveLength(2);
    } finally {
      fixture.sqlite.close();
    }
  });

  it("records a many-row report in bounded queries without duplicating evidence on retry", async () => {
    const fixture = databaseFixture();
    try {
      let batches = 0;
      const repository = createD1IncidentRepository({
        ...fixture.database,
        async batch(statements) {
          batches++;
          const results = [];
          for (const statement of statements) results.push(await statement.run());
          return results;
        },
      });
      const report = Array.from({ length: 70 }, (_, i) => ({
        ...observation("tenant-a", `1:${i}`, "2026-08-24T00:00:00.000Z"),
        sourceIp: `192.0.2.${(i % 10) + 1}`,
      }));
      for (let attempt = 0; attempt < 2; attempt++) {
        await repository.recordReport(report);
      }
      expect(
        fixture.sqlite
          .prepare(`SELECT COUNT(*) AS incidents,
        (SELECT COUNT(*) FROM spoof_incident_evidence) AS observations,
        (SELECT COUNT(*) FROM spoof_incident_timeline) AS events FROM spoof_incident`)
          .get(),
      ).toEqual({ incidents: 10, observations: 70, events: 80 });
      expect(fixture.queries.length).toBeLessThan(40);
      expect(batches).toBeGreaterThan(0);
      expect(batches).toBeLessThanOrEqual(6);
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

  it("returns the latest 500 timeline entries chronologically after an operator update", async () => {
    const fixture = databaseFixture();
    try {
      let sequence = 0;
      const repository = createD1IncidentRepository(fixture.database, () => String(++sequence));
      const incident = await repository.cluster(
        observation("tenant-a", "first", "2026-08-24T00:00:00.000Z"),
      );
      fixture.sqlite
        .prepare(`WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<500)
        INSERT INTO spoof_incident_timeline SELECT 'tenant-a',?,printf('event-%03d',n),'observation','2026-08-24T01:00:00.000Z','processor','observed' FROM ids`)
        .run(incident.incidentId);
      const updated = await repository.update(
        "tenant-a",
        incident.incidentId,
        { note: "Latest note" },
        "operator",
        "2026-08-24T02:00:00.000Z",
      );
      for (const result of [updated, await repository.get("tenant-a", incident.incidentId)]) {
        expect(result?.timeline).toHaveLength(500);
        expect(result?.timeline.at(-1)).toMatchObject({ kind: "note", detail: "Latest note" });
        expect(result?.timeline[0]?.eventId).toBe("event-002");
        expect(result?.timeline.at(-2)?.eventId).toBe("event-500");
      }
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

  it("caps oversized observation volumes on cluster so repeated observations stay within safe totals", async () => {
    const fixture = databaseFixture();
    try {
      let sequence = 0;
      const repository = createD1IncidentRepository(
        fixture.database,
        () => `generated-${++sequence}`,
      );
      await repository.cluster({
        ...observation("tenant-a", "unrelated", "2026-08-24T00:00:00.000Z"),
        sourceIp: "198.51.100.20",
        sourceNetwork: "198.51.100.0/24",
        volume: 7,
      });
      const first = await repository.cluster({
        ...observation("tenant-a", "oversized-1", "2026-08-24T00:00:00.000Z"),
        volume: Number.MAX_SAFE_INTEGER,
      });
      const second = await repository.cluster({
        ...observation("tenant-a", "oversized-2", "2026-08-24T01:00:00.000Z"),
        volume: Number.MAX_SAFE_INTEGER,
      });

      expect(first.totalVolume).toBe(1_000_000_000);
      expect(second.incidentId).toBe(first.incidentId);
      expect(second.totalVolume).toBe(2_000_000_000);
      expect(second.evidence.map((entry) => entry.volume)).toEqual([1_000_000_000, 1_000_000_000]);
      const { incidents: listed } = await repository.list("tenant-a");
      expect(listed).toHaveLength(2);
      expect(listed.find((item) => item.incidentId === first.incidentId)?.totalVolume).toBe(
        2_000_000_000,
      );
    } finally {
      fixture.sqlite.close();
    }
  });

  it("saturates oversized stored volumes on read in list, get, and artifact aggregates", async () => {
    const fixture = databaseFixture();
    try {
      fixture.sqlite
        .prepare(
          `INSERT INTO source (tenant_id, ip, first_seen, last_seen)
           VALUES ('tenant-a', '198.51.100.10', '2026-08-23T00:00:00.000Z', '2026-08-24T00:00:00.000Z'),
                  ('tenant-a', '203.0.113.10', '2026-08-23T00:00:00.000Z', '2026-08-24T00:00:00.000Z')`,
        )
        .run();
      const insertIncident = fixture.sqlite.prepare(
        `INSERT INTO spoof_incident (
           tenant_id, incident_id, source_ip, source_network, status,
           opened_at, last_observed_at, updated_at, updated_by
         ) VALUES ('tenant-a', ?, ?, ?, 'open', '2026-08-24T00:00:00.000Z', ?, '2026-08-24T00:00:00.000Z', 'processor')`,
      );
      insertIncident.run(
        "inc-safe-overflow",
        "192.0.2.10",
        "192.0.2.0/24",
        "2026-08-24T03:00:00.000Z",
      );
      insertIncident.run(
        "inc-int64-overflow",
        "198.51.100.10",
        "198.51.100.0/24",
        "2026-08-24T02:00:00.000Z",
      );
      insertIncident.run(
        "inc-normal",
        "203.0.113.10",
        "203.0.113.0/24",
        "2026-08-24T01:00:00.000Z",
      );

      const insertEvidence = fixture.sqlite.prepare(
        `INSERT INTO spoof_incident_evidence (
           tenant_id, incident_id, observation_key, report_id, source_ip, source_network,
           observed_at, volume, verdict, verdict_quality, policy_domain, recipient_domain,
           reporter_org, report_period_start, report_period_end
         ) VALUES (
           'tenant-a', ?, ?, 1, ?, ?, '2026-08-24T00:00:00.000Z', ?, 'dkim-fail-spf-fail',
           'observed', 'policy.example.invalid', NULL, 'Synthetic reporter',
           '2026-08-23T00:00:00.000Z', '2026-08-24T00:00:00.000Z'
         )`,
      );
      insertEvidence.run(
        "inc-safe-overflow",
        "safe-1",
        "192.0.2.10",
        "192.0.2.0/24",
        Number.MAX_SAFE_INTEGER,
      );
      insertEvidence.run(
        "inc-safe-overflow",
        "safe-2",
        "192.0.2.10",
        "192.0.2.0/24",
        Number.MAX_SAFE_INTEGER,
      );
      // Add 499 more rows so get(..., "artifact") exercises incidentAggregates SQL summing.
      fixture.sqlite
        .prepare(
          `WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM ids WHERE n < 499)
           INSERT INTO spoof_incident_evidence (
             tenant_id, incident_id, observation_key, report_id, source_ip, source_network,
             observed_at, volume, verdict, verdict_quality, policy_domain, recipient_domain,
             reporter_org, report_period_start, report_period_end
           )
           SELECT 'tenant-a', 'inc-safe-overflow', printf('safe-fill-%03d', n), 1,
             '192.0.2.10', '192.0.2.0/24', '2026-08-24T00:00:00.000Z', 1, 'dkim-fail-spf-fail',
             'observed', 'policy.example.invalid', NULL, 'Synthetic reporter',
             '2026-08-23T00:00:00.000Z', '2026-08-24T00:00:00.000Z'
           FROM ids`,
        )
        .run();
      // Insert SQLite int64 max values directly to exercise SQL int64 overflow protection.
      fixture.sqlite.exec(
        `INSERT INTO spoof_incident_evidence (
           tenant_id, incident_id, observation_key, report_id, source_ip, source_network,
           observed_at, volume, verdict, verdict_quality, policy_domain, recipient_domain,
           reporter_org, report_period_start, report_period_end
         ) VALUES
         ('tenant-a', 'inc-int64-overflow', 'int64-1', 1, '198.51.100.10', '198.51.100.0/24',
          '2026-08-24T00:00:00.000Z', 9223372036854775807, 'dkim-fail-spf-fail', 'observed',
          'policy.example.invalid', NULL, 'Synthetic reporter',
          '2026-08-23T00:00:00.000Z', '2026-08-24T00:00:00.000Z'),
         ('tenant-a', 'inc-int64-overflow', 'int64-2', 1, '198.51.100.10', '198.51.100.0/24',
          '2026-08-24T00:00:00.000Z', 9223372036854775807, 'dkim-fail-spf-fail', 'observed',
          'policy.example.invalid', NULL, 'Synthetic reporter',
          '2026-08-23T00:00:00.000Z', '2026-08-24T00:00:00.000Z')`,
      );
      insertEvidence.run("inc-normal", "norm-1", "203.0.113.10", "203.0.113.0/24", 7);

      const repository = createD1IncidentRepository(fixture.database);
      const { incidents: listed } = await repository.list("tenant-a");
      expect(listed.map((item) => [item.incidentId, item.totalVolume])).toEqual([
        ["inc-safe-overflow", Number.MAX_SAFE_INTEGER],
        ["inc-int64-overflow", Number.MAX_SAFE_INTEGER],
        ["inc-normal", 7],
      ]);

      const int64Detail = await repository.get("tenant-a", "inc-int64-overflow");
      expect(int64Detail?.totalVolume).toBe(Number.MAX_SAFE_INTEGER);
      expect(int64Detail?.evidence.map((entry) => entry.volume)).toEqual([
        Number.MAX_SAFE_INTEGER,
        Number.MAX_SAFE_INTEGER,
      ]);

      const artifactDetail = await repository.get("tenant-a", "inc-safe-overflow", "artifact");
      expect(artifactDetail?.totalVolume).toBe(Number.MAX_SAFE_INTEGER);
      expect(artifactDetail?.aggregates?.verdicts).toEqual([
        {
          verdict: "dkim-fail-spf-fail",
          quality: "observed",
          volume: Number.MAX_SAFE_INTEGER,
        },
      ]);
    } finally {
      fixture.sqlite.close();
    }
  });

  it("isolates a malformed incident row in list while still rejecting cross-tenant rows", async () => {
    const validRow = {
      tenant_id: "tenant-a",
      incident_id: "inc-valid",
      source_ip: "192.0.2.10",
      source_network: "192.0.2.0/24",
      status: "open",
      opened_at: "2026-08-24T00:00:00.000Z",
      last_observed_at: "2026-08-24T00:00:00.000Z",
      resolution: null,
      total_volume: 7,
      observation_count: 1,
    };
    const malformedRow = {
      ...validRow,
      incident_id: "inc-malformed",
      status: "corrupted-status",
    };
    const crossTenantRow = {
      ...validRow,
      tenant_id: "tenant-b",
      incident_id: "inc-other-tenant",
    };

    const databaseWithRows = (rows: readonly unknown[]): TenantDatabase => ({
      prepare(sql: string): TenantStatement {
        return {
          bind() {
            return this;
          },
          first: async () => null,
          run: async () => undefined,
          all: async () => ({
            results: sql.includes("FROM recent_incidents") ? [...rows] : [],
          }),
        };
      },
    });

    const isolated = createD1IncidentRepository(databaseWithRows([malformedRow, validRow]));
    const { incidents: listed } = await isolated.list("tenant-a");
    expect(listed.map((item) => item.incidentId)).toEqual(["inc-valid"]);

    const crossed = createD1IncidentRepository(databaseWithRows([crossTenantRow, validRow]));
    await expect(crossed.list("tenant-a")).rejects.toThrow("Tenant mismatch in incident row.");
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
  loadMigrations(sqlite);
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
  const queries: string[] = [];
  return { sqlite, queries, database: asyncDatabase(sqlite, queries) };
}

function asyncDatabase(sqlite: DatabaseSync, queries: string[]): TenantDatabase {
  return {
    prepare(sql: string): TenantStatement {
      queries.push(sql);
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
