import type { SQLInputValue } from "node:sqlite";
import { DatabaseSync } from "node:sqlite";

import { beforeEach, describe, expect, it, vi } from "vitest";

import type { TenantDatabase, TenantStatement } from "../../src/data/tenant";
import type {
  ReportArcAuthenticationResult,
  verifyReportArcAuthentication as VerifyReportArcAuthentication,
} from "../../src/ingest/report-arc-authentication";
import { createArchiveMetadata, Sha256 } from "../../src/storage/archive";

const verifier = vi.hoisted(() => vi.fn<typeof VerifyReportArcAuthentication>());

vi.mock("../../src/ingest/report-arc-authentication", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/ingest/report-arc-authentication")>()),
  verifyReportArcAuthentication: verifier,
}));

import { refreshReceiptAuthenticity } from "../../src/storage/receipt-authenticity-refresh";
import { loadMigrations } from "../support/migrated-database";

const receivedAt = "2026-08-20T00:00:00.000Z";
const assessedAt = "2026-08-21T00:00:00.000Z";
const raw = new TextEncoder().encode("From: reports@receiver.example.invalid\r\n\r\nreport\r\n");

describe("receipt authenticity refresh", () => {
  beforeEach(() => {
    verifier.mockReset();
  });

  it("stores a verified pass atomically, queues one replay, audits, and is idempotent", async () => {
    const fixture = databaseFixture();
    try {
      verifier.mockResolvedValue(verification("verified-pass"));

      const first = await refreshReceiptAuthenticity(input(fixture));
      const second = await refreshReceiptAuthenticity(input(fixture));

      expect(first).toEqual({
        status: "applied",
        reportId: 41,
        verification: "verified-pass",
        changed: true,
        replayReference: {
          tenantId: "default",
          reportId: 41,
          r2Key: "raw/dmarc-aggregate/2026-08-20/report.eml",
          reportType: "dmarc-aggregate",
        },
      });
      expect(second).toEqual({
        status: "applied",
        reportId: 41,
        verification: "verified-pass",
        changed: false,
        replayReference: null,
      });
      expect(verifier).toHaveBeenCalledTimes(1);
      expect(
        fixture.sqlite
          .prepare(
            `SELECT authenticity_provenance_source, authenticity_source_event_id,
                    authenticity_effective_disposition
             FROM report WHERE tenant_id = 'default' AND id = 41`,
          )
          .get(),
      ).toEqual({
        authenticity_provenance_source: "arc-sealed-receipt",
        authenticity_source_event_id: "arc-sha256:verified",
        authenticity_effective_disposition: "include",
      });
      expect(
        fixture.sqlite
          .prepare(
            `SELECT state FROM report_authenticity_replay
             WHERE tenant_id = 'default' AND report_id = 41`,
          )
          .get(),
      ).toEqual({ state: "pending" });
      expect(fixture.sqlite.prepare("SELECT COUNT(*) AS count FROM report").get()).toEqual({
        count: 1,
      });
      expect(fixture.sqlite.prepare("SELECT COUNT(*) AS count FROM dmarc_row").get()).toEqual({
        count: 1,
      });
      expect(fixture.sqlite.prepare("SELECT COUNT(*) AS count FROM audit_event").get()).toEqual({
        count: 2,
      });
    } finally {
      fixture.sqlite.close();
    }
  });

  it("stores a verified failure while keeping the report excluded", async () => {
    const fixture = databaseFixture();
    try {
      verifier.mockResolvedValue(verification("verified-fail"));

      await expect(refreshReceiptAuthenticity(input(fixture))).resolves.toMatchObject({
        status: "applied",
        verification: "verified-fail",
        changed: true,
        replayReference: null,
      });
      expect(
        fixture.sqlite
          .prepare(
            `SELECT authenticity_provenance_source, authenticity_effective_disposition
             FROM report WHERE tenant_id = 'default' AND id = 41`,
          )
          .get(),
      ).toEqual({
        authenticity_provenance_source: "arc-sealed-receipt",
        authenticity_effective_disposition: "exclude",
      });
      expect(
        fixture.sqlite
          .prepare(
            `SELECT code, signal FROM report_authenticity_reason
             WHERE tenant_id = 'default' AND report_id = 41 AND reason_index = 0`,
          )
          .get(),
      ).toEqual({ code: "sender-authentication-failed", signal: "concerning" });
    } finally {
      fixture.sqlite.close();
    }
  });

  it("leaves unknown evidence excluded and does not audit it as a successful refresh", async () => {
    const fixture = databaseFixture();
    try {
      verifier.mockResolvedValue(verification("unavailable"));
      const before = reportAuthenticity(fixture.sqlite);

      await expect(refreshReceiptAuthenticity(input(fixture))).resolves.toEqual({
        status: "unsupported",
        reason: "evidence-unavailable",
      });
      expect(reportAuthenticity(fixture.sqlite)).toEqual(before);
      expect(fixture.sqlite.prepare("SELECT COUNT(*) AS count FROM audit_event").get()).toEqual({
        count: 0,
      });
    } finally {
      fixture.sqlite.close();
    }
  });

  it("rejects missing and altered archive objects before verification or mutation", async () => {
    const missing = databaseFixture();
    try {
      await expect(
        refreshReceiptAuthenticity({
          ...input(missing),
          archive: { get: () => Promise.resolve(null) },
        }),
      ).resolves.toEqual({ status: "archive-missing" });
      expect(verifier).not.toHaveBeenCalled();
      expect(missing.sqlite.prepare("SELECT COUNT(*) AS count FROM audit_event").get()).toEqual({
        count: 0,
      });
    } finally {
      missing.sqlite.close();
    }

    const altered = databaseFixture();
    try {
      const badRaw = raw.slice();
      badRaw[0] = (badRaw[0] ?? 0) ^ 0xff;
      await expect(
        refreshReceiptAuthenticity({
          ...input(altered),
          archive: archive(badRaw),
        }),
      ).resolves.toEqual({ status: "archive-integrity-failed" });
      expect(verifier).not.toHaveBeenCalled();
      expect(altered.sqlite.prepare("SELECT COUNT(*) AS count FROM audit_event").get()).toEqual({
        count: 0,
      });
    } finally {
      altered.sqlite.close();
    }
  });

  it("preserves the latest override when calculating effective disposition", async () => {
    const fixture = databaseFixture();
    try {
      fixture.sqlite.exec(`
        INSERT INTO report_authenticity_override (
          tenant_id, report_id, override_id, decision, reason, actor, at, commit_order
        ) VALUES (
          'default', 41, 'keep-excluded', 'exclude', 'Reviewed evidence.',
          'operator@example.invalid', '2026-08-20T12:00:00.000Z', 1
        )
      `);
      verifier.mockResolvedValue(verification("verified-pass"));

      await expect(refreshReceiptAuthenticity(input(fixture))).resolves.toMatchObject({
        status: "applied",
        verification: "verified-pass",
        replayReference: null,
      });
      expect(
        fixture.sqlite
          .prepare(
            `SELECT authenticity_excluded_by_default, authenticity_effective_disposition
             FROM report WHERE tenant_id = 'default' AND id = 41`,
          )
          .get(),
      ).toEqual({
        authenticity_excluded_by_default: 0,
        authenticity_effective_disposition: "exclude",
      });
      expect(
        fixture.sqlite.prepare("SELECT COUNT(*) AS count FROM report_authenticity_override").get(),
      ).toEqual({ count: 1 });
    } finally {
      fixture.sqlite.close();
    }
  });

  it("returns conflict without reason, replay, or audit writes when an override races the batch", async () => {
    const fixture = databaseFixture();
    try {
      verifier.mockResolvedValue(verification("verified-pass"));
      const base = fixture.database;
      const racingDatabase: TenantDatabase = {
        prepare: (query) => base.prepare(query),
        async batch(statements) {
          fixture.sqlite.exec(`
            INSERT INTO report_authenticity_override (
              tenant_id, report_id, override_id, decision, reason, actor, at, commit_order
            ) VALUES (
              'default', 41, 'racing-override', 'exclude', 'Concurrent review.',
              'other@example.invalid', '2026-08-20T12:00:00.000Z', 1
            )
          `);
          return base.batch?.(statements) ?? [];
        },
      };
      const beforeReasons = fixture.sqlite
        .prepare(
          "SELECT code, signal, detail FROM report_authenticity_reason ORDER BY reason_index",
        )
        .all();

      await expect(
        refreshReceiptAuthenticity({ ...input(fixture), database: racingDatabase }),
      ).resolves.toEqual({ status: "conflict" });
      expect(
        fixture.sqlite
          .prepare(
            "SELECT code, signal, detail FROM report_authenticity_reason ORDER BY reason_index",
          )
          .all(),
      ).toEqual(beforeReasons);
      expect(fixture.sqlite.prepare("SELECT COUNT(*) AS count FROM audit_event").get()).toEqual({
        count: 0,
      });
      expect(
        fixture.sqlite.prepare("SELECT COUNT(*) AS count FROM report_authenticity_replay").get(),
      ).toEqual({ count: 0 });
    } finally {
      fixture.sqlite.close();
    }
  });

  it("keeps tenant, receipt shape, and retention boundaries fail closed", async () => {
    const fixture = databaseFixture();
    try {
      await expect(
        refreshReceiptAuthenticity({ ...input(fixture), tenantId: "other" }),
      ).resolves.toEqual({ status: "not-found" });

      fixture.sqlite.exec(
        "UPDATE ingest_receipt_event SET ingest_origin = 'operator-upload' WHERE id = 8",
      );
      await expect(refreshReceiptAuthenticity(input(fixture))).resolves.toEqual({
        status: "unsupported",
        reason: "not-smtp",
      });

      fixture.sqlite.exec(
        `UPDATE ingest_receipt_event
         SET ingest_origin = 'smtp', raw_deleted_at = '2026-08-20T12:00:00.000Z'
         WHERE id = 8`,
      );
      await expect(refreshReceiptAuthenticity(input(fixture))).resolves.toEqual({
        status: "retention-expired",
      });
      expect(verifier).not.toHaveBeenCalled();
    } finally {
      fixture.sqlite.close();
    }
  });

  it("uses the persisted deletion marker instead of guessing expiry from receipt age", async () => {
    const fixture = databaseFixture();
    try {
      verifier.mockResolvedValue(verification("verified-pass"));
      await expect(
        refreshReceiptAuthenticity({
          ...input(fixture),
          assessedAt: "2027-08-21T00:00:00.000Z",
        }),
      ).resolves.toMatchObject({ status: "applied", changed: true });
    } finally {
      fixture.sqlite.close();
    }
  });

  it("conflicts if report cardinality changes while ARC verification runs", async () => {
    const fixture = databaseFixture();
    try {
      verifier.mockImplementation(async () => {
        fixture.sqlite.exec(`
          INSERT INTO report (
            id, tenant_id, report_type, reporter_email, external_report_id,
            policy_domain, period_start, period_end, r2_key, schema_generation,
            received_at, record_count, raw_size, sha256, authenticity_envelope_from,
            authenticity_assessed_at, authenticity_detail,
            authenticity_confidence_score, authenticity_flagged,
            authenticity_excluded_by_default, authenticity_effective_disposition
          )
          SELECT
            42, tenant_id, report_type, reporter_email, 'report-42',
            policy_domain, period_start, period_end, r2_key, schema_generation,
            received_at, record_count, raw_size, sha256, authenticity_envelope_from,
            authenticity_assessed_at, authenticity_detail,
            authenticity_confidence_score, authenticity_flagged,
            authenticity_excluded_by_default, authenticity_effective_disposition
          FROM report WHERE tenant_id = 'default' AND id = 41
        `);
        return verification("verified-pass");
      });
      const reasons = fixture.sqlite
        .prepare(
          "SELECT code, signal, detail FROM report_authenticity_reason ORDER BY reason_index",
        )
        .all();

      await expect(refreshReceiptAuthenticity(input(fixture))).resolves.toEqual({
        status: "conflict",
      });
      expect(
        fixture.sqlite
          .prepare(
            "SELECT code, signal, detail FROM report_authenticity_reason ORDER BY reason_index",
          )
          .all(),
      ).toEqual(reasons);
      expect(fixture.sqlite.prepare("SELECT COUNT(*) AS count FROM audit_event").get()).toEqual({
        count: 0,
      });
      expect(
        fixture.sqlite.prepare("SELECT COUNT(*) AS count FROM report_authenticity_replay").get(),
      ).toEqual({ count: 0 });
    } finally {
      fixture.sqlite.close();
    }
  });

  it("does not audit an already-verified repeat after the receipt is purged", async () => {
    const fixture = databaseFixture();
    try {
      verifier.mockResolvedValue(verification("verified-pass"));
      await refreshReceiptAuthenticity(input(fixture));
      const storedArchive = archive(raw);
      const purgingArchive = {
        async get(key: string) {
          fixture.sqlite.exec(`
            UPDATE ingest_receipt_event
            SET raw_deleted_at = '2026-08-21T00:01:00.000Z'
            WHERE tenant_id = 'default' AND id = 8
          `);
          return storedArchive.get(key);
        },
      };

      await expect(
        refreshReceiptAuthenticity({ ...input(fixture), archive: purgingArchive }),
      ).resolves.toEqual({ status: "conflict" });
      expect(fixture.sqlite.prepare("SELECT COUNT(*) AS count FROM audit_event").get()).toEqual({
        count: 1,
      });
      expect(verifier).toHaveBeenCalledTimes(1);
    } finally {
      fixture.sqlite.close();
    }
  });

  it("does not refresh an unknown report after its receipt deletion marker races the archive read", async () => {
    const fixture = databaseFixture();
    try {
      verifier.mockResolvedValue(verification("verified-pass"));
      const storedArchive = archive(raw);
      const purgingArchive = {
        async get(key: string) {
          fixture.sqlite.exec(`
            UPDATE ingest_receipt_event
            SET raw_deleted_at = '2026-08-21T00:01:00.000Z'
            WHERE tenant_id = 'default' AND id = 8
          `);
          return storedArchive.get(key);
        },
      };
      const before = reportAuthenticity(fixture.sqlite);

      await expect(
        refreshReceiptAuthenticity({ ...input(fixture), archive: purgingArchive }),
      ).resolves.toEqual({ status: "conflict" });
      expect(reportAuthenticity(fixture.sqlite)).toEqual(before);
      expect(fixture.sqlite.prepare("SELECT COUNT(*) AS count FROM audit_event").get()).toEqual({
        count: 0,
      });
      expect(
        fixture.sqlite.prepare("SELECT COUNT(*) AS count FROM report_authenticity_replay").get(),
      ).toEqual({ count: 0 });
    } finally {
      fixture.sqlite.close();
    }
  });

  it("leaves a superseded report excluded while its replacement is stored", async () => {
    const fixture = databaseFixture();
    try {
      fixture.sqlite.exec(`
        UPDATE report SET external_report_id = 'report-41 [superseded by report 42]' WHERE id = 41;
        INSERT INTO report (
          id, tenant_id, report_type, reporter_email, external_report_id, policy_domain,
          period_start, period_end, r2_key, schema_generation, received_at, record_count
        ) SELECT 42, tenant_id, report_type, reporter_email, 'report-41', policy_domain,
          period_start, period_end, 'raw/unknown/upload.xml', schema_generation, received_at, 1
        FROM report WHERE id = 41;
      `);
      verifier.mockResolvedValue(verification("verified-pass"));
      const before = reportAuthenticity(fixture.sqlite);

      await expect(refreshReceiptAuthenticity(input(fixture))).resolves.toEqual({
        status: "unsupported",
        reason: "superseded",
      });
      expect(reportAuthenticity(fixture.sqlite)).toEqual(before);

      fixture.sqlite.exec("DELETE FROM report WHERE id = 42");
      await expect(refreshReceiptAuthenticity(input(fixture))).resolves.toMatchObject({
        status: "applied",
        changed: true,
      });
    } finally {
      fixture.sqlite.close();
    }
  });

  it("rejects a receipt without exactly one aggregate child", async () => {
    const noChild = databaseFixture();
    try {
      noChild.sqlite.exec(
        "UPDATE report SET r2_key = 'raw/dmarc-aggregate/2026-08-20/other.eml' WHERE id = 41",
      );
      await expect(refreshReceiptAuthenticity(input(noChild))).resolves.toEqual({
        status: "unsupported",
        reason: "report-cardinality",
      });
    } finally {
      noChild.sqlite.close();
    }

    const wrongType = databaseFixture();
    try {
      wrongType.sqlite.exec("UPDATE report SET report_type = 'tlsrpt' WHERE id = 41");
      await expect(refreshReceiptAuthenticity(input(wrongType))).resolves.toEqual({
        status: "unsupported",
        reason: "report-type",
      });
      expect(verifier).not.toHaveBeenCalled();
    } finally {
      wrongType.sqlite.close();
    }
  });
});

function input(fixture: ReturnType<typeof databaseFixture>) {
  return {
    database: fixture.database,
    archive: archive(raw),
    resolver: { query: () => Promise.reject(new Error("mock verifier must own DNS")) },
    tenantId: "default",
    receiptId: 8,
    actor: "operator@example.invalid",
    assessedAt,
    maxRawBytes: 25 * 1024 * 1024,
  };
}

function verification(
  status: ReportArcAuthenticationResult["status"],
): ReportArcAuthenticationResult {
  if (status === "unavailable") {
    return {
      status,
      evidence: {
        provenance: null,
        senderAuthentication: "unknown",
        spfAligned: null,
        dkimAligned: null,
        reasonCode: "email-routing-receipt-unavailable",
      },
    };
  }
  return {
    status,
    evidence: {
      provenance: {
        source: "arc-sealed-receipt",
        sourceEventId: "arc-sha256:verified",
        observedAt: receivedAt,
      },
      senderAuthentication: status === "verified-pass" ? "pass" : "fail",
      spfAligned: null,
      dkimAligned: null,
      reasonCode: "arc-sealed-verdict",
    },
  };
}

function archive(value: Uint8Array, metadataOverride: Readonly<Record<string, string>> = {}) {
  const sha = new Sha256();
  sha.update(raw);
  const metadata = {
    ...createArchiveMetadata({
      envelopeFrom: "bounce@receiver.example.invalid",
      envelopeTo: "token@reports.example.invalid",
      messageId: "<report@receiver.example.invalid>",
      receivedAt,
      rawSize: raw.byteLength,
      sha256: sha.hex(),
      ingestOrigin: "smtp",
    }),
    ...metadataOverride,
  };
  return {
    get: (_key: string) =>
      Promise.resolve({
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(value);
            controller.close();
          },
        }),
        customMetadata: metadata,
      }),
  };
}

function reportAuthenticity(sqlite: DatabaseSync) {
  return sqlite
    .prepare(
      `SELECT authenticity_provenance_source, authenticity_provenance_observed_at,
              authenticity_source_event_id, authenticity_confidence_score,
              authenticity_flagged, authenticity_excluded_by_default,
              authenticity_effective_disposition
       FROM report WHERE tenant_id = 'default' AND id = 41`,
    )
    .get();
}

function databaseFixture() {
  const sqlite = new DatabaseSync(":memory:");
  loadMigrations(sqlite);
  const sha = new Sha256();
  sha.update(raw);
  sqlite
    .prepare(
      `INSERT INTO ingest_receipt_event (
         id, tenant_id, r2_key, reporter_domain, received_at, ingest_origin, parsed_at
       ) VALUES (8, 'default', ?, 'receiver.example.invalid', ?, 'smtp', ?)`,
    )
    .run("raw/dmarc-aggregate/2026-08-20/report.eml", receivedAt, receivedAt);
  sqlite
    .prepare(
      `INSERT INTO report (
        id, tenant_id, report_type, reporter_email, external_report_id,
        policy_domain, period_start, period_end, r2_key, schema_generation,
        received_at, record_count, raw_size, sha256, authenticity_envelope_from,
        authenticity_assessed_at, authenticity_detail,
        authenticity_confidence_score, authenticity_flagged,
        authenticity_excluded_by_default, authenticity_effective_disposition
      ) VALUES (
        41, 'default', 'dmarc-aggregate', 'reports@receiver.example.invalid',
        'report-41', 'example.invalid', 1786924800, 1787011200, ?, 'rfc9990',
        ?, 1, ?, ?, 'bounce@receiver.example.invalid', ?,
        'Prior evidence was unavailable.', 50, 0, 1, 'exclude'
      )`,
    )
    .run(
      "raw/dmarc-aggregate/2026-08-20/report.eml",
      receivedAt,
      raw.byteLength,
      sha.hex(),
      receivedAt,
    );
  sqlite.exec(`
    INSERT INTO dmarc_row (
      id, tenant_id, report_id, source_ip, count, disposition,
      dkim_evaluated, spf_evaluated, header_from
    ) VALUES (
      410, 'default', 41, '192.0.2.41', 41, 'reject',
      'pass', 'fail', 'example.invalid'
    );
    INSERT INTO report_authenticity_reason (
      tenant_id, report_id, reason_index, code, signal, detail
    ) VALUES (
      'default', 41, 0, 'email-routing-receipt-unavailable', 'unknown',
      'Trusted receipt provenance was unavailable.'
    )
  `);
  return { sqlite, database: asyncDatabase(sqlite) };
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
        for (const item of statements as readonly TestStatement[]) results.push(item.execute());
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
      return Promise.resolve({ results: sqlite.prepare(query).all(...sqlValues) });
    },
    run() {
      return Promise.resolve(sqlite.prepare(query).run(...sqlValues));
    },
    execute() {
      return sqlite.prepare(query).run(...sqlValues);
    },
  };
}
