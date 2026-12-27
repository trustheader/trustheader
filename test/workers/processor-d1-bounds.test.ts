import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createD1CorrespondentPostureRepository } from "../../src/features/inbound/posture";
import { createD1RetainedReconciliationStore } from "../../src/maintenance/reconcile/d1";
import {
  createD1FailureRetentionDatabase,
  expireFailureReports,
} from "../../src/storage/failure-retention";
import {
  createD1PreResolutionArchiveDatabase,
  maintainPreResolutionArchives,
} from "../../src/storage/pre-resolution-retention";
import { listPendingAuthenticityReplayReferences } from "../../src/storage/report-authenticity";
import { createD1ReportDatabase } from "../../src/storage/report-writer";
import { expireReceiptEvents } from "../../src/workers/processor";
import { migratedStatements } from "../support/migrated-database";

const TENANT_ID = "tenant-fixture-bounds";
const NOW = new Date("2026-09-15T12:00:00.000Z");
const RECEIPT_ROW_COUNT = 800;
const TRIAGE_ROW_COUNT = 500;
const PRE_RESOLUTION_ROW_COUNT = 400;
const CORRESPONDENT_ROW_COUNT = 300;
const REPLAY_ROW_COUNT = 300;

interface RecordedQuery {
  readonly sql: string;
  readonly method: "all" | "first" | "run" | "batch";
  readonly plan: readonly string[];
  readonly rowsRead: number;
  readonly rowsWritten: number;
}

describe("processor D1 bounded work and query plans", () => {
  let runtime: Miniflare;
  let db: D1Database;
  let instrumented: D1Database;
  let queries: RecordedQuery[] = [];

  beforeAll(async () => {
    runtime = new Miniflare({
      workers: [
        {
          config: {
            name: "processor-d1-bounds",
            compatibilityDate: "2026-09-01",
            manifest: {
              mainModule: "index.js",
              modules: {
                "index.js": {
                  type: "esm",
                  contents: "export default { fetch() { return new Response('unused'); } };",
                },
              },
            },
            env: { DB: { type: "d1", id: "processor-d1-bounds" } },
          },
        },
      ],
    });
    db = await runtime.getD1Database("DB");
    await db.batch(migratedStatements().map((sql) => db.prepare(sql)));
    await seed(db);
    instrumented = createInstrumentedD1(db, (entry) => {
      queries.push(entry);
    });
  }, 60_000);

  afterAll(async () => {
    await runtime.dispose();
  });

  async function measure<T>(run: () => Promise<T>): Promise<{
    readonly value: T;
    readonly queries: readonly RecordedQuery[];
    readonly totalRowsRead: number;
    readonly totalRowsWritten: number;
  }> {
    queries = [];
    const value = await run();
    const recorded = [...queries];
    return {
      value,
      queries: recorded,
      totalRowsRead: recorded.reduce((sum, entry) => sum + entry.rowsRead, 0),
      totalRowsWritten: recorded.reduce((sum, entry) => sum + entry.rowsWritten, 0),
    };
  }

  it("bounds daily receipt-event retention per run instead of deleting an entire backlog at once", async () => {
    const firstPass = await measure(() => expireReceiptEvents(instrumented, NOW));
    expect(firstPass.queries.length).toBeGreaterThan(0);
    expect(firstPass.value).toBeGreaterThan(0);
    expect(firstPass.value).toBeLessThanOrEqual(500);
    expect(firstPass.queries[0]?.rowsRead).toBeLessThanOrEqual(505);

    const remainingAfterFirst = await db
      .prepare("SELECT COUNT(*) AS count FROM ingest_receipt_event WHERE tenant_id = ?")
      .bind(TENANT_ID)
      .first<{ count: number }>();
    expect(remainingAfterFirst?.count).toBe(RECEIPT_ROW_COUNT - firstPass.value);

    const secondPass = await measure(() => expireReceiptEvents(instrumented, NOW));
    expect(secondPass.queries.length).toBeGreaterThan(0);
    expect(secondPass.value).toBe(RECEIPT_ROW_COUNT - firstPass.value);

    const remainingAfterSecond = await db
      .prepare("SELECT COUNT(*) AS count FROM ingest_receipt_event WHERE tenant_id = ?")
      .bind(TENANT_ID)
      .first<{ count: number }>();
    expect(remainingAfterSecond?.count).toBe(0);
  });

  it("reads bounded rows on the 5-minute retained reconciliation checks when no triage rows qualify", async () => {
    const store = createD1RetainedReconciliationStore(instrumented);

    const repair = await measure(() => store.repairScreenedFailureEvidence(10, NOW.toISOString()));
    expect(repair.queries.length).toBeGreaterThan(0);
    expect(repair.value).toBe(0);
    expect(repair.totalRowsRead).toBeLessThanOrEqual(10);
    expect(repair.totalRowsWritten).toBe(0);
    expect(
      repair.queries.flatMap((entry) => entry.plan).some((line) => /\bSCAN stale\b/u.test(line)),
    ).toBe(false);

    const candidates = await measure(() => store.listCandidates(10));
    expect(candidates.queries.length).toBeGreaterThan(0);
    expect(candidates.value).toEqual([]);
    expect(candidates.totalRowsRead).toBeLessThanOrEqual(10);
  });

  it("reads bounded rows on the 5-minute failure-triage expiry check when only non-failure triage rows exist", async () => {
    const expiry = await measure(() =>
      expireFailureReports({
        database: createD1FailureRetentionDatabase(instrumented),
        archive: { delete: async () => undefined },
        tenantId: TENANT_ID,
        now: NOW,
        retentionDays: 7,
      }),
    );

    expect(expiry.queries.length).toBeGreaterThan(0);
    expect(expiry.value.purgedReportIds).toEqual([]);
    expect(expiry.value.triageArchiveTargets).toEqual([]);
    expect(expiry.value.hasMore).toBe(false);
    expect(expiry.totalRowsRead).toBeLessThanOrEqual(20);
  });

  it("seeks pre-resolution retention candidates by cutoff instead of scanning all recent rows", async () => {
    const maintenance = await measure(() =>
      maintainPreResolutionArchives({
        database: createD1PreResolutionArchiveDatabase(instrumented),
        archive: { delete: async () => undefined },
        now: NOW,
      }),
    );

    expect(maintenance.queries.length).toBeGreaterThan(0);
    expect(maintenance.value.rawDeleted).toBe(0);
    expect(maintenance.value.lifecycleDeleted).toBe(0);
    expect(maintenance.totalRowsRead).toBeLessThanOrEqual(10);
    expect(
      maintenance.queries
        .flatMap((entry) => entry.plan)
        .some((line) => /\bSCAN pre_resolution_ingest_archive\b/u.test(line)),
    ).toBe(false);
  });

  it("reads bounded correspondent posture candidates and pending authenticity replays", async () => {
    const postureRepository = createD1CorrespondentPostureRepository(instrumented);
    const posture = await measure(() => postureRepository.listCandidates(TENANT_ID, [], 25));

    expect(posture.queries.length).toBeGreaterThan(0);
    expect(posture.value).toHaveLength(25);
    expect(posture.value[0]?.volume).toBe(CORRESPONDENT_ROW_COUNT);
    expect(posture.totalRowsRead).toBeLessThanOrEqual(30);
    expect(
      posture.queries
        .flatMap((entry) => entry.plan)
        .some((line) => /USE TEMP B-TREE FOR ORDER BY/u.test(line)),
    ).toBe(false);

    const replays = await measure(() =>
      listPendingAuthenticityReplayReferences(createD1ReportDatabase(instrumented), 32),
    );
    expect(replays.queries.length).toBeGreaterThan(0);
    expect(replays.value).toEqual([]);
    expect(replays.totalRowsRead).toBeLessThanOrEqual(10);
  });
});

function createInstrumentedD1(db: D1Database, record: (entry: RecordedQuery) => void): D1Database {
  const statementMetadata = new WeakMap<
    object,
    { readonly sql: string; readonly params: readonly unknown[] }
  >();

  async function explain(sql: string, params: readonly unknown[]): Promise<readonly string[]> {
    const explained = await db
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .bind(...params)
      .all<{ detail: string }>();
    return explained.results.map(({ detail }) => detail);
  }

  function makeStatement(sql: string, params: readonly unknown[]): D1PreparedStatement {
    const wrapped = {
      bind(...values: unknown[]) {
        return makeStatement(sql, values);
      },
      async all<T>() {
        const plan = await explain(sql, params);
        const result = await db
          .prepare(sql)
          .bind(...params)
          .all<T>();
        record({
          sql,
          method: "all",
          plan,
          rowsRead: result.meta.rows_read ?? 0,
          rowsWritten: result.meta.rows_written ?? 0,
        });
        return result;
      },
      async first<T>() {
        const plan = await explain(sql, params);
        const result = await db
          .prepare(sql)
          .bind(...params)
          .all<T>();
        record({
          sql,
          method: "first",
          plan,
          rowsRead: result.meta.rows_read ?? 0,
          rowsWritten: result.meta.rows_written ?? 0,
        });
        return (result.results[0] ?? null) as T | null;
      },
      async run() {
        const plan = await explain(sql, params);
        const result = await db
          .prepare(sql)
          .bind(...params)
          .run();
        record({
          sql,
          method: "run",
          plan,
          rowsRead: result.meta.rows_read ?? 0,
          rowsWritten: result.meta.rows_written ?? 0,
        });
        return result;
      },
    };
    statementMetadata.set(wrapped, { sql, params });
    return wrapped as unknown as D1PreparedStatement;
  }

  return {
    prepare(sql: string) {
      return makeStatement(sql, []);
    },
    async batch<T>(statements: readonly D1PreparedStatement[]) {
      const prepared = statements.map((statement) => {
        const meta = statementMetadata.get(statement as unknown as object);
        if (meta === undefined) throw new Error("untracked batch statement");
        return { meta, real: db.prepare(meta.sql).bind(...meta.params) };
      });
      const results = await db.batch<T>(prepared.map(({ real }) => real));
      for (let index = 0; index < prepared.length; index += 1) {
        const entry = prepared[index];
        const result = results[index];
        if (entry === undefined) continue;
        const plan = await explain(entry.meta.sql, entry.meta.params);
        record({
          sql: entry.meta.sql,
          method: "batch",
          plan,
          rowsRead: result?.meta.rows_read ?? 0,
          rowsWritten: result?.meta.rows_written ?? 0,
        });
      }
      return results;
    },
  } as unknown as D1Database;
}

async function seed(db: D1Database): Promise<void> {
  await db
    .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
    .bind(TENANT_ID, "Synthetic Bounds Tenant", "2025-01-01T00:00:00.000Z")
    .run();

  const receiptStatements: D1PreparedStatement[] = [];
  for (let index = 0; index < RECEIPT_ROW_COUNT; index += 1) {
    const ts = new Date(Date.parse("2026-01-01T00:00:00.000Z") + index * 60_000).toISOString();
    receiptStatements.push(
      db
        .prepare(
          `INSERT INTO ingest_receipt_event (
             tenant_id, r2_key, reporter_domain, received_at, ingest_origin
           ) VALUES (?, ?, ?, ?, 'smtp')`,
        )
        .bind(
          TENANT_ID,
          `raw/dmarc-aggregate/2026-01-01/receipt-${String(index).padStart(4, "0")}.eml`,
          "reporter.example.invalid",
          ts,
        ),
    );
  }
  await runInBatches(db, receiptStatements);

  const triageStatements: D1PreparedStatement[] = [];
  for (let index = 0; index < TRIAGE_ROW_COUNT; index += 1) {
    const ts = new Date(Date.parse("2026-08-01T00:00:00.000Z") + index * 60_000).toISOString();
    const kind = index % 2 === 0 ? "duplicate" : "malformed";
    const errorCode = index % 2 === 0 ? "duplicate-report" : "invalid-xml";
    const status = index % 2 === 0 ? "resolved" : "pending";
    const resolvedAt = index % 2 === 0 ? ts : null;
    triageStatements.push(
      db
        .prepare(
          `INSERT INTO ingest_triage (
             tenant_id, r2_key, kind, report_type_hint, detected_report_type,
             attachment_index, envelope_from, envelope_to, received_at, raw_size,
             sha256, error_code, error_detail, attempt_count, reprocess_status,
             first_seen_at, last_seen_at, resolved_at
           ) VALUES (?, ?, ?, 'dmarc-aggregate', 'dmarc-aggregate', 0, ?, ?, ?, 128,
             ?, ?, 'synthetic', 1, ?, ?, ?, ?)`,
        )
        .bind(
          TENANT_ID,
          `raw/dmarc-aggregate/2026-08-01/triage-${String(index).padStart(4, "0")}.eml`,
          kind,
          "reporter.example.invalid",
          "reports.example.invalid",
          ts,
          String(index).padStart(64, "a"),
          errorCode,
          status,
          ts,
          ts,
          resolvedAt,
        ),
    );
  }
  await runInBatches(db, triageStatements);

  const preResolutionStatements: D1PreparedStatement[] = [];
  for (let index = 0; index < PRE_RESOLUTION_ROW_COUNT; index += 1) {
    const ts = new Date(Date.parse("2026-09-01T00:00:00.000Z") + index * 60_000).toISOString();
    preResolutionStatements.push(
      db
        .prepare(
          `INSERT INTO pre_resolution_ingest_archive (
             r2_key, received_at, resolution_outcome, first_observed_at
           ) VALUES (?, ?, 'unknown', ?)`,
        )
        .bind(`raw/unknown/2026-09-01/pre-${String(index).padStart(4, "0")}.eml`, ts, ts),
    );
  }
  await runInBatches(db, preResolutionStatements);

  const correspondentStatements: D1PreparedStatement[] = [];
  for (let index = 1; index <= CORRESPONDENT_ROW_COUNT; index += 1) {
    correspondentStatements.push(
      db
        .prepare(
          `INSERT INTO correspondent (
             tenant_id, sender_domain, first_seen_at, last_seen_at, observed_count
           ) VALUES (?, ?, ?, ?, ?)`,
        )
        .bind(
          TENANT_ID,
          `sender-${String(index).padStart(4, "0")}.example.invalid`,
          "2026-09-01T00:00:00.000Z",
          "2026-09-14T00:00:00.000Z",
          index,
        ),
    );
  }
  await runInBatches(db, correspondentStatements);

  const reportStatements: D1PreparedStatement[] = [];
  const replayStatements: D1PreparedStatement[] = [];
  for (let index = 1; index <= REPLAY_ROW_COUNT; index += 1) {
    const ts = new Date(Date.parse("2026-09-01T00:00:00.000Z") + index * 60_000).toISOString();
    reportStatements.push(
      db
        .prepare(
          `INSERT INTO report (
             id, tenant_id, report_type, reporter_org, reporter_email, external_report_id,
             policy_domain, period_start, period_end, r2_key, schema_generation, received_at,
             record_count, authenticity_confidence_score, authenticity_flagged,
             authenticity_excluded_by_default, authenticity_effective_disposition
           ) VALUES (?, ?, 'dmarc-aggregate', 'Reporter', 'dmarc@reporter.example.invalid', ?,
             'monitored.example.invalid', 1788220800, 1788307200, ?, 'v1', ?, 1, 95, 0, 0, 'include')`,
        )
        .bind(
          index,
          TENANT_ID,
          `ext-report-${String(index).padStart(4, "0")}`,
          `raw/dmarc-aggregate/2026-09-01/report-${String(index).padStart(4, "0")}.eml`,
          ts,
        ),
    );
    replayStatements.push(
      db
        .prepare(
          `INSERT INTO report_authenticity_replay (
             tenant_id, report_id, state, failure_detail, claim_token, updated_at
           ) VALUES (?, ?, 'completed', NULL, NULL, ?)`,
        )
        .bind(TENANT_ID, index, ts),
    );
  }
  await runInBatches(db, reportStatements);
  await runInBatches(db, replayStatements);
}

async function runInBatches(
  db: D1Database,
  statements: readonly D1PreparedStatement[],
): Promise<void> {
  for (let offset = 0; offset < statements.length; offset += 100) {
    await db.batch(statements.slice(offset, offset + 100));
  }
}
