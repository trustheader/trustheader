import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";

import {
  createD1DetailRetentionDatabase,
  type DetailRetentionDatabase,
  detailRetentionDays,
  drainReportDetails,
  expireReportDetails,
  MAX_DETAIL_RETENTION_TARGETS_PER_RUN,
  measureReportDetailRetentionBacklog,
} from "../../src/storage/detail-retention";
import type { SqlCommand } from "../../src/storage/report-writer";
import { expireScheduledReportDetails } from "../../src/workers/processor";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    DB: D1Database;
    TEST_MIGRATIONS: D1Migration[];
  }
}

beforeAll(async () => applyD1Migrations(database(), env.TEST_MIGRATIONS));

describe("report-detail retention", () => {
  it("measures the complete eligible backlog before bounded deletion begins", async () => {
    const database: DetailRetentionDatabase = {
      all: <T>(command: SqlCommand) => {
        expect(command.sql).toContain("COUNT(*) AS eligible_count");
        expect(command.sql).toContain("MIN(received_at) AS oldest_received_at");
        expect(command.params).toEqual(["2024-01-02T00:00:00.000Z", "2024-01-02T00:00:00.000Z"]);
        return Promise.resolve([
          { eligible_count: 12_801, oldest_received_at: "2024-01-01T00:00:00.000Z" },
        ] as T[]);
      },
      batch: () => Promise.resolve(),
    };

    await expect(
      measureReportDetailRetentionBacklog({
        database,
        now: new Date("2026-01-01T00:00:00.000Z"),
        retentionDays: 730,
      }),
    ).resolves.toEqual({ eligible: 12_801, oldestEligibleAt: "2024-01-01T00:00:00.000Z" });
  });

  it("uses DETAIL_RETENTION_DAYS for the scheduled cutoff", async () => {
    const bindings: unknown[][] = [];
    const statement = {
      bind(...params: unknown[]) {
        bindings.push(params);
        return this;
      },
      all: () => Promise.resolve({ results: [] }),
    };
    const env = {
      DETAIL_RETENTION_DAYS: "30",
      DB: { prepare: () => statement },
    } as unknown as Cloudflare.ProcessorEnv;

    expect(detailRetentionDays(undefined)).toBe(730);
    expect(() => detailRetentionDays("0")).toThrow(
      "DETAIL_RETENTION_DAYS must be a positive integer",
    );
    await expect(
      expireScheduledReportDetails(env, new Date("2026-01-31T00:00:00.000Z")),
    ).resolves.toEqual({
      dmarcRowsDeleted: 0,
      tlsrptPoliciesDeleted: 0,
      batches: 1,
      hasMore: false,
    });
    expect(bindings[0]).toEqual(["2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", 33]);
  });

  it("expires a bounded page, preserves the exact cutoff, and repeats idempotently", async () => {
    const tenantId = "tenant-detail-retention";
    await database()
      .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
      .bind(tenantId, "Detail retention tenant", "2024-01-01T00:00:00.000Z")
      .run();

    for (let index = 0; index < MAX_DETAIL_RETENTION_TARGETS_PER_RUN; index += 1) {
      const reportId = await insertReport(
        tenantId,
        `expired-dmarc-${String(index)}`,
        "dmarc-aggregate",
        "2024-01-01T00:00:00.000Z",
      );
      await insertDmarcDetail(tenantId, reportId, index === 0);
    }
    const expiredTlsReportId = await insertReport(
      tenantId,
      "expired-tls",
      "tlsrpt",
      "2024-01-01T00:00:00.000Z",
    );
    await insertTlsDetail(tenantId, expiredTlsReportId);
    const cutoffDmarcReportId = await insertReport(
      tenantId,
      "cutoff-dmarc",
      "dmarc-aggregate",
      "2024-01-02T00:00:00.000Z",
    );
    await insertDmarcDetail(tenantId, cutoffDmarcReportId, true);
    const cutoffTlsReportId = await insertReport(
      tenantId,
      "cutoff-tls",
      "tlsrpt",
      "2024-01-02T00:00:00.000Z",
    );
    await insertTlsDetail(tenantId, cutoffTlsReportId);

    const store = createD1DetailRetentionDatabase(database());
    await expect(
      expireReportDetails({
        database: store,
        now: new Date("2026-01-01T00:00:00.000Z"),
        retentionDays: 730,
      }),
    ).resolves.toEqual({ dmarcRowsDeleted: 32, tlsrptPoliciesDeleted: 0, hasMore: true });

    expect(await count(tenantId, "dmarc_row")).toBe(1);
    expect(await count(tenantId, "dmarc_auth_dkim")).toBe(1);
    expect(await count(tenantId, "dmarc_auth_spf")).toBe(1);
    expect(await count(tenantId, "dmarc_override")).toBe(1);
    expect(await count(tenantId, "tlsrpt_policy")).toBe(2);
    expect(await count(tenantId, "tlsrpt_failure")).toBe(2);

    await expect(
      expireReportDetails({
        database: store,
        now: new Date("2026-01-01T00:00:00.000Z"),
        retentionDays: 730,
      }),
    ).resolves.toEqual({ dmarcRowsDeleted: 0, tlsrptPoliciesDeleted: 1, hasMore: false });
    await expect(
      expireReportDetails({
        database: store,
        now: new Date("2026-01-01T00:00:00.000Z"),
        retentionDays: 730,
      }),
    ).resolves.toEqual({ dmarcRowsDeleted: 0, tlsrptPoliciesDeleted: 0, hasMore: false });

    expect(await count(tenantId, "tlsrpt_policy")).toBe(1);
    expect(await count(tenantId, "tlsrpt_failure")).toBe(1);
  });

  it("caps one page at 32 top-level rows with tenant-exact dependent-first deletes", async () => {
    const targets = Array.from(
      { length: MAX_DETAIL_RETENTION_TARGETS_PER_RUN + 1 },
      (_, index) => ({
        kind: "dmarc" as const,
        tenant_id: "tenant-bounded-retention",
        detail_id: index + 1,
        received_at: "2024-01-01T00:00:00.000Z",
      }),
    );
    const batch = vi.fn<DetailRetentionDatabase["batch"]>(() => Promise.resolve());
    const database: DetailRetentionDatabase = {
      all: <T>() => Promise.resolve(targets as T[]),
      batch,
    };

    await expect(
      expireReportDetails({
        database,
        now: new Date("2026-01-01T00:00:00.000Z"),
        retentionDays: 730,
      }),
    ).resolves.toEqual({ dmarcRowsDeleted: 32, tlsrptPoliciesDeleted: 0, hasMore: true });

    expect(batch).toHaveBeenCalledOnce();
    const commands = batch.mock.calls[0]?.[0] ?? [];
    expect(commands).toHaveLength(4);
    const tables = ["dmarc_auth_dkim", "dmarc_auth_spf", "dmarc_override", "dmarc_row"];
    const page = targets.slice(0, 32).map((target) => target.detail_id);
    for (const [index, command] of commands.entries()) {
      expect(command.sql).toContain(`DELETE FROM ${tables[index]} WHERE tenant_id = ?`);
      expect(command.params).toEqual(["tenant-bounded-retention", ...page]);
    }
    expect(commands.some((command) => command.params.includes(33))).toBe(false);
  });

  it("drains applied D1 detail rows for multiple tenants without crossing their ownership", async () => {
    const tenantIds = ["tenant-detail-retention-a", "tenant-detail-retention-b"];
    for (const tenantId of tenantIds) {
      await database()
        .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
        .bind(tenantId, `Detail retention ${tenantId}`, "2024-01-01T00:00:00.000Z")
        .run();
      for (let index = 0; index <= MAX_DETAIL_RETENTION_TARGETS_PER_RUN; index += 1) {
        const reportId = await insertReport(
          tenantId,
          `applied-${tenantId}-${String(index)}`,
          "dmarc-aggregate",
          "2024-01-01T00:00:00.000Z",
        );
        await insertDmarcDetail(tenantId, reportId, false);
      }
    }

    await expect(
      drainReportDetails({
        database: createD1DetailRetentionDatabase(database()),
        now: new Date("2026-01-01T00:00:00.000Z"),
        retentionDays: 730,
      }),
    ).resolves.toEqual({
      dmarcRowsDeleted: 66,
      tlsrptPoliciesDeleted: 0,
      batches: 3,
      hasMore: false,
    });
    await expect(
      Promise.all(tenantIds.map((tenantId) => count(tenantId, "dmarc_row"))),
    ).resolves.toEqual([0, 0]);
  });

  it("drains more than the reference daily expiry volume across bounded pages", async () => {
    const targetCount = 10_240;
    let remaining = targetCount;
    const database: DetailRetentionDatabase = {
      all: <T>() => {
        const count = Math.min(remaining, MAX_DETAIL_RETENTION_TARGETS_PER_RUN + 1);
        return Promise.resolve(
          Array.from({ length: count }, (_, index) => ({
            kind: "dmarc" as const,
            tenant_id: index % 2 === 0 ? "tenant-a" : "tenant-b",
            detail_id: targetCount - remaining + index + 1,
            received_at: "2024-01-01T00:00:00.000Z",
          })) as T[],
        );
      },
      batch: (commands) => {
        remaining -= deletedDmarcIds(commands).length;
        return Promise.resolve();
      },
    };

    await expect(
      drainReportDetails({
        database,
        now: new Date("2026-01-01T00:00:00.000Z"),
        retentionDays: 730,
      }),
    ).resolves.toEqual({
      dmarcRowsDeleted: targetCount,
      tlsrptPoliciesDeleted: 0,
      batches: 320,
      hasMore: false,
    });
    expect(remaining).toBe(0);
  });

  it("reports a non-draining backlog at the exact 12,801-item cycle boundary", async () => {
    const targetCount = 12_801;
    let remaining = targetCount;
    const database: DetailRetentionDatabase = {
      all: <T>() => {
        const count = Math.min(remaining, MAX_DETAIL_RETENTION_TARGETS_PER_RUN + 1);
        return Promise.resolve(
          Array.from({ length: count }, (_, index) => ({
            kind: "dmarc" as const,
            tenant_id: index % 2 === 0 ? "tenant-a" : "tenant-b",
            detail_id: targetCount - remaining + index + 1,
            received_at: "2024-01-01T00:00:00.000Z",
          })) as T[],
        );
      },
      batch: (commands) => {
        remaining -= deletedDmarcIds(commands).length;
        return Promise.resolve();
      },
    };

    await expect(
      drainReportDetails({
        database,
        now: new Date("2026-01-01T00:00:00.000Z"),
        retentionDays: 730,
      }),
    ).resolves.toEqual({
      dmarcRowsDeleted: 12_800,
      tlsrptPoliciesDeleted: 0,
      batches: 400,
      hasMore: true,
    });
    expect(remaining).toBe(1);
  });

  it("stops on a partial failure and replays the remaining detail page idempotently", async () => {
    let remaining = 40;
    let attempts = 0;
    const database: DetailRetentionDatabase = {
      all: <T>() =>
        Promise.resolve(
          Array.from(
            { length: Math.min(remaining, MAX_DETAIL_RETENTION_TARGETS_PER_RUN + 1) },
            (_, index) => ({
              kind: "dmarc" as const,
              tenant_id: "tenant-replay",
              detail_id: index + 1,
              received_at: "2024-01-01T00:00:00.000Z",
            }),
          ) as T[],
        ),
      batch: (commands) => {
        attempts += 1;
        if (attempts === 1) return Promise.reject(new Error("temporary D1 failure"));
        remaining -= deletedDmarcIds(commands).length;
        return Promise.resolve();
      },
    };
    const input = {
      database,
      now: new Date("2026-01-01T00:00:00.000Z"),
      retentionDays: 730,
    } as const;

    await expect(drainReportDetails(input)).rejects.toThrow("temporary D1 failure");
    await expect(drainReportDetails(input)).resolves.toMatchObject({
      dmarcRowsDeleted: 40,
      batches: 2,
      hasMore: false,
    });
  });

  it("continues through an eligible arrival added between bounded pages", async () => {
    const initial = Array.from(
      { length: MAX_DETAIL_RETENTION_TARGETS_PER_RUN + 1 },
      (_, index) => index + 1,
    );
    const remaining = new Set(initial);
    const concurrentId = 99;
    let batches = 0;
    const database: DetailRetentionDatabase = {
      all: <T>() =>
        Promise.resolve(
          [...remaining]
            .sort((left, right) => left - right)
            .slice(0, MAX_DETAIL_RETENTION_TARGETS_PER_RUN + 1)
            .map((detailId) => ({
              kind: "dmarc" as const,
              tenant_id: detailId % 2 === 0 ? "tenant-a" : "tenant-b",
              detail_id: detailId,
              received_at: "2024-01-01T00:00:00.000Z",
            })) as T[],
        ),
      batch: (commands) => {
        batches += 1;
        for (const id of deletedDmarcIds(commands)) remaining.delete(id);
        if (batches === 1) remaining.add(concurrentId);
        return Promise.resolve();
      },
    };

    await expect(
      drainReportDetails({
        database,
        now: new Date("2026-01-01T00:00:00.000Z"),
        retentionDays: 730,
      }),
    ).resolves.toEqual({
      dmarcRowsDeleted: initial.length + 1,
      tlsrptPoliciesDeleted: 0,
      batches: 2,
      hasMore: false,
    });
    expect(remaining).toEqual(new Set());
  });
});

function deletedDmarcIds(commands: readonly SqlCommand[]): number[] {
  return commands
    .filter(({ sql }) => sql.startsWith("DELETE FROM dmarc_row WHERE "))
    .flatMap(({ params }) => params.slice(1).map(Number));
}

async function insertReport(
  tenantId: string,
  identity: string,
  reportType: "dmarc-aggregate" | "tlsrpt",
  receivedAt: string,
): Promise<number> {
  const result = await database()
    .prepare(
      `INSERT INTO report (
        tenant_id, report_type, reporter_org, reporter_email, external_report_id,
        policy_domain, period_start, period_end, r2_key, schema_generation,
        received_at, record_count
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      tenantId,
      reportType,
      "Synthetic receiver",
      "reports@example.invalid",
      identity,
      "example.invalid",
      1,
      2,
      `raw/${identity}`,
      "test",
      receivedAt,
      1,
    )
    .run();
  return Number(result.meta.last_row_id);
}

async function insertDmarcDetail(
  tenantId: string,
  reportId: number,
  withChildren: boolean,
): Promise<void> {
  const result = await database()
    .prepare(
      `INSERT INTO dmarc_row (
        tenant_id, report_id, source_ip, count, disposition,
        dkim_evaluated, spf_evaluated, header_from
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(tenantId, reportId, "192.0.2.1", 1, "none", "pass", "pass", "example.invalid")
    .run();
  if (!withChildren) return;
  const rowId = Number(result.meta.last_row_id);
  await database().batch([
    database()
      .prepare(
        "INSERT INTO dmarc_auth_dkim (tenant_id, dmarc_row_id, domain, result) VALUES (?, ?, ?, ?)",
      )
      .bind(tenantId, rowId, "example.invalid", "pass"),
    database()
      .prepare(
        "INSERT INTO dmarc_auth_spf (tenant_id, dmarc_row_id, domain, scope, result) VALUES (?, ?, ?, ?, ?)",
      )
      .bind(tenantId, rowId, "example.invalid", "mfrom", "pass"),
    database()
      .prepare("INSERT INTO dmarc_override (tenant_id, dmarc_row_id, reason_type) VALUES (?, ?, ?)")
      .bind(tenantId, rowId, "other"),
  ]);
}

async function insertTlsDetail(tenantId: string, reportId: number): Promise<void> {
  const result = await database()
    .prepare(
      `INSERT INTO tlsrpt_policy (
        tenant_id, report_id, policy_type, policy_domain, success_count, failure_count
      ) VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(tenantId, reportId, "sts", "example.invalid", 0, 1)
    .run();
  await database()
    .prepare(
      `INSERT INTO tlsrpt_failure (
        tenant_id, tlsrpt_policy_id, result_type, failed_session_count
      ) VALUES (?, ?, ?, ?)`,
    )
    .bind(tenantId, Number(result.meta.last_row_id), "certificate-expired", 1)
    .run();
}

async function count(tenantId: string, table: string): Promise<number> {
  const row = await database()
    .prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE tenant_id = ?`)
    .bind(tenantId)
    .first<{ count: number }>();
  return row?.count ?? 0;
}

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("required test binding is missing");
  return value;
}

function database(): D1Database {
  return required(env.DB);
}
