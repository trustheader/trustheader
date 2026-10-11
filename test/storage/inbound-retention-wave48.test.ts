import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { describe, expect, it } from "vitest";

import {
  createD1InboundEvidenceRetentionDatabase,
  DEFAULT_INBOUND_EVIDENCE_RETENTION_DAYS,
  MAX_INBOUND_EVIDENCE_RETENTION_TARGETS_PER_RUN,
  runInboundEvidenceRetention,
} from "../../src/storage/inbound-retention";

const repositoryRoot = join(import.meta.dirname, "..", "..");
const migrationsDirectory = join(repositoryRoot, "migrations");
const retentionNow = new Date("2026-09-07T12:00:00.000Z");
const retentionDays = 30;
const cutoffAt = "2026-08-08T12:00:00.000Z";

describe("inbound evidence retention", () => {
  it("uses timestamp instants and retains only identity derived from remaining evidence", async () => {
    const sqlite = database();
    try {
      await seedTenant(sqlite, "tenant-offset");
      await seedCorrespondentWithEvidence(sqlite, {
        tenantId: "tenant-offset",
        domain: "offset.invalid",
        evidenceId: "old",
        receivedAt: "2026-08-07T12:00:00.000Z",
      });
      sqlite
        .prepare("UPDATE correspondent SET envelope_sender_hmac = ?, header_from_hmac = ?")
        .run("a".repeat(64), "a".repeat(64));
      sqlite
        .prepare(
          `INSERT INTO inbound_evidence (tenant_id,evidence_id,correspondent_sender_domain,received_at,classification,dimensions_json,verdicts_json,verdict_provenance,envelope_sender_hmac,header_from_hmac,display_name_mismatch,first_contact) VALUES ('tenant-offset','remaining','offset.invalid','2026-08-08T11:30:00-01:00','dual-delivery','{}','[]','unverified-channel',?,?,'unassessable',0)`,
        )
        .run("b".repeat(64), "b".repeat(64));
      const result = await runInboundEvidenceRetention({
        database: createD1InboundEvidenceRetentionDatabase(d1Database(sqlite)),
        now: retentionNow,
      });
      expect(result.deleted).toBe(1);
      expect(
        sqlite
          .prepare(
            "SELECT observed_count, envelope_sender_hmac, header_from_hmac FROM correspondent",
          )
          .get(),
      ).toEqual({
        observed_count: 1,
        envelope_sender_hmac: "b".repeat(64),
        header_from_hmac: "b".repeat(64),
      });
    } finally {
      sqlite.close();
    }
  });
  it("measures actual D1 deletes, continues across bounded invocations, and preserves the cutoff", async () => {
    const sqlite = database();
    try {
      const tenantId = "tenant-retention";
      await seedTenant(sqlite, tenantId);
      for (let index = 0; index <= MAX_INBOUND_EVIDENCE_RETENTION_TARGETS_PER_RUN; index += 1) {
        await seedCorrespondentWithEvidence(sqlite, {
          tenantId,
          domain: `expired-${String(index)}.invalid`,
          evidenceId: `expired-${String(index)}`,
          receivedAt: "2026-08-08T11:59:59.999Z",
        });
      }
      await seedCorrespondentWithEvidence(sqlite, {
        tenantId,
        domain: "cutoff.invalid",
        evidenceId: "at-cutoff",
        receivedAt: cutoffAt,
      });

      const store = createD1InboundEvidenceRetentionDatabase(d1Database(sqlite));
      await expect(
        runInboundEvidenceRetention({ database: store, now: retentionNow, retentionDays }),
      ).resolves.toEqual({
        retentionDays,
        eligibleBefore: MAX_INBOUND_EVIDENCE_RETENTION_TARGETS_PER_RUN + 1,
        oldestEligibleAt: "2026-08-08T11:59:59.999Z",
        deleted: MAX_INBOUND_EVIDENCE_RETENTION_TARGETS_PER_RUN,
        correspondentsUpdated: 0,
        correspondentsDeleted: MAX_INBOUND_EVIDENCE_RETENTION_TARGETS_PER_RUN,
        eligibleAfter: 1,
        oldestRemainingAt: "2026-08-08T11:59:59.999Z",
        hasMore: true,
      });
      expect(count(sqlite, "inbound_evidence")).toBe(2);
      expect(count(sqlite, "correspondent")).toBe(2);

      await expect(
        runInboundEvidenceRetention({ database: store, now: retentionNow, retentionDays }),
      ).resolves.toEqual({
        retentionDays,
        eligibleBefore: 1,
        oldestEligibleAt: "2026-08-08T11:59:59.999Z",
        deleted: 1,
        correspondentsUpdated: 0,
        correspondentsDeleted: 1,
        eligibleAfter: 0,
        oldestRemainingAt: null,
        hasMore: false,
      });
      expect(count(sqlite, "inbound_evidence")).toBe(1);
      expect(count(sqlite, "correspondent")).toBe(1);
    } finally {
      sqlite.close();
    }
  });

  it("is idempotent and cascades an empty correspondent's dependent evidence", async () => {
    const sqlite = database();
    try {
      const tenantId = "tenant-cascade";
      const domain = "cascade.invalid";
      await seedTenant(sqlite, tenantId);
      await seedCorrespondentWithEvidence(sqlite, {
        tenantId,
        domain,
        evidenceId: "expired-cascade",
        receivedAt: "2026-08-01T00:00:00.000Z",
      });
      sqlite
        .prepare(
          `INSERT INTO correspondent_posture (
            tenant_id, correspondent_domain, assessed_at, dmarc_record_validity,
            dmarc_policy_strength, mta_sts_state, score, previous_score, regression_detected
          ) VALUES (?, ?, ?, 'valid', 'reject', 'enforced', 100, NULL, 0)`,
        )
        .run(tenantId, domain, "2026-08-01T00:00:00.000Z");

      await seedTenant(sqlite, "tenant-isolated");
      await seedCorrespondentWithEvidence(sqlite, {
        tenantId: "tenant-isolated",
        domain,
        evidenceId: "expired-cascade",
        receivedAt: retentionNow.toISOString(),
      });
      const d1 = d1Database(sqlite);
      const store = createD1InboundEvidenceRetentionDatabase(d1);
      const batch = d1.batch.bind(d1);
      const observed: number[] = [];
      d1.batch = async <T = unknown>(statements: D1PreparedStatement[]) => {
        const results = await batch<T>(statements);
        observed.push(...results.map((result) => result.meta.changes));
        return results;
      };
      await expect(
        runInboundEvidenceRetention({ database: store, now: retentionNow, retentionDays }),
      ).resolves.toMatchObject({ deleted: 1, correspondentsDeleted: 1, eligibleAfter: 0 });
      expect(observed).toEqual([1, 0, 2]);
      expect(count(sqlite, "correspondent")).toBe(1);
      expect(count(sqlite, "inbound_evidence")).toBe(1);
      expect(sqlite.prepare("SELECT tenant_id FROM correspondent").get()?.tenant_id).toBe(
        "tenant-isolated",
      );
      expect(count(sqlite, "correspondent_posture")).toBe(0);

      await expect(
        runInboundEvidenceRetention({ database: store, now: retentionNow, retentionDays }),
      ).resolves.toMatchObject({ deleted: 0, correspondentsDeleted: 0, eligibleBefore: 0 });
    } finally {
      sqlite.close();
    }
  });

  it("recomputes a touched correspondent from evidence that arrives after selection", async () => {
    const sqlite = database();
    try {
      const tenantId = "tenant-arrival";
      const domain = "arrival.invalid";
      await seedTenant(sqlite, tenantId);
      await seedCorrespondentWithEvidence(sqlite, {
        tenantId,
        domain,
        evidenceId: "expired-before-arrival",
        receivedAt: "2026-08-01T00:00:00.000Z",
      });
      const databaseWithArrival = d1Database(sqlite, () => {
        sqlite
          .prepare(
            `INSERT INTO inbound_evidence (
              tenant_id, evidence_id, correspondent_sender_domain, received_at,
              classification, dimensions_json, verdicts_json, verdict_provenance,
              display_name_mismatch, first_contact
            ) VALUES (?, ?, ?, ?, 'dual-delivery', '{}', '[]', 'unverified-channel', 'unassessable', 0)`,
          )
          .run(tenantId, "arrived-after-selection", domain, "2026-09-07T11:59:59.999Z");
        sqlite
          .prepare(
            "UPDATE correspondent SET observed_count = 2, last_seen_at = ? WHERE tenant_id = ? AND sender_domain = ?",
          )
          .run("2026-09-07T11:59:59.999Z", tenantId, domain);
      });

      await expect(
        runInboundEvidenceRetention({
          database: createD1InboundEvidenceRetentionDatabase(databaseWithArrival),
          now: retentionNow,
          retentionDays,
        }),
      ).resolves.toMatchObject({
        deleted: 1,
        correspondentsUpdated: 1,
        correspondentsDeleted: 0,
        eligibleAfter: 0,
      });
      expect(
        sqlite
          .prepare(
            `SELECT observed_count, first_seen_at, last_seen_at
             FROM correspondent WHERE tenant_id = ? AND sender_domain = ?`,
          )
          .get(tenantId, domain),
      ).toEqual({
        observed_count: 1,
        first_seen_at: "2026-09-07T11:59:59.999Z",
        last_seen_at: "2026-09-07T11:59:59.999Z",
      });
    } finally {
      sqlite.close();
    }
  });

  it("rejects per-parent overcounts even when the page total is within its bound", async () => {
    const sqlite = database();
    try {
      await seedTenant(sqlite, "tenant-counts");
      for (const evidenceId of ["a", "b"]) {
        await seedCorrespondentWithEvidence(sqlite, {
          tenantId: "tenant-counts",
          domain: `${evidenceId}.invalid`,
          evidenceId,
          receivedAt: "2026-08-01T00:00:00.000Z",
        });
      }
      const store = createD1InboundEvidenceRetentionDatabase(d1Database(sqlite));
      await expect(
        runInboundEvidenceRetention({
          database: {
            all: store.all,
            batch: async () => [
              { changes: 2 },
              { changes: 0 },
              { changes: 0 },
              { changes: 0 },
              { changes: 0 },
              { changes: 0 },
            ],
          },
          now: retentionNow,
        }),
      ).rejects.toThrow("evidence mutation result is invalid");
    } finally {
      sqlite.close();
    }
  });

  it("defaults the inbound evidence window independently of an omitted configuration binding", async () => {
    const sqlite = database();
    try {
      const store = createD1InboundEvidenceRetentionDatabase(d1Database(sqlite));
      await expect(
        runInboundEvidenceRetention({ database: store, now: retentionNow }),
      ).resolves.toMatchObject({
        retentionDays: DEFAULT_INBOUND_EVIDENCE_RETENTION_DAYS,
        deleted: 0,
        eligibleBefore: 0,
      });
      await expect(
        runInboundEvidenceRetention({
          database: store,
          now: retentionNow,
          retentionDays: "invalid",
        }),
      ).resolves.toMatchObject({ retentionDays: 30, deleted: 0 });
    } finally {
      sqlite.close();
    }
  });

  it("uses the applied oldest-first retention index without sorting the table", () => {
    const sqlite = database();
    try {
      const plan = sqlite
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT tenant_id, evidence_id, correspondent_sender_domain, received_at
           FROM inbound_evidence
           WHERE julianday(received_at) < julianday(?)
           ORDER BY julianday(received_at), tenant_id, evidence_id
           LIMIT ?`,
        )
        .all(cutoffAt, MAX_INBOUND_EVIDENCE_RETENTION_TARGETS_PER_RUN + 1)
        .map((row) => String(row.detail));
      expect(plan).toContain(
        "SEARCH inbound_evidence USING INDEX inbound_evidence_by_received_tenant_evidence (<expr><?)",
      );
      expect(plan).not.toContain("USE TEMP B-TREE FOR ORDER BY");
      const recountPlan = sqlite
        .prepare(
          "EXPLAIN QUERY PLAN SELECT COUNT(*) FROM inbound_evidence WHERE tenant_id = ? AND correspondent_sender_domain = ?",
        )
        .all("tenant", "synthetic.invalid")
        .map((row) => String(row.detail));
      expect(
        recountPlan.some((detail) =>
          detail.includes("USING COVERING INDEX inbound_evidence_by_correspondent_received"),
        ),
      ).toBe(true);
    } finally {
      sqlite.close();
    }
  });
});

function database(): DatabaseSync {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON");
  for (const migration of readdirSync(migrationsDirectory)
    .filter((name) => name.endsWith(".sql"))
    .sort()) {
    sqlite.exec(readFileSync(join(migrationsDirectory, migration), "utf8"));
  }
  return sqlite;
}

async function seedTenant(sqlite: DatabaseSync, tenantId: string): Promise<void> {
  sqlite
    .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
    .run(tenantId, "Synthetic tenant", "2026-01-01T00:00:00.000Z");
}

async function seedCorrespondentWithEvidence(
  sqlite: DatabaseSync,
  input: {
    readonly tenantId: string;
    readonly domain: string;
    readonly evidenceId: string;
    readonly receivedAt: string;
  },
): Promise<void> {
  sqlite
    .prepare(
      `INSERT INTO correspondent (
        tenant_id, sender_domain, first_seen_at, last_seen_at, observed_count
      ) VALUES (?, ?, ?, ?, 1)`,
    )
    .run(input.tenantId, input.domain, input.receivedAt, input.receivedAt);
  sqlite
    .prepare(
      `INSERT INTO inbound_evidence (
        tenant_id, evidence_id, correspondent_sender_domain, received_at,
        classification, dimensions_json, verdicts_json, verdict_provenance,
        display_name_mismatch, first_contact
      ) VALUES (?, ?, ?, ?, 'dual-delivery', '{}', '[]', 'unverified-channel', 'unassessable', 0)`,
    )
    .run(input.tenantId, input.evidenceId, input.domain, input.receivedAt);
}

function count(
  sqlite: DatabaseSync,
  table: "inbound_evidence" | "correspondent" | "correspondent_posture",
): number {
  return Number(sqlite.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()?.count);
}

function d1Database(sqlite: DatabaseSync, onFirstCandidateSelect?: () => void): D1Database {
  let didInjectArrival = false;
  return {
    prepare(sql: string) {
      let bindings: readonly SQLInputValue[] = [];
      const statement = {
        bind(...values: unknown[]) {
          bindings = values as readonly SQLInputValue[];
          return statement;
        },
        async all<T>() {
          const result = sqlite.prepare(sql).all(...bindings) as T[];
          if (
            !didInjectArrival &&
            sql.includes("FROM inbound_evidence") &&
            sql.includes("LIMIT ?")
          ) {
            didInjectArrival = true;
            onFirstCandidateSelect?.();
          }
          return d1Result(result);
        },
        async run() {
          const before = Number(sqlite.prepare("SELECT total_changes() AS n").get()?.n);
          const results = sqlite.prepare(sql).all(...bindings);
          const changes = Number(sqlite.prepare("SELECT total_changes() AS n").get()?.n) - before;
          return d1Result(results, changes);
        },
      };
      return statement;
    },
    async batch(statements: readonly D1PreparedStatement[]) {
      sqlite.exec("BEGIN");
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.run());
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  } as unknown as D1Database;
}

function d1Result<T>(results: readonly T[], changes = 0) {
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
