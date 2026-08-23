import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { SQLInputValue } from "node:sqlite";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, URL } from "node:url";

import { describe, expect, it } from "vitest";

import type { TenantDatabase, TenantStatement } from "../../src/data/tenant";
import {
  claimPendingAuthenticityReplay,
  createD1ReportAuthenticityOverrideStore,
  finishAuthenticityReplay,
  loadAuthenticityBaseline,
} from "../../src/storage/report-authenticity";
import type { ReportDatabase, SqlCommand } from "../../src/storage/report-writer";

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));

describe("D1 report authenticity overrides", () => {
  it("selects older strong provenance when 30 newer receipt-only rows exist", async () => {
    const fixture = databaseFixture();
    try {
      const insertReport = fixture.sqlite.prepare(`
        INSERT INTO report (
          id, tenant_id, report_type, reporter_email, external_report_id,
          policy_domain, period_start, period_end, r2_key, schema_generation,
          received_at, record_count, authenticity_envelope_from,
          authenticity_provenance_source, authenticity_provenance_observed_at,
          authenticity_source_event_id, authenticity_confidence_score,
          authenticity_flagged, authenticity_excluded_by_default,
          authenticity_effective_disposition
        ) VALUES (?, 'default', 'dmarc-aggregate', 'reports@receiver.example.invalid', ?,
          'example.invalid', ?, ?, ?, 'rfc9990', ?, 1,
          'bounce@receiver.example.invalid',
          CASE WHEN ? IS NULL THEN NULL ELSE 'email-routing-activity' END,
          CASE WHEN ? IS NULL THEN NULL ELSE ? END,
          ?, 50, 0, 0, 'include')
      `);
      const insertRow = fixture.sqlite.prepare(`
        INSERT INTO dmarc_row (
          id, tenant_id, report_id, source_ip, count, disposition,
          dkim_evaluated, spf_evaluated, header_from
        ) VALUES (?, 'default', ?, '192.0.2.1', 1, 'none', 'pass', 'pass', 'example.invalid')
      `);
      const currentTime = Date.parse("2026-08-20T00:00:00.000Z");
      for (let index = 0; index < 32; index += 1) {
        const id = 100 + index;
        const strong = index >= 30;
        const receivedAt = new Date(
          currentTime - (strong ? index - 29 : index + 1) * (strong ? 86_400_000 : 60_000),
        ).toISOString();
        const sourceEventId = strong ? `activity-${String(index - 29)}` : null;
        insertReport.run(
          id,
          strong ? `strong-${String(index - 29)}` : `weak-${String(index + 1)}`,
          1_786_924_800 - index * 86_400,
          1_787_011_200 - index * 86_400,
          `raw/dmarc-aggregate/2026-08-19/baseline-${String(id)}.xml`,
          receivedAt,
          sourceEventId,
          sourceEventId,
          receivedAt,
          sourceEventId,
        );
        insertRow.run(1_000 + index, id);
      }

      const baseline = await loadAuthenticityBaseline(reportDatabase(fixture.sqlite), "default", {
        reportType: "dmarc-aggregate",
        reporterEmail: "reports@receiver.example.invalid",
        externalReportId: "current",
        policyDomain: "example.invalid",
        envelopeFrom: "bounce@receiver.example.invalid",
        periodStart: 1_786_924_800,
        periodEnd: 1_787_011_200,
        receivedAt: "2026-08-20T00:00:00.000Z",
        volume: 1,
        authenticationEvidence: {
          provenance: null,
          senderAuthentication: "unknown",
          spfAligned: null,
          dkimAligned: null,
          reasonCode: "email-routing-receipt-unavailable",
        },
      });

      expect(baseline.map((report) => report.externalReportId)).toEqual(["strong-1", "strong-2"]);
    } finally {
      fixture.sqlite.close();
    }
  });

  it("appends an include decision, effective disposition, and replay outbox atomically", async () => {
    const fixture = databaseFixture();
    try {
      const store = createD1ReportAuthenticityOverrideStore(fixture.database);
      const result = await store.apply(mutation("include"));

      expect(result).toEqual({
        status: "applied",
        replayReference: {
          tenantId: "default",
          r2Key: "raw/dmarc-aggregate/2026-08-20/report.xml",
          reportType: "dmarc-aggregate",
        },
      });
      expect(
        fixture.sqlite
          .prepare(
            `SELECT authenticity_effective_disposition
             FROM report WHERE tenant_id = 'default' AND id = 41`,
          )
          .get(),
      ).toEqual({ authenticity_effective_disposition: "include" });
      expect(
        fixture.sqlite
          .prepare(
            `SELECT decision, actor FROM report_authenticity_override
             WHERE tenant_id = 'default' AND report_id = 41`,
          )
          .all(),
      ).toEqual([{ decision: "include", actor: "operator@example.invalid" }]);
      expect(
        fixture.sqlite
          .prepare(
            `SELECT state, failure_detail FROM report_authenticity_replay
             WHERE tenant_id = 'default' AND report_id = 41`,
          )
          .get(),
      ).toEqual({ state: "pending", failure_detail: null });
    } finally {
      fixture.sqlite.close();
    }
  });

  it("keeps history append-only when clear restores the stored default", async () => {
    const fixture = databaseFixture();
    try {
      const store = createD1ReportAuthenticityOverrideStore(fixture.database);
      await store.apply(mutation("include"));
      await store.apply({
        ...mutation("clear"),
        overrideId: "override-clear",
        reason: "Operator cleared the active authenticity override.",
      });

      expect(
        fixture.sqlite
          .prepare(
            `SELECT decision FROM report_authenticity_override
             WHERE tenant_id = 'default' AND report_id = 41 ORDER BY at, override_id`,
          )
          .all(),
      ).toEqual([{ decision: "include" }, { decision: "clear" }]);
      expect(
        fixture.sqlite
          .prepare(
            `SELECT authenticity_effective_disposition
             FROM report WHERE tenant_id = 'default' AND id = 41`,
          )
          .get(),
      ).toEqual({ authenticity_effective_disposition: "exclude" });
    } finally {
      fixture.sqlite.close();
    }
  });

  it("rebuilds a pending include from applied-schema detail rows and completes it", async () => {
    const fixture = databaseFixture();
    try {
      const store = createD1ReportAuthenticityOverrideStore(fixture.database);
      await store.apply(mutation("include"));
      const reports = reportDatabase(fixture.sqlite);

      const claim = await claimPendingAuthenticityReplay(
        reports,
        "default",
        41,
        "2026-08-20T00:03:00.000Z",
      );
      expect(typeof claim?.claimToken).toBe("string");
      expect(claim?.points).toEqual([
        {
          tenantId: "default",
          reportType: "dmarc-aggregate",
          policyDomain: "example.invalid",
          sourceIp: "192.0.2.41",
          disposition: "reject",
          dkimEvaluated: "pass",
          spfEvaluated: "fail",
          reporterOrg: "",
          providerKey: "",
          messageCount: 41,
        },
      ]);
      const claimedReplay = fixture.sqlite
        .prepare(
          `SELECT state, failure_detail, claim_token FROM report_authenticity_replay
           WHERE tenant_id = 'default' AND report_id = 41`,
        )
        .get();
      expect(claimedReplay).toEqual({
        state: "in-flight",
        failure_detail: null,
        claim_token: claim?.claimToken,
      });
      await finishAuthenticityReplay(reports, "default", 41, {
        state: "completed",
        claimToken: claim?.claimToken ?? "",
        updatedAt: "2026-08-20T00:04:00.000Z",
      });

      expect(
        fixture.sqlite
          .prepare(
            `SELECT state, failure_detail FROM report_authenticity_replay
             WHERE tenant_id = 'default' AND report_id = 41`,
          )
          .get(),
      ).toEqual({ state: "completed", failure_detail: null });
    } finally {
      fixture.sqlite.close();
    }
  });

  it("rearms a failed replay through another include override", async () => {
    const fixture = databaseFixture();
    try {
      const store = createD1ReportAuthenticityOverrideStore(fixture.database);
      await store.apply(mutation("include"));
      const reports = reportDatabase(fixture.sqlite);
      const claim = await claimPendingAuthenticityReplay(
        reports,
        "default",
        41,
        "2026-08-20T00:03:00.000Z",
      );
      await finishAuthenticityReplay(reports, "default", 41, {
        state: "failed",
        claimToken: claim?.claimToken ?? "",
        failureDetail: "One append-only point was written before failure.",
        updatedAt: "2026-08-20T00:04:00.000Z",
      });

      await expect(
        store.apply({
          ...mutation("include"),
          overrideId: "override-include-again",
          at: "2026-08-20T00:05:00.000Z",
        }),
      ).resolves.toMatchObject({
        status: "applied",
        replayReference: {
          tenantId: "default",
          r2Key: "raw/dmarc-aggregate/2026-08-20/report.xml",
        },
      });
      expect(
        fixture.sqlite
          .prepare(
            `SELECT state, failure_detail FROM report_authenticity_replay
             WHERE tenant_id = 'default' AND report_id = 41`,
          )
          .get(),
      ).toEqual({
        state: "pending",
        failure_detail: null,
      });
    } finally {
      fixture.sqlite.close();
    }
  });

  it("does not rearm an in-flight replay through another include override", async () => {
    const fixture = databaseFixture();
    try {
      const store = createD1ReportAuthenticityOverrideStore(fixture.database);
      await store.apply(mutation("include"));
      const reports = reportDatabase(fixture.sqlite);
      const claim = await claimPendingAuthenticityReplay(
        reports,
        "default",
        41,
        "2026-08-20T00:03:00.000Z",
      );

      await expect(
        store.apply({
          ...mutation("include"),
          overrideId: "override-include-in-flight",
          at: "2026-08-20T00:04:00.000Z",
        }),
      ).resolves.toMatchObject({ status: "applied", replayReference: null });
      expect(
        fixture.sqlite
          .prepare(
            `SELECT state, claim_token FROM report_authenticity_replay
             WHERE tenant_id = 'default' AND report_id = 41`,
          )
          .get(),
      ).toEqual({ state: "in-flight", claim_token: claim?.claimToken });
    } finally {
      fixture.sqlite.close();
    }
  });

  it("cancels an in-flight replay when exclusion wins and rejects its finish", async () => {
    const fixture = databaseFixture();
    try {
      const store = createD1ReportAuthenticityOverrideStore(fixture.database);
      await store.apply(mutation("include"));
      const reports = reportDatabase(fixture.sqlite);
      const claim = await claimPendingAuthenticityReplay(
        reports,
        "default",
        41,
        "2026-08-20T00:03:00.000Z",
      );
      await store.apply({
        ...mutation("exclude"),
        overrideId: "override-exclude-in-flight",
        at: "2026-08-20T00:04:00.000Z",
      });

      expect(
        fixture.sqlite
          .prepare(
            `SELECT state, failure_detail, claim_token
             FROM report_authenticity_replay
             WHERE tenant_id = 'default' AND report_id = 41`,
          )
          .get(),
      ).toEqual({
        state: "failed",
        failure_detail: "Replay cancelled by an effective exclusion.",
        claim_token: null,
      });
      await expect(
        finishAuthenticityReplay(reports, "default", 41, {
          state: "completed",
          claimToken: claim?.claimToken ?? "",
          updatedAt: "2026-08-20T00:05:00.000Z",
        }),
      ).rejects.toThrow("claim was lost or cancelled");
    } finally {
      fixture.sqlite.close();
    }
  });

  it("orders same-millisecond decisions by commit order", async () => {
    const fixture = databaseFixture();
    try {
      const store = createD1ReportAuthenticityOverrideStore(fixture.database);
      const at = "2026-08-20T00:02:00.000Z";
      await store.apply({ ...mutation("include"), overrideId: "z-first", at });
      await store.apply({ ...mutation("exclude"), overrideId: "a-second", at });

      expect(
        fixture.sqlite
          .prepare(
            `SELECT override_id, commit_order
             FROM report_authenticity_override
             WHERE tenant_id = 'default' AND report_id = 41
             ORDER BY commit_order DESC`,
          )
          .all(),
      ).toEqual([
        { override_id: "a-second", commit_order: 2 },
        { override_id: "z-first", commit_order: 1 },
      ]);
    } finally {
      fixture.sqlite.close();
    }
  });

  it("returns a conflict when disposition changes after the guarded read", async () => {
    const fixture = databaseFixture();
    try {
      const base = fixture.database;
      const racingDatabase: TenantDatabase = {
        prepare: (query) => base.prepare(query),
        async batch(statements) {
          fixture.sqlite.exec(`
            UPDATE report SET authenticity_effective_disposition = 'include'
            WHERE tenant_id = 'default' AND id = 41
          `);
          return base.batch?.(statements) ?? [];
        },
      };
      const store = createD1ReportAuthenticityOverrideStore(racingDatabase);

      await expect(store.apply(mutation("include"))).resolves.toEqual({
        status: "conflict",
      });
      expect(
        fixture.sqlite.prepare("SELECT COUNT(*) AS count FROM report_authenticity_override").get(),
      ).toEqual({ count: 0 });
    } finally {
      fixture.sqlite.close();
    }
  });

  it("releases a claimed row when its stored rollup detail disappears", async () => {
    let released = false;
    const database: ReportDatabase = {
      first: () => Promise.resolve(null),
      all<T>(command: SqlCommand): Promise<readonly T[]> {
        if (command.sql.includes("SET state = 'in-flight'")) {
          return Promise.resolve([
            {
              tenant_id: "default",
              report_id: 41,
              claim_token: command.params[0],
            },
          ] as unknown as readonly T[]);
        }
        if (command.sql.includes("SET state = 'failed'")) released = true;
        return Promise.resolve([]);
      },
      batch: () => Promise.resolve(),
    };

    await expect(
      claimPendingAuthenticityReplay(database, "default", 41, "2026-08-20T00:03:00.000Z"),
    ).resolves.toBeNull();
    expect(released).toBe(true);
  });

  it("requires an atomic database capability before claiming replay work", async () => {
    await expect(
      claimPendingAuthenticityReplay(
        {
          first: () => Promise.resolve(null),
          batch: () => Promise.resolve(),
        },
        "default",
        41,
        "2026-08-20T00:03:00.000Z",
      ),
    ).rejects.toThrow("Atomic authenticity replay claiming is required");
  });

  it("returns not-found without writing for a foreign tenant", async () => {
    const fixture = databaseFixture();
    try {
      const store = createD1ReportAuthenticityOverrideStore(fixture.database);
      await expect(store.apply({ ...mutation("include"), tenantId: "tenant-b" })).resolves.toEqual({
        status: "not-found",
      });
      expect(
        fixture.sqlite.prepare("SELECT COUNT(*) AS count FROM report_authenticity_override").get(),
      ).toEqual({ count: 0 });
    } finally {
      fixture.sqlite.close();
    }
  });
});

function mutation(decision: "include" | "exclude" | "clear") {
  return {
    tenantId: "default",
    reportId: 41,
    overrideId: `override-${decision}`,
    decision,
    reason: "Reviewed stored evidence.",
    actor: "operator@example.invalid",
    at: `2026-08-20T00:0${decision === "clear" ? "3" : "2"}:00.000Z`,
  };
}

function databaseFixture() {
  const sqlite = new DatabaseSync(":memory:");
  const migrations = readdirSync(join(repositoryRoot, "migrations"))
    .filter((name) => name.endsWith(".sql"))
    .sort();
  for (const migration of migrations) {
    sqlite.exec(readFileSync(join(repositoryRoot, "migrations", migration), "utf8"));
  }
  sqlite.exec(`
    INSERT INTO report (
      id, tenant_id, report_type, reporter_email, external_report_id,
      policy_domain, period_start, period_end, r2_key, schema_generation,
      received_at, record_count, authenticity_confidence_score,
      authenticity_flagged, authenticity_excluded_by_default,
      authenticity_effective_disposition
    ) VALUES (
      41, 'default', 'dmarc-aggregate', 'reports@receiver.example.invalid',
      'report-41', 'example.invalid', 1, 2,
      'raw/dmarc-aggregate/2026-08-20/report.xml', 'rfc9990',
      '2026-08-20T00:00:00.000Z', 1, 20, 1, 1, 'exclude'
    );
    INSERT INTO dmarc_row (
      id, tenant_id, report_id, source_ip, count, disposition,
      dkim_evaluated, spf_evaluated, header_from
    ) VALUES (
      410, 'default', 41, '192.0.2.41', 41, 'reject',
      'pass', 'fail', 'example.invalid'
    );
  `);
  return { sqlite, database: asyncDatabase(sqlite) };
}

function reportDatabase(sqlite: DatabaseSync): ReportDatabase {
  const values = (params: readonly unknown[]) => params as readonly SQLInputValue[];
  return {
    first<T>(command: SqlCommand): Promise<T | null> {
      return Promise.resolve(
        (sqlite.prepare(command.sql).get(...values(command.params)) ?? null) as T | null,
      );
    },
    all<T>(command: SqlCommand): Promise<readonly T[]> {
      return Promise.resolve(sqlite.prepare(command.sql).all(...values(command.params)) as T[]);
    },
    batch(commands: readonly SqlCommand[]): Promise<void> {
      sqlite.exec("BEGIN");
      try {
        for (const command of commands) {
          sqlite.prepare(command.sql).run(...values(command.params));
        }
        sqlite.exec("COMMIT");
        return Promise.resolve();
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

function asyncDatabase(sqlite: DatabaseSync): TenantDatabase {
  return {
    prepare(query: string): TenantStatement {
      return statement(sqlite, query, []);
    },
    batch(statements: readonly TenantStatement[]) {
      sqlite.exec("BEGIN");
      try {
        const results = [];
        for (const item of statements as readonly TestStatement[]) {
          results.push(item.execute());
        }
        sqlite.exec("COMMIT");
        return Promise.resolve(results);
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

interface TestStatement extends TenantStatement {
  execute(): unknown;
}

function statement(sqlite: DatabaseSync, query: string, values: readonly unknown[]): TestStatement {
  const sqlValues = values as readonly SQLInputValue[];
  return {
    bind(...next: unknown[]) {
      return statement(sqlite, query, next);
    },
    first() {
      return Promise.resolve(sqlite.prepare(query).get(...sqlValues) ?? null);
    },
    all() {
      return Promise.resolve({
        results: sqlite.prepare(query).all(...sqlValues),
      });
    },
    run() {
      return Promise.resolve(sqlite.prepare(query).run(...sqlValues));
    },
    execute() {
      return sqlite.prepare(query).run(...sqlValues);
    },
  };
}
