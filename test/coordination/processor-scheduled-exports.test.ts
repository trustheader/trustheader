import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, describe, expect, it, vi } from "vitest";

import {
  createD1ExportPersistenceDatabase,
  createD1ScheduledExportRepository,
} from "../../src/features/exports/persistence";
import { runScheduledExportWork } from "../../src/workers/processor";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    DB: D1Database;
    TEST_MIGRATIONS: D1Migration[];
  }
}

beforeAll(async () => {
  if (env.DB === undefined || env.TEST_MIGRATIONS === undefined) {
    throw new Error("processor D1 test bindings are unavailable");
  }
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  await env.DB.prepare(
    "INSERT OR IGNORE INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)",
  )
    .bind("tenant-scheduled-query", "Scheduled query fixture", "2026-08-01T00:00:00.000Z")
    .run();
});

describe("scheduled export processor mount", () => {
  it("runs the cross-tenant due selection against the processor database", async () => {
    const prepare = vi.fn(() => {
      const statement = {
        bind() {
          return statement;
        },
        all() {
          return Promise.resolve({ results: [] });
        },
        first() {
          return Promise.resolve(null);
        },
        run() {
          return Promise.resolve({});
        },
      };
      return statement;
    });

    await expect(
      runScheduledExportWork({
        DB: { prepare },
        ARCHIVE: {},
        EMAIL: { send: vi.fn() },
        NOTIFICATION_FROM_ADDRESS: "alerts@example.invalid",
        REPORTING_DOMAIN: "example.invalid",
        APPLICATION_BASE_URL: "https://dashboard.example.invalid",
        ALERT_CHANNEL_APPROVED_HOSTS: "[]",
      } as unknown as Cloudflare.ProcessorEnv),
    ).resolves.toEqual({
      tenants: 0,
      results: {},
      skippedInvalid: 0,
      skippedNotDue: 0,
      failures: [],
    });
    expect(prepare).toHaveBeenCalledWith(expect.stringContaining("WITH canon AS"));
  });

  it("executes the due-candidate window query against workerd D1", async () => {
    if (env.DB === undefined) throw new Error("processor D1 test binding is unavailable");
    const tenantId = "tenant-scheduled-query";
    const repository = createD1ScheduledExportRepository(
      createD1ExportPersistenceDatabase(env.DB),
      {} as R2Bucket,
    );
    const schedule = {
      tenantId,
      scheduleId: "schedule-due-query",
      scope: { kind: "all-domains" as const },
      cadence: { unit: "day" as const, interval: 1, atUtc: "00:00" },
      anchorAt: "2026-08-01T00:00:00Z",
      enabled: true,
      lastCompletedPeriodEnd: null,
      emailChannelId: null,
    };
    await repository.createSchedule(tenantId, schedule, "2026-08-01T00:00:00.000Z");
    try {
      const listing = await repository.listDueSchedules(
        "2026-08-02T00:01:00.000Z",
        "2026-08-01T09:00:00.000Z",
        16,
      );
      expect(listing.schedules).toEqual([
        expect.objectContaining({
          tenantId,
          scheduleId: "schedule-due-query",
          dueAt: "2026-08-02T00:00:00.000Z",
        }),
      ]);
    } finally {
      await repository.removeSchedule(tenantId, "schedule-due-query");
    }
  });
});
