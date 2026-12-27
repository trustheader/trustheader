import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { describe, expect, it } from "vitest";
import { calculateDueExportPeriod, nextExportDueAt } from "../../../src/features/exports/cadence";
import { sweepUnreachableExportPayloads } from "../../../src/features/exports/payload-sweep";
import {
  createD1ScheduledExportRepository,
  type ExportPersistenceDatabase,
} from "../../../src/features/exports/persistence";
import {
  MAX_SCHEDULED_EXPORT_CLAIMS,
  runScheduledExports,
} from "../../../src/features/exports/processor";
import { runDueExportSchedules } from "../../../src/features/exports/runner";
import type {
  ExportArtifactDescriptor,
  ExportSchedule,
  ScheduledExportDataSource,
} from "../../../src/features/exports/types";
import { loadMigrations } from "../../support/migrated-database";

const period = {
  key: "2026-08-01T00:00:00.000Z/2026-08-02T00:00:00.000Z",
  start: "2026-08-01T00:00:00.000Z",
  end: "2026-08-02T00:00:00.000Z",
} as const;

describe("scheduled export persistence against the applied schema", () => {
  it("runs only the format selected at creation and keeps the default bundle for old callers", async () => {
    const database = new DatabaseSync(":memory:");
    try {
      applyMigrations(database);
      const repository = createD1ScheduledExportRepository(
        sqliteDatabase(database),
        memoryArchive(),
      );
      const legacy = schedule("default", "default-formats");
      await repository.createSchedule("default", legacy);
      const jsonOnly = { ...schedule("default", "json-only"), outputFormat: "json" as const };
      await repository.createSchedule("default", jsonOnly);
      const scheduleWithFormat = await repository.getSchedule("default", "json-only");
      expect(scheduleWithFormat).toMatchObject({ outputFormat: "json" });
      if (scheduleWithFormat === null) throw new Error("A JSON schedule was not persisted");
      await repository.replaceSchedule("default", { ...scheduleWithFormat, enabled: false });
      await repository.replaceSchedule("default", { ...scheduleWithFormat, enabled: true });
      await runDueExportSchedules({
        tenantId: "default",
        now: new Date(period.end),
        schedules: repository,
        artifacts: repository,
        source: emptySource(),
      });
      if (!repository.list) throw new Error("Artifact list is not mounted");
      const selected = await repository.list("default", "json-only");
      expect(selected.map((file) => file.kind)).toEqual(["json"]);
      const bundled = await repository.list("default", "default-formats");
      expect(bundled.map((file) => file.kind).sort()).toEqual([
        "csv",
        "json",
        "stakeholder",
        "technical",
      ]);
    } finally {
      database.close();
    }
  });
  it("protects an uploaded key after an interrupted write without exposing a pending artifact", async () => {
    const database = new DatabaseSync(":memory:");
    try {
      applyMigrations(database);
      const archive = memoryArchive();
      const repository = createD1ScheduledExportRepository(sqliteDatabase(database), {
        ...archive,
        async put(key, value, options) {
          await archive.put(key, value, options);
          throw new Error("interrupted after R2 write");
        },
      } as R2Bucket);
      await repository.createSchedule("default", schedule("default"));
      const claim = await repository.claimPeriod("default", "schedule-1", period.key, period.end);
      if (claim.state !== "claimed") throw new Error("fixture claim was not acquired");
      await expect(
        repository.put(
          "default",
          artifactDescriptor("json"),
          textStream("payload"),
          claim.claimToken,
        ),
      ).rejects.toThrow("interrupted after R2 write");
      const row = database
        .prepare("SELECT artifact_id, r2_key, upload_state FROM export_artifact")
        .get();
      expect(row?.upload_state).toBe("pending");
      expect(archive.has(String(row?.r2_key))).toBe(true);
      if (repository.list === undefined) throw new Error("artifact list repository is not mounted");
      expect(await repository.list("default", "schedule-1")).toEqual([]);
      expect(await repository.get("default", String(row?.artifact_id))).toBeNull();
      const sweep = await sweepSqliteKey(database, archive, String(row?.r2_key));
      expect(sweep).toMatchObject({ listed: 1, referenced: 1, deleted: 0, failed: 0 });
      expect(archive.has(String(row?.r2_key))).toBe(true);
    } finally {
      database.close();
    }
  });

  it("keeps a pending row belonging to another tenant when its key names this tenant", async () => {
    const database = new DatabaseSync(":memory:");
    try {
      applyMigrations(database);
      insertTenant(database, "tenant-b");
      const archive = memoryArchive();
      const repository = createD1ScheduledExportRepository(sqliteDatabase(database), archive);
      await repository.createSchedule("tenant-b", schedule("tenant-b"));
      const claim = await repository.claimPeriod("tenant-b", "schedule-1", period.key, period.end);
      if (claim.state !== "claimed") throw new Error("fixture claim was not acquired");
      await repository.put(
        "tenant-b",
        { ...artifactDescriptor("json"), tenantId: "tenant-b" },
        textStream("payload"),
        claim.claimToken,
      );
      const oldRow = database
        .prepare("SELECT r2_key FROM export_artifact WHERE tenant_id = 'tenant-b'")
        .get();
      if (typeof oldRow?.r2_key !== "string") throw new Error("fixture key was not stored");
      const crossTenantKey = oldRow.r2_key.replace("exports/tenant-b/", "exports/tenant-a/");
      await archive.put(crossTenantKey, new Uint8Array([1]));
      database
        .prepare(
          "UPDATE export_artifact SET r2_key = ?, upload_state = 'pending' WHERE tenant_id = 'tenant-b'",
        )
        .run(crossTenantKey);
      const sweep = await sweepSqliteKey(database, archive, crossTenantKey);
      expect(sweep).toMatchObject({ listed: 1, referenced: 1, deleted: 0, failed: 0 });
      expect(archive.has(crossTenantKey)).toBe(true);
    } finally {
      database.close();
    }
  });

  it("reclaims the old key after the artifact upsert replaces it", async () => {
    const database = new DatabaseSync(":memory:");
    try {
      applyMigrations(database);
      const archive = memoryArchive();
      const repository = createD1ScheduledExportRepository(sqliteDatabase(database), archive);
      await repository.createSchedule("default", schedule("default"));
      const claim = await repository.claimPeriod("default", "schedule-1", period.key, period.end);
      if (claim.state !== "claimed") throw new Error("fixture claim was not acquired");
      await repository.put(
        "default",
        artifactDescriptor("json"),
        textStream("old"),
        claim.claimToken,
      );
      const oldRow = database.prepare("SELECT r2_key FROM export_artifact").get();
      if (typeof oldRow?.r2_key !== "string") throw new Error("old key was not stored");
      database
        .prepare("UPDATE export_run SET claim_token = ? WHERE tenant_id = 'default'")
        .run("replacement-claim");
      const newArtifact = await repository.put(
        "default",
        artifactDescriptor("json"),
        textStream("new"),
        "replacement-claim",
      );
      const newRow = database.prepare("SELECT r2_key, upload_state FROM export_artifact").get();
      expect(newRow?.r2_key).not.toBe(oldRow.r2_key);
      expect(newRow?.upload_state).toBe("complete");
      expect(archive.has(oldRow.r2_key)).toBe(true);
      const sweep = await sweepSqliteKey(database, archive, oldRow.r2_key);
      expect(sweep).toMatchObject({ listed: 1, referenced: 0, deleted: 1, failed: 0 });
      expect(archive.has(oldRow.r2_key)).toBe(false);
      const downloaded = await repository.get("default", newArtifact.artifactId);
      if (downloaded === null) throw new Error("replacement artifact was not published");
      await expect(new Response(downloaded.body).text()).resolves.toBe("new");
    } finally {
      database.close();
    }
  });

  it("deletes a completed schedule, its artifacts and run history", async () => {
    const database = new DatabaseSync(":memory:");
    try {
      applyMigrations(database);
      const archive = memoryArchive();
      const repository = createD1ScheduledExportRepository(sqliteDatabase(database), archive);
      await repository.createSchedule("default", schedule("default"));
      const claim = await repository.claimPeriod("default", "schedule-1", period.key, period.end);
      if (claim.state !== "claimed") throw new Error("deletion fixture claim was not acquired");
      const artifacts = await Promise.all(
        (["technical", "stakeholder", "csv", "json"] as const).map((kind) =>
          repository.put(
            "default",
            artifactDescriptor(kind),
            textStream(`payload-${kind}`),
            claim.claimToken,
          ),
        ),
      );
      await repository.completePeriod(
        "default",
        "schedule-1",
        period.key,
        claim.claimToken,
        artifacts,
        period.end,
      );
      const expectedArtifactKeys = database
        .prepare(
          "SELECT r2_key FROM export_artifact WHERE tenant_id = ? AND schedule_id = ? ORDER BY r2_key",
        )
        .all("default", "schedule-1")
        .map((row) => {
          if (typeof row.r2_key !== "string") throw new Error("artifact key fixture was invalid");
          return row.r2_key;
        });

      await expect(repository.removeSchedule("default", "schedule-1")).resolves.toBe(true);

      expect(database.prepare("SELECT COUNT(*) AS count FROM export_schedule").get()).toEqual({
        count: 0,
      });
      expect(database.prepare("SELECT COUNT(*) AS count FROM export_run").get()).toEqual({
        count: 0,
      });
      expect(database.prepare("SELECT COUNT(*) AS count FROM export_artifact").get()).toEqual({
        count: 0,
      });
      expect([...archive.deletedKeys].sort()).toEqual([...expectedArtifactKeys].sort());
      expect(expectedArtifactKeys.every((key) => !archive.has(key))).toBe(true);
    } finally {
      database.close();
    }
  });

  it("keeps schedules with the same ID isolated by tenant", async () => {
    const database = new DatabaseSync(":memory:");
    try {
      applyMigrations(database);
      insertTenant(database, "tenant-a");
      insertTenant(database, "tenant-b");
      const repository = createD1ScheduledExportRepository(
        sqliteDatabase(database),
        memoryArchive(),
      );
      await repository.createSchedule("tenant-a", schedule("tenant-a"));

      await expect(repository.removeSchedule("tenant-b", "schedule-1")).resolves.toBe(false);
      await expect(repository.getSchedule("tenant-a", "schedule-1")).resolves.not.toBeNull();

      await repository.createSchedule("tenant-b", schedule("tenant-b"));

      await expect(repository.removeSchedule("tenant-b", "schedule-1")).resolves.toBe(true);

      await expect(repository.getSchedule("tenant-a", "schedule-1")).resolves.not.toBeNull();
      await expect(repository.getSchedule("tenant-b", "schedule-1")).resolves.toBeNull();
    } finally {
      database.close();
    }
  });

  it("deletes a schedule with no run history", async () => {
    const database = new DatabaseSync(":memory:");
    const archive = memoryArchive();
    try {
      applyMigrations(database);
      const repository = createD1ScheduledExportRepository(sqliteDatabase(database), archive);
      await repository.createSchedule("default", schedule("default"));

      await expect(repository.removeSchedule("default", "schedule-1")).resolves.toBe(true);

      await expect(repository.getSchedule("default", "schedule-1")).resolves.toBeNull();
      expect(database.prepare("SELECT COUNT(*) AS count FROM export_run").get()).toEqual({
        count: 0,
      });
      expect(database.prepare("SELECT COUNT(*) AS count FROM export_artifact").get()).toEqual({
        count: 0,
      });
      expect(archive.deleteCalls).toEqual([]);
    } finally {
      database.close();
    }
  });

  it("keeps D1 deletion authoritative when R2 cleanup fails", async () => {
    const database = new DatabaseSync(":memory:");
    const archive = memoryArchive({ failDelete: true });
    try {
      applyMigrations(database);
      const repository = createD1ScheduledExportRepository(sqliteDatabase(database), archive);
      await repository.createSchedule("default", schedule("default"));
      await completeArtifact(repository, "default", "json");
      const keyRow = database
        .prepare("SELECT r2_key FROM export_artifact WHERE tenant_id = ? AND schedule_id = ?")
        .get("default", "schedule-1");
      if (keyRow === undefined || typeof keyRow.r2_key !== "string") {
        throw new Error("R2-failure fixture key was not stored");
      }
      const artifactKey = keyRow.r2_key;

      await expect(repository.removeSchedule("default", "schedule-1")).resolves.toBe(true);

      expect(archive.deleteCalls).toEqual([[artifactKey]]);
      expect(archive.has(artifactKey)).toBe(true);
      expect(database.prepare("SELECT COUNT(*) AS count FROM export_schedule").get()).toEqual({
        count: 0,
      });
      expect(database.prepare("SELECT COUNT(*) AS count FROM export_run").get()).toEqual({
        count: 0,
      });
      expect(database.prepare("SELECT COUNT(*) AS count FROM export_artifact").get()).toEqual({
        count: 0,
      });
    } finally {
      database.close();
    }
  });

  it("deletes only the artifact keys returned for the requested tenant and schedule", async () => {
    const database = new DatabaseSync(":memory:");
    const archive = memoryArchive();
    try {
      applyMigrations(database);
      insertTenant(database, "tenant-a");
      insertTenant(database, "tenant-b");
      const repository = createD1ScheduledExportRepository(sqliteDatabase(database), archive);
      await repository.createSchedule("tenant-a", schedule("tenant-a"));
      await repository.createSchedule("tenant-b", schedule("tenant-b"));
      await completeArtifact(repository, "tenant-a", "json");
      await completeArtifact(repository, "tenant-b", "json");
      const keyFor = (tenantId: string): string => {
        const row = database
          .prepare("SELECT r2_key FROM export_artifact WHERE tenant_id = ? AND schedule_id = ?")
          .get(tenantId, "schedule-1");
        if (row === undefined || typeof row.r2_key !== "string") {
          throw new Error(`artifact key fixture was missing for ${tenantId}`);
        }
        return row.r2_key;
      };
      const tenantAKey = keyFor("tenant-a");
      const tenantBKey = keyFor("tenant-b");

      await expect(repository.removeSchedule("tenant-a", "schedule-1")).resolves.toBe(true);

      expect(archive.deleteCalls).toEqual([[tenantAKey]]);
      expect(archive.has(tenantAKey)).toBe(false);
      expect(archive.has(tenantBKey)).toBe(true);
      await expect(repository.getSchedule("tenant-b", "schedule-1")).resolves.not.toBeNull();
      expect(
        database
          .prepare("SELECT COUNT(*) AS count FROM export_artifact WHERE tenant_id = ?")
          .get("tenant-b"),
      ).toEqual({ count: 1 });
    } finally {
      database.close();
    }
  });

  it("selects a scheduled tenant after 1,000 schedule-less tenants despite completed history", async () => {
    const database = new DatabaseSync(":memory:");
    try {
      applyMigrations(database);
      for (let index = 0; index < 1_000; index += 1) {
        insertTenant(database, `tenant-${String(index).padStart(4, "0")}`);
      }
      insertTenant(database, "zz-scheduled");
      const repository = createD1ScheduledExportRepository(
        sqliteDatabase(database),
        memoryArchive(),
      );
      const scheduled = schedule("zz-scheduled");
      await repository.createSchedule(scheduled.tenantId, scheduled, "2026-08-01T00:00:00.000Z");
      const priorClaim = await repository.claimPeriod(
        "zz-scheduled",
        "schedule-1",
        period.key,
        period.end,
      );
      if (priorClaim.state !== "claimed") throw new Error("history fixture claim was not acquired");
      await repository.completePeriod(
        "zz-scheduled",
        "schedule-1",
        period.key,
        priorClaim.claimToken,
        [],
        period.end,
      );

      const result = await runScheduledExports({
        schedules: repository,
        artifacts: repository,
        source: emptySource(),
        now: new Date("2026-08-03T00:01:00.000Z"),
        maxClaims: 1,
      });

      expect(result.results["zz-scheduled"]?.generated).toBe(1);
      expect(database.prepare("SELECT COUNT(*) AS count FROM export_run").get()).toEqual({
        count: 2,
      });
    } finally {
      database.close();
    }
  });

  it("selects a due tenant past 1,000 enabled schedules that are not due", async () => {
    const database = new DatabaseSync(":memory:");
    try {
      applyMigrations(database);
      const repository = createD1ScheduledExportRepository(
        sqliteDatabase(database),
        memoryArchive(),
      );
      const notDue = schedule("tenant-not-due", "schedule-1", {
        anchorAt: "2026-08-10T00:00:00Z",
      });
      for (let index = 0; index < 1_000; index += 1) {
        const tenantId = `tenant-${String(index).padStart(4, "0")}`;
        insertTenant(database, tenantId);
        await repository.createSchedule(
          tenantId,
          { ...notDue, tenantId },
          "2026-08-01T00:00:00.000Z",
        );
      }
      insertTenant(database, "zz-due");
      const due = schedule("zz-due");
      await repository.createSchedule(due.tenantId, due, "2026-08-01T00:00:00.000Z");
      const previousClaim = await repository.claimPeriod(
        "zz-due",
        "schedule-1",
        period.key,
        period.end,
      );
      if (previousClaim.state !== "claimed")
        throw new Error("history fixture claim was not acquired");
      await repository.completePeriod(
        "zz-due",
        "schedule-1",
        period.key,
        previousClaim.claimToken,
        [],
        period.end,
      );

      const result = await runScheduledExports({
        schedules: repository,
        artifacts: repository,
        source: emptySource(),
        now: new Date("2026-08-04T00:01:00.000Z"),
      });

      expect(result.results["zz-due"]?.generated).toBe(1);
      expect(result.tenants).toBe(1);
    } finally {
      database.close();
    }
  });

  it("does not let 1,000 disabled schedules hide one enabled due schedule", async () => {
    const database = new DatabaseSync(":memory:");
    try {
      applyMigrations(database);
      insertTenant(database, "tenant-a");
      const repository = createD1ScheduledExportRepository(
        sqliteDatabase(database),
        memoryArchive(),
      );
      for (let index = 0; index < 1_000; index += 1) {
        await repository.createSchedule(
          "tenant-a",
          schedule("tenant-a", `disabled-${String(index).padStart(4, "0")}`, { enabled: false }),
          "2026-08-01T00:00:00.000Z",
        );
      }
      await repository.createSchedule(
        "tenant-a",
        schedule("tenant-a", "zz-enabled"),
        "2026-08-01T00:00:00.000Z",
      );

      const result = await runScheduledExports({
        schedules: repository,
        artifacts: repository,
        source: emptySource(),
        now: new Date("2026-08-02T00:01:00.000Z"),
      });

      expect(result.tenants).toBe(1);
      expect(result.results["tenant-a"]?.generated).toBe(1);
      expect(database.prepare("SELECT schedule_id FROM export_run").get()).toEqual({
        schedule_id: "zz-enabled",
      });
    } finally {
      database.close();
    }
  });

  it("serves a noisy tenant's rank-one candidate without delaying a sibling tenant", async () => {
    const database = new DatabaseSync(":memory:");
    try {
      applyMigrations(database);
      insertTenant(database, "tenant-a");
      insertTenant(database, "tenant-z");
      const repository = createD1ScheduledExportRepository(
        sqliteDatabase(database),
        memoryArchive(),
      );
      for (let index = 0; index < 100; index += 1) {
        const candidate = schedule("tenant-a", `schedule-${String(index).padStart(3, "0")}`);
        await repository.createSchedule(candidate.tenantId, candidate, "2026-08-01T00:00:00.000Z");
      }
      const sibling = schedule("tenant-z");
      await repository.createSchedule(sibling.tenantId, sibling, "2026-08-01T00:00:00.000Z");

      let claimedInvocation = 0;
      for (let invocation = 1; invocation <= 3; invocation += 1) {
        const result = await runScheduledExports({
          schedules: repository,
          artifacts: repository,
          source: emptySource(),
          now: new Date("2026-08-02T00:01:00.000Z"),
          maxClaims: 1,
        });
        if (result.results["tenant-z"]?.claimed === 1) claimedInvocation = invocation;
      }

      expect(claimedInvocation).toBeLessThanOrEqual(2);
      expect(
        database
          .prepare("SELECT COUNT(*) AS count FROM export_run WHERE tenant_id = 'tenant-z'")
          .get(),
      ).toEqual({
        count: 1,
      });
    } finally {
      database.close();
    }
  });

  it("claims persistent failures and a sibling tenant within bounded invocations", async () => {
    const database = new DatabaseSync(":memory:");
    try {
      applyMigrations(database);
      insertTenant(database, "tenant-a");
      insertTenant(database, "tenant-b");
      const repository = createD1ScheduledExportRepository(
        sqliteDatabase(database),
        memoryArchive(),
      );
      for (let index = 1; index <= 5; index += 1) {
        const candidate = schedule("tenant-a", `schedule-${index}`);
        await repository.createSchedule(candidate.tenantId, candidate, "2026-08-01T00:00:00.000Z");
      }
      const sibling = schedule("tenant-b");
      await repository.createSchedule(sibling.tenantId, sibling, "2026-08-01T00:00:00.000Z");
      const failingSource = {
        ...emptySource(),
        loadSnapshot: () => Promise.reject(new Error("persistent generation failure")),
      } satisfies ScheduledExportDataSource;

      let siblingClaimedInvocation = 0;
      for (let invocation = 0; invocation < 3; invocation += 1) {
        const result = await runScheduledExports({
          schedules: repository,
          artifacts: repository,
          source: failingSource,
          now: new Date(`2026-08-02T00:0${invocation + 1}:00.000Z`),
        });
        if ((result.results["tenant-b"]?.claimed ?? 0) > 0)
          siblingClaimedInvocation = invocation + 1;
      }

      expect(siblingClaimedInvocation).toBeGreaterThan(0);
      expect(siblingClaimedInvocation).toBeLessThanOrEqual(3);
      expect(database.prepare("SELECT COUNT(*) AS count FROM export_run").get()).toEqual({
        count: 3,
      });
      expect(
        database.prepare("SELECT COUNT(*) AS count FROM export_run WHERE state = 'failed'").get(),
      ).toEqual({
        count: 3,
      });
    } finally {
      database.close();
    }
  });

  it("serves a sibling schedule within two invocations despite a 30-period catch-up", async () => {
    const database = new DatabaseSync(":memory:");
    try {
      applyMigrations(database);
      insertTenant(database, "tenant-a");
      const repository = createD1ScheduledExportRepository(
        sqliteDatabase(database),
        memoryArchive(),
      );
      const backlog = schedule("tenant-a", "z-backlog", {
        anchorAt: "2026-07-03T00:00:00Z",
      });
      const sibling = schedule("tenant-a", "a-sibling");
      await repository.createSchedule("tenant-a", backlog, "2026-07-01T00:00:00.000Z");
      await repository.createSchedule("tenant-a", sibling, "2026-07-01T00:00:00.000Z");

      const first = await runScheduledExports({
        schedules: repository,
        artifacts: repository,
        source: emptySource(),
        now: new Date("2026-08-02T00:01:00.000Z"),
        maxClaims: 1,
      });
      const second = await runScheduledExports({
        schedules: repository,
        artifacts: repository,
        source: emptySource(),
        now: new Date("2026-08-02T00:01:00.000Z"),
        maxClaims: 1,
      });

      expect(first.results["tenant-a"]?.generated).toBe(1);
      expect(second.results["tenant-a"]?.generated).toBe(1);
      expect(
        database.prepare("SELECT schedule_id FROM export_run ORDER BY schedule_id").all(),
      ).toEqual([{ schedule_id: "a-sibling" }, { schedule_id: "z-backlog" }]);
    } finally {
      database.close();
    }
  });

  it("keeps due selection independent of 10,000 historical runs", async () => {
    const database = new DatabaseSync(":memory:");
    try {
      applyMigrations(database);
      const repository = createD1ScheduledExportRepository(
        sqliteDatabase(database),
        memoryArchive(),
      );
      await repository.createSchedule("default", schedule("default"), "2026-08-01T00:00:00.000Z");
      const queryLog: { sql: string; params: readonly unknown[] }[] = [];
      const captureDatabase = {
        ...sqliteDatabase(database),
        all(query: { sql: string; params: readonly unknown[] }) {
          queryLog.push(query);
          return sqliteDatabase(database).all(query);
        },
      } as ExportPersistenceDatabase;
      const capturedRepository = createD1ScheduledExportRepository(
        captureDatabase,
        memoryArchive(),
      );
      const now = "2026-08-02T00:01:00.000Z";
      const staleBefore = "2026-08-01T09:00:00.000Z";
      const withoutHistory = await capturedRepository.listDueSchedules(now, staleBefore, 16);

      const insertRun = database.prepare(`
        INSERT INTO export_run (
          tenant_id, schedule_id, period_key, period_start, period_end,
          state, claimed_at, completed_at, failed_at, failure_detail
        ) VALUES ('default', 'schedule-1', ?, ?, ?, 'completed', ?, ?, NULL, NULL)
      `);
      const firstStart = Date.parse("1990-01-01T00:00:00.000Z");
      for (let index = 0; index < 10_000; index += 1) {
        const start = new Date(firstStart + index * 86_400_000).toISOString();
        const end = new Date(firstStart + (index + 1) * 86_400_000).toISOString();
        insertRun.run(`${start}/${end}`, start, end, end, end);
      }

      const withHistory = await capturedRepository.listDueSchedules(now, staleBefore, 16);
      expect(withHistory).toEqual(withoutHistory);
      const selectionQuery = queryLog.at(-1);
      if (selectionQuery === undefined) throw new Error("due selection query was not recorded");
      const queryPlan = database
        .prepare(`EXPLAIN QUERY PLAN ${selectionQuery.sql}`)
        .all(...(selectionQuery.params as SQLInputValue[]))
        .map((row) => JSON.stringify(row))
        .join(" ");
      expect(queryPlan).toContain("SEARCH r USING INDEX sqlite_autoindex_export_run_1");
      expect(queryPlan).not.toMatch(/SCAN r|SCAN export_run/u);
    } finally {
      database.close();
    }
  });

  it("excludes live claims and returns stale claims for takeover", async () => {
    const database = new DatabaseSync(":memory:");
    try {
      applyMigrations(database);
      insertTenant(database, "tenant-a");
      const repository = createD1ScheduledExportRepository(
        sqliteDatabase(database),
        memoryArchive(),
      );
      await repository.createSchedule("tenant-a", schedule("tenant-a", "live"));
      await repository.createSchedule("tenant-a", schedule("tenant-a", "stale"));
      await repository.claimPeriod("tenant-a", "live", period.key, "2026-08-02T00:01:00.000Z");
      await repository.claimPeriod("tenant-a", "stale", period.key, "2026-08-01T23:59:00.000Z");

      const candidates = await repository.listDueSchedules(
        "2026-08-02T00:15:00.000Z",
        "2026-08-02T00:00:00.000Z",
        16,
      );

      expect(candidates.schedules.map(({ scheduleId }) => scheduleId)).toEqual(["stale"]);
    } finally {
      database.close();
    }
  });

  it("matches SQL due boundaries with JavaScript for 30 calendar and anchor cases", async () => {
    const database = new DatabaseSync(":memory:");
    try {
      applyMigrations(database);
      insertTenant(database, "tenant-a");
      const repository = createD1ScheduledExportRepository(
        sqliteDatabase(database),
        memoryArchive(),
      );
      const anchors = [
        "2023-12-31T23:59:00Z",
        "2024-02-28T00:00:00Z",
        "2024-02-29T12:34:00Z",
        "2024-03-31T08:15:00Z",
        "2024-12-31T23:59:00Z",
        "2025-01-28T00:00:00Z",
      ];
      const cases: ExportSchedule[] = [];
      for (const [anchorIndex, anchorAt] of anchors.entries()) {
        const atUtc = anchorAt.slice(11, 16);
        cases.push(
          ...[1, 31].map((interval) => ({
            ...schedule("tenant-a", `day-${String(anchorIndex)}-${String(interval)}`),
            anchorAt,
            cadence: { unit: "day" as const, interval, atUtc },
          })),
        );
      }
      for (const [anchorIndex, anchorAt] of anchors.slice(0, 4).entries()) {
        const atUtc = anchorAt.slice(11, 16);
        const weekday = new Date(anchorAt).getUTCDay();
        cases.push(
          ...[1, 12].map((interval) => ({
            ...schedule("tenant-a", `week-${String(anchorIndex)}-${String(interval)}`),
            anchorAt,
            cadence: { unit: "week" as const, interval, atUtc, weekday },
          })),
        );
      }
      const monthAnchors = [
        "2023-01-28T00:00:00Z",
        "2024-02-28T12:34:00Z",
        "2024-12-28T23:59:00Z",
        "2025-01-28T00:00:00Z",
        "2024-03-28T08:15:00Z",
      ];
      for (const [anchorIndex, anchorAt] of monthAnchors.entries()) {
        const atUtc = anchorAt.slice(11, 16);
        const dayOfMonth = Number(anchorAt.slice(8, 10));
        cases.push(
          ...[1, 12].map((interval) => ({
            ...schedule("tenant-a", `month-${String(anchorIndex)}-${String(interval)}`),
            anchorAt,
            cadence: { unit: "month" as const, interval, atUtc, dayOfMonth },
          })),
        );
      }
      const sample = cases.slice(0, 30);
      expect(sample).toHaveLength(30);
      for (const candidate of sample) {
        await repository.createSchedule("tenant-a", candidate, "2023-01-01T00:00:00.000Z");
        const sqlCandidate = await repository.listDueSchedules(
          "2030-01-01T00:00:00.000Z",
          "2029-12-31T00:00:00.000Z",
          1,
        );
        expect(sqlCandidate.schedules).toHaveLength(1);
        expect(sqlCandidate.schedules[0]?.dueAt).toBe(nextExportDueAt(candidate));
        await repository.removeSchedule("tenant-a", candidate.scheduleId);
      }
    } finally {
      database.close();
    }
  });

  it("persists a rebased completed boundary with a schedule time move", async () => {
    const database = new DatabaseSync(":memory:");
    try {
      applyMigrations(database);
      const repository = createD1ScheduledExportRepository(
        sqliteDatabase(database),
        memoryArchive(),
      );
      const current: ExportSchedule = {
        ...schedule("default"),
        cadence: { unit: "day", interval: 1, atUtc: "03:17" },
        anchorAt: "2026-08-01T03:17:00.000Z",
        lastCompletedPeriodEnd: "2026-08-02T03:17:00.000Z",
      };
      await repository.createSchedule("default", current);
      const replacement: ExportSchedule = {
        ...current,
        cadence: { unit: "day", interval: 1, atUtc: "12:00" },
        anchorAt: "2026-08-01T12:00:00.000Z",
        lastCompletedPeriodEnd: "2026-08-02T12:00:00.000Z",
      };

      await expect(repository.replaceSchedule("default", replacement)).resolves.toEqual(
        replacement,
      );
      expect(
        database
          .prepare(
            `SELECT at_utc, anchor_at, last_completed_period_end
             FROM export_schedule
             WHERE tenant_id = 'default' AND schedule_id = 'schedule-1'`,
          )
          .get(),
      ).toEqual({
        at_utc: "12:00",
        anchor_at: "2026-08-01T12:00:00.000Z",
        last_completed_period_end: "2026-08-02T12:00:00.000Z",
      });
    } finally {
      database.close();
    }
  });

  it("exposes a partially moved completed boundary for an ordinary repair update", async () => {
    const database = new DatabaseSync(":memory:");
    try {
      applyMigrations(database);
      const repository = createD1ScheduledExportRepository(
        sqliteDatabase(database),
        memoryArchive(),
      );
      const current: ExportSchedule = {
        ...schedule("default"),
        cadence: { unit: "day", interval: 1, atUtc: "03:17" },
        anchorAt: "2026-08-01T03:17:00.000Z",
        lastCompletedPeriodEnd: "2026-08-02T03:17:00.000Z",
      };
      await repository.createSchedule("default", current);
      database.exec(`
        UPDATE export_schedule
        SET at_utc = '12:00', anchor_at = '2026-08-01T12:00:00.000Z'
        WHERE tenant_id = 'default' AND schedule_id = 'schedule-1'
      `);

      const repaired = {
        ...current,
        cadence: { unit: "day", interval: 1, atUtc: "12:00" } as const,
        anchorAt: "2026-08-01T12:00:00.000Z",
        lastCompletedPeriodEnd: "2026-08-02T12:00:00.000Z",
      };
      await expect(repository.listSchedules("default")).resolves.toEqual([repaired]);
      await expect(repository.getSchedule("default", "schedule-1")).resolves.toEqual(repaired);
      await expect(repository.replaceSchedule("default", repaired)).resolves.toEqual(repaired);
      expect(
        database
          .prepare(
            `SELECT last_completed_period_end
             FROM export_schedule
             WHERE tenant_id = 'default' AND schedule_id = 'schedule-1'`,
          )
          .get(),
      ).toEqual({ last_completed_period_end: "2026-08-02T12:00:00.000Z" });
    } finally {
      database.close();
    }
  });

  it("isolates tenants, makes duplicate claims idempotent, and retries failures", async () => {
    const database = new DatabaseSync(":memory:");
    const archive = memoryArchive();
    try {
      applyMigrations(database);
      insertTenant(database, "tenant-b");
      const repository = createD1ScheduledExportRepository(sqliteDatabase(database), archive, {
        claimTimeoutMs: 60_000,
      });
      await repository.createSchedule("default", schedule("default"));
      await repository.createSchedule("tenant-b", schedule("tenant-b"));

      await expect(repository.listSchedules("default")).resolves.toHaveLength(1);
      const concurrentClaims = await Promise.all([
        repository.claimPeriod("default", "schedule-1", period.key, period.end),
        repository.claimPeriod("default", "schedule-1", period.key, period.end),
      ]);
      expect(concurrentClaims).toEqual([
        { state: "claimed", claimToken: expect.any(String) },
        { state: "already-running" },
      ]);
      const initialClaim = concurrentClaims[0];
      if (initialClaim.state !== "claimed") throw new Error("claim fixture was not acquired");

      await repository.failPeriod(
        "default",
        "schedule-1",
        period.key,
        initialClaim.claimToken,
        period.end,
        "generation failed",
      );
      expect(
        database
          .prepare(
            `SELECT state, completed_at, failed_at, failure_detail
             FROM export_run
             WHERE tenant_id = 'default' AND schedule_id = 'schedule-1'`,
          )
          .get(),
      ).toMatchObject({
        state: "failed",
        completed_at: null,
        failed_at: period.end,
        failure_detail: "generation failed",
      });
      await expect(
        repository.claimPeriod("default", "schedule-1", period.key, period.end),
      ).resolves.toMatchObject({
        state: "claimed",
      });
      await expect(repository.listRuns("default", "schedule-1")).resolves.toEqual([
        expect.objectContaining({
          tenantId: "default",
          scheduleId: "schedule-1",
          periodKey: period.key,
          state: "running",
          failedAt: null,
          failureDetail: null,
        }),
      ]);

      await expect(
        repository.claimPeriod("tenant-b", "schedule-1", period.key, period.end),
      ).resolves.toMatchObject({ state: "claimed" });
      await expect(repository.listSchedules("tenant-b")).resolves.toEqual([
        expect.objectContaining({ tenantId: "tenant-b" }),
      ]);
    } finally {
      database.close();
    }
  });

  it("rotates persistent early failures behind a never-attempted due schedule", async () => {
    const database = new DatabaseSync(":memory:");
    try {
      applyMigrations(database);
      const repository = createD1ScheduledExportRepository(
        sqliteDatabase(database),
        memoryArchive(),
      );
      for (let index = 1; index <= 5; index += 1) {
        await repository.createSchedule(
          "default",
          schedule("default", `schedule-${String(index)}`),
        );
      }
      const failingSource = {
        ...emptySource(),
        loadSnapshot: () => Promise.reject(new Error("persistent generation failure")),
      } satisfies ScheduledExportDataSource;

      const first = await runDueExportSchedules({
        tenantId: "default",
        now: new Date("2026-08-02T00:01:00.000Z"),
        maxClaims: 4,
        schedules: repository,
        artifacts: repository,
        source: failingSource,
      });
      const second = await runDueExportSchedules({
        tenantId: "default",
        now: new Date("2026-08-02T00:06:00.000Z"),
        maxClaims: 4,
        schedules: repository,
        artifacts: repository,
        source: failingSource,
      });

      expect(first.failures.map(({ scheduleId }) => scheduleId)).toEqual([
        "schedule-1",
        "schedule-2",
        "schedule-3",
        "schedule-4",
      ]);
      expect(second.failures.map(({ scheduleId }) => scheduleId)).toContain("schedule-5");
    } finally {
      database.close();
    }
  });

  it("fences a stale claimant from state and artifact mutation after takeover", async () => {
    const database = new DatabaseSync(":memory:");
    const archive = memoryArchive({ failDelete: true });
    try {
      applyMigrations(database);
      const repository = createD1ScheduledExportRepository(sqliteDatabase(database), archive, {
        claimTimeoutMs: 60_000,
      });
      await repository.createSchedule("default", schedule("default"));
      const oldClaim = await repository.claimPeriod(
        "default",
        "schedule-1",
        period.key,
        "2026-08-02T00:00:00.000Z",
      );
      if (oldClaim.state !== "claimed") throw new Error("old claim fixture was not acquired");
      await repository.put(
        "default",
        artifactDescriptor("technical"),
        textStream("old"),
        oldClaim.claimToken,
      );
      const previousRow = database.prepare("SELECT r2_key FROM export_artifact").get();
      if (typeof previousRow?.r2_key !== "string") throw new Error("previous key was not stored");
      const previousKey = previousRow.r2_key;
      const newClaim = await repository.claimPeriod(
        "default",
        "schedule-1",
        period.key,
        "2026-08-02T00:01:01.000Z",
      );
      if (oldClaim.state !== "claimed" || newClaim.state !== "claimed") {
        throw new Error("takeover fixture did not produce two claims");
      }

      await expect(
        repository.failPeriod(
          "default",
          "schedule-1",
          period.key,
          oldClaim.claimToken,
          period.end,
          "stale failure",
        ),
      ).rejects.toThrow("export failure did not transition a running period");
      await expect(
        repository.put(
          "default",
          artifactDescriptor("technical"),
          textStream("stale"),
          oldClaim.claimToken,
        ),
      ).rejects.toThrow("export artifact claim is no longer active");
      const artifact = await repository.put(
        "default",
        artifactDescriptor("technical"),
        textStream("current"),
        newClaim.claimToken,
      );
      expect(archive.has(previousKey)).toBe(true);
      expect(
        database
          .prepare("SELECT COUNT(*) AS count FROM export_artifact WHERE r2_key = ?")
          .get(previousKey),
      ).toEqual({ count: 0 });
      await repository.completePeriod(
        "default",
        "schedule-1",
        period.key,
        newClaim.claimToken,
        [artifact],
        period.end,
      );

      await expect(repository.listRuns("default", "schedule-1")).resolves.toEqual([
        expect.objectContaining({ state: "completed", failureDetail: null }),
      ]);
      const downloaded = await repository.get("default", artifact.artifactId);
      if (downloaded === null) throw new Error("current artifact was not published");
      await expect(new Response(downloaded.body).text()).resolves.toBe("current");
    } finally {
      database.close();
    }
  });

  it("races two full processor invocations through real persistence to one run and artifact set", async () => {
    const database = new DatabaseSync(":memory:");
    const archive = memoryArchive();
    try {
      applyMigrations(database);
      const repository = createD1ScheduledExportRepository(sqliteDatabase(database), archive);
      await repository.createSchedule("default", schedule("default"));

      const run = () =>
        runScheduledExports({
          now: new Date("2026-08-02T00:01:00.000Z"),
          schedules: repository,
          artifacts: repository,
          source: emptySource(),
        });
      const results = await Promise.all([run(), run()]);

      expect(
        results.reduce(
          (total, result) =>
            total +
            Object.values(result.results).reduce((count, tenant) => count + tenant.generated, 0),
          0,
        ),
      ).toBe(1);
      expect(database.prepare("SELECT COUNT(*) AS count FROM export_run").get()).toEqual({
        count: 1,
      });
      expect(database.prepare("SELECT COUNT(*) AS count FROM export_artifact").get()).toEqual({
        count: 4,
      });
    } finally {
      database.close();
    }
  });

  it("stores artifact metadata with its R2 key and readers consume the new tables", async () => {
    const database = new DatabaseSync(":memory:");
    const archive = memoryArchive();
    try {
      applyMigrations(database);
      const repository = createD1ScheduledExportRepository(sqliteDatabase(database), archive);
      await repository.createSchedule("default", schedule("default"));
      const claim = await repository.claimPeriod("default", "schedule-1", period.key, period.end);
      if (claim.state !== "claimed") throw new Error("artifact fixture claim was not acquired");

      const descriptor: ExportArtifactDescriptor = {
        tenantId: "default",
        scheduleId: "schedule-1",
        periodKey: period.key,
        kind: "json",
        filename: "scheduled-data.json",
        contentType: "application/json; charset=utf-8",
        createdAt: period.end,
      };
      const artifact = await repository.put(
        "default",
        descriptor,
        textStream("{}"),
        claim.claimToken,
      );
      const storedRow = database
        .prepare("SELECT r2_key FROM export_artifact WHERE tenant_id = ? AND artifact_id = ?")
        .get("default", artifact.artifactId);
      if (storedRow === undefined || typeof storedRow.r2_key !== "string") {
        throw new Error("artifact key fixture was not stored");
      }
      const storedKey = storedRow.r2_key;
      expect(storedKey).toBe(
        `exports/default/schedule-1/${encodeURIComponent(period.key)}/${claim.claimToken}/json-${artifact.artifactId}`,
      );
      expect(archive.has(storedKey)).toBe(true);

      await repository.completePeriod(
        "default",
        "schedule-1",
        period.key,
        claim.claimToken,
        [artifact],
        period.end,
      );
      await expect(
        repository.claimPeriod("default", "schedule-1", period.key, period.end),
      ).resolves.toEqual({ state: "already-completed" });
      if (repository.list === undefined) {
        throw new Error("artifact list reader is not mounted");
      }
      await expect(repository.list("default", "schedule-1")).resolves.toEqual([artifact]);
      const downloaded = await repository.get("default", artifact.artifactId);
      if (downloaded === null) {
        throw new Error("artifact body was not readable");
      }
      expect(downloaded.body).not.toBeNull();
      await expect(new Response(downloaded.body).text()).resolves.toBe("{}");

      if (
        repository.recordDeliveryAttempt === undefined ||
        repository.recordDeliveryFailure === undefined
      ) {
        throw new Error("scheduled export delivery recorders are not mounted");
      }
      database.exec(`
        INSERT INTO alert_channel (
          tenant_id, channel_id, kind, enabled, target, created_at,
          last_attempt_at, last_outcome, custom_headers_json
        ) VALUES (
          'default', 'email-primary', 'email', 1, 'operator@example.invalid',
          '2026-08-01T00:00:00.000Z', NULL, NULL, '[]'
        )
      `);
      await repository.recordDeliveryAttempt("default", "schedule-1", period.key, period.end, {
        eventId: null,
        digestId: null,
        notificationId: `scheduled-export:schedule-1:${period.key}`,
        channelId: "email-primary",
        attemptNumber: 1,
        outcome: "permanent-failure",
        statusCode: null,
        detail: "raw provider target must not persist",
      });
      expect(
        database
          .prepare(
            `SELECT event_id, digest_id, channel_id, idempotency_key, outcome, detail
             FROM alert_delivery_attempt
             WHERE tenant_id = 'default'`,
          )
          .get(),
      ).toEqual({
        event_id: null,
        digest_id: null,
        channel_id: "email-primary",
        idempotency_key: `scheduled-export:schedule-1:${period.key}`,
        outcome: "permanent-failure",
        detail: "Scheduled export delivery failed permanently.",
      });
      expect(
        database
          .prepare(
            `SELECT last_attempt_at, last_outcome
             FROM alert_channel
             WHERE tenant_id = 'default' AND channel_id = 'email-primary'`,
          )
          .get(),
      ).toEqual({
        last_attempt_at: period.end,
        last_outcome: "permanent-failure",
      });
      await repository.recordDeliveryFailure(
        "default",
        "schedule-1",
        period.key,
        period.end,
        "Email recipient is not permitted by the send binding.",
      );
      const storedDelivery: unknown = database
        .prepare(
          `SELECT state, failure_detail FROM export_run
           WHERE tenant_id = 'default' AND schedule_id = 'schedule-1'`,
        )
        .get();
      expect(storedDelivery).toMatchObject({
        state: "failed",
        failure_detail: "Email recipient is not permitted by the send binding.",
      });
      database.exec(`
        UPDATE alert_channel
        SET destination_version = 2,
            target_updated_at = '2026-08-03T00:00:00.000Z',
            last_attempt_at = NULL,
            last_outcome = NULL
        WHERE tenant_id = 'default' AND channel_id = 'email-primary'
      `);
      const nextPeriodKey = "2026-08-02T00:00:00.000Z/2026-08-03T00:00:00.000Z";
      const nextPeriodClaim = await repository.claimPeriod(
        "default",
        "schedule-1",
        nextPeriodKey,
        "2026-08-03T00:00:00.000Z",
      );
      if (nextPeriodClaim.state !== "claimed") {
        throw new Error("second period fixture claim was not acquired");
      }
      const nextArtifact = await repository.put(
        "default",
        {
          tenantId: "default",
          scheduleId: "schedule-1",
          periodKey: nextPeriodKey,
          kind: "json",
          filename: "scheduled-data.json",
          contentType: "application/json; charset=utf-8",
          createdAt: "2026-08-03T00:00:00.000Z",
        },
        textStream("{}"),
        nextPeriodClaim.claimToken,
      );
      await repository.completePeriod(
        "default",
        "schedule-1",
        nextPeriodKey,
        nextPeriodClaim.claimToken,
        [nextArtifact],
        "2026-08-03T00:00:00.000Z",
      );
      await repository.recordDeliveryAttempt(
        "default",
        "schedule-1",
        nextPeriodKey,
        "2026-08-03T00:01:00.000Z",
        {
          eventId: null,
          digestId: null,
          notificationId: `scheduled-export:schedule-1:${nextPeriodKey}`,
          channelId: "email-primary",
          attemptNumber: 1,
          outcome: "delivered",
          statusCode: null,
          detail: null,
          destinationVersion: 1,
        },
      );
      expect(
        database
          .prepare(
            `SELECT last_attempt_at, last_outcome
             FROM alert_channel
             WHERE tenant_id = 'default' AND channel_id = 'email-primary'`,
          )
          .get(),
      ).toEqual({
        last_attempt_at: null,
        last_outcome: null,
      });
    } finally {
      database.close();
    }
  });

  it("excludes one schema-valid monthly anchor mismatch before mapping due rows", async () => {
    const database = new DatabaseSync(":memory:");
    try {
      applyMigrations(database);
      insertTenant(database, "a-invalid");
      insertTenant(database, "z-good");
      const repository = createD1ScheduledExportRepository(
        sqliteDatabase(database),
        memoryArchive(),
      );
      await repository.createSchedule(
        "a-invalid",
        schedule("a-invalid", "schedule-1", {
          cadence: { unit: "month", interval: 1, atUtc: "00:00", dayOfMonth: 2 },
          anchorAt: "2026-08-02T00:00:00.000Z",
        }),
        "2026-08-01T00:00:00.000Z",
      );
      database
        .prepare("UPDATE export_schedule SET anchor_at = ? WHERE tenant_id = ? AND schedule_id = ?")
        .run("2026-08-01T00:00:00.000Z", "a-invalid", "schedule-1");
      await repository.createSchedule(
        "z-good",
        schedule("z-good", "schedule-1", { anchorAt: "2026-09-01T00:00:00.000Z" }),
        "2026-08-01T00:00:00.000Z",
      );

      const now = new Date("2026-09-02T00:01:00.000Z");
      const listing = await repository.listDueSchedules(
        now.toISOString(),
        "2026-09-01T23:46:00.000Z",
        16,
      );
      expect(listing.skippedInvalid).toBe(0);
      expect(listing.schedules.map(({ tenantId }) => tenantId)).toEqual(["z-good"]);

      const result = await runScheduledExports({
        schedules: repository,
        artifacts: repository,
        source: emptySource(),
        now,
      });
      expect(result.results["z-good"]?.generated).toBe(1);
      expect(result.skippedInvalid).toBe(0);
    } finally {
      database.close();
    }
  });

  it("keeps obsolete-cadence completions from hiding the seventeenth due tenant", async () => {
    const database = new DatabaseSync(":memory:");
    try {
      applyMigrations(database);
      const repository = createD1ScheduledExportRepository(
        sqliteDatabase(database),
        memoryArchive(),
      );

      for (let index = 0; index < 16; index += 1) {
        const tenantId = `obsolete-${String(index).padStart(2, "0")}`;
        insertTenant(database, tenantId);
        const original = schedule(tenantId, "schedule-1", {
          cadence: { unit: "day", interval: 1, atUtc: "00:00" },
          anchorAt: "2026-08-01T00:00:00.000Z",
        });
        await repository.createSchedule(tenantId, original, "2026-08-01T00:00:00.000Z");
        const claim = await repository.claimPeriod(
          tenantId,
          "schedule-1",
          period.key,
          "2026-08-01T00:01:00.000Z",
        );
        if (claim.state !== "claimed") throw new Error("obsolete-cadence claim was not acquired");

        await repository.replaceSchedule(
          tenantId,
          {
            ...original,
            cadence: { unit: "day", interval: 2, atUtc: "00:00" },
          },
          "2026-08-01T00:02:00.000Z",
        );
        await repository.completePeriod(
          tenantId,
          "schedule-1",
          period.key,
          claim.claimToken,
          [],
          period.end,
        );
      }

      insertTenant(database, "z-good");
      await repository.createSchedule(
        "z-good",
        schedule("z-good", "schedule-1", {
          cadence: { unit: "day", interval: 1, atUtc: "00:00" },
          anchorAt: "2026-08-03T00:00:00.000Z",
        }),
        "2026-08-03T00:00:00.000Z",
      );

      const now = new Date("2026-08-04T00:05:00.000Z");
      const listing = await repository.listDueSchedules(
        now.toISOString(),
        "2026-08-03T23:50:00.000Z",
        16,
      );
      expect(listing.schedules.map(({ tenantId }) => tenantId)).toEqual(["z-good"]);
      expect(listing.skippedInvalid).toBe(0);

      const result = await runScheduledExports({
        schedules: repository,
        artifacts: repository,
        source: emptySource(),
        now,
        maxClaims: 1,
      });
      expect(result.results["z-good"]?.generated).toBe(1);
      expect(result.skippedInvalid).toBe(0);
    } finally {
      database.close();
    }
  });

  it("keeps sixteen invalid monthly rows from occupying the due window", async () => {
    const database = new DatabaseSync(":memory:");
    try {
      applyMigrations(database);
      const repository = createD1ScheduledExportRepository(
        sqliteDatabase(database),
        memoryArchive(),
      );
      for (let index = 0; index < 16; index += 1) {
        const tenantId = `invalid-${String(index).padStart(2, "0")}`;
        insertTenant(database, tenantId);
        await repository.createSchedule(
          tenantId,
          schedule(tenantId, "schedule-1", {
            cadence: { unit: "month", interval: 1, atUtc: "00:00", dayOfMonth: 2 },
            anchorAt: "2026-08-02T00:00:00.000Z",
          }),
          "2026-08-01T00:00:00.000Z",
        );
        database
          .prepare(
            "UPDATE export_schedule SET anchor_at = ? WHERE tenant_id = ? AND schedule_id = ?",
          )
          .run("2026-08-01T00:00:00.000Z", tenantId, "schedule-1");
      }
      insertTenant(database, "z-good");
      await repository.createSchedule(
        "z-good",
        schedule("z-good", "schedule-1", { anchorAt: "2026-09-01T00:00:00.000Z" }),
        "2026-08-01T00:00:00.000Z",
      );

      const now = new Date("2026-09-02T00:01:00.000Z");
      const listing = await repository.listDueSchedules(
        now.toISOString(),
        "2026-09-01T23:46:00.000Z",
        16,
      );
      expect(listing.skippedInvalid).toBe(0);
      expect(listing.schedules).toHaveLength(1);
      expect(listing.schedules[0]).toMatchObject({ tenantId: "z-good", scheduleId: "schedule-1" });

      const result = await runScheduledExports({
        schedules: repository,
        artifacts: repository,
        source: emptySource(),
        now,
        maxClaims: 1,
      });
      expect(result.results["z-good"]?.generated).toBe(1);
    } finally {
      database.close();
    }
  });

  it("uses recovered boundaries before the due window and period key", async () => {
    const database = new DatabaseSync(":memory:");
    try {
      applyMigrations(database);
      const repository = createD1ScheduledExportRepository(
        sqliteDatabase(database),
        memoryArchive(),
      );
      for (let index = 0; index < 16; index += 1) {
        const tenantId = `legacy-${String(index).padStart(2, "0")}`;
        insertTenant(database, tenantId);
        await repository.createSchedule(
          tenantId,
          schedule(tenantId, "schedule-1", {
            cadence: { unit: "day", interval: 1, atUtc: "12:00" },
            anchorAt: "2026-07-01T12:00:00.000Z",
          }),
          "2026-07-01T00:00:00.000Z",
        );
        database
          .prepare(
            `UPDATE export_schedule SET last_completed_period_end = ?
             WHERE tenant_id = ? AND schedule_id = ?`,
          )
          .run("2026-07-02T03:00:00.000Z", tenantId, "schedule-1");
      }
      insertTenant(database, "z-good");
      await repository.createSchedule(
        "z-good",
        schedule("z-good", "schedule-1", {
          cadence: { unit: "day", interval: 1, atUtc: "04:00" },
          anchorAt: "2026-07-02T04:00:00.000Z",
        }),
        "2026-07-01T00:00:00.000Z",
      );

      const early = new Date("2026-07-03T04:05:00.000Z");
      const earlyListing = await repository.listDueSchedules(
        early.toISOString(),
        "2026-07-03T03:50:00.000Z",
        16,
      );
      expect(earlyListing.schedules.map(({ tenantId }) => tenantId)).toEqual(["z-good"]);
      expect(earlyListing.skippedInvalid).toBe(0);
      const earlyRun = await runScheduledExports({
        schedules: repository,
        artifacts: repository,
        source: emptySource(),
        now: early,
        maxClaims: 1,
      });
      expect(earlyRun.results["z-good"]?.generated).toBe(1);

      const dueAt = new Date("2026-07-03T12:05:00.000Z");
      const dueListing = await repository.listDueSchedules(
        dueAt.toISOString(),
        "2026-07-03T11:50:00.000Z",
        16,
      );
      expect(dueListing.schedules).toHaveLength(16);
      for (const candidate of dueListing.schedules) {
        expect(candidate.lastCompletedPeriodEnd).toBe("2026-07-02T12:00:00.000Z");
        expect(candidate.dueAt).toBe("2026-07-03T12:00:00.000Z");
        expect(calculateDueExportPeriod(candidate, dueAt)?.period).toEqual({
          key: "2026-07-02T12:00:00.000Z/2026-07-03T12:00:00.000Z",
          start: "2026-07-02T12:00:00.000Z",
          end: "2026-07-03T12:00:00.000Z",
        });
      }
      const dueRun = await runScheduledExports({
        schedules: repository,
        artifacts: repository,
        source: emptySource(),
        now: dueAt,
        maxClaims: 1,
      });
      expect(Object.values(dueRun.results).reduce((count, item) => count + item.generated, 0)).toBe(
        1,
      );
      expect(
        database.prepare("SELECT period_start, period_end FROM export_run").all(),
      ).toContainEqual({
        period_start: "2026-07-02T12:00:00.000Z",
        period_end: "2026-07-03T12:00:00.000Z",
      });
    } finally {
      database.close();
    }
  });

  it("matches JavaScript recovered period boundaries for twenty day, week, and month rows", async () => {
    const groups: readonly {
      readonly name: string;
      readonly count: number;
      readonly cadence: ExportSchedule["cadence"];
      readonly anchorAt: string;
      readonly storedBoundary: string;
      readonly recoveredStart: string;
      readonly dueAt: string;
      readonly now: string;
    }[] = [
      {
        name: "day",
        count: 7,
        cadence: { unit: "day", interval: 1, atUtc: "12:00" },
        anchorAt: "2026-08-01T12:00:00.000Z",
        storedBoundary: "2026-08-03T03:17:00.000Z",
        recoveredStart: "2026-08-03T12:00:00.000Z",
        dueAt: "2026-08-04T12:00:00.000Z",
        now: "2026-08-04T12:05:00.000Z",
      },
      {
        name: "week",
        count: 7,
        cadence: { unit: "week", interval: 1, atUtc: "12:00", weekday: 1 },
        anchorAt: "2026-07-27T12:00:00.000Z",
        storedBoundary: "2026-08-03T03:17:00.000Z",
        recoveredStart: "2026-08-03T12:00:00.000Z",
        dueAt: "2026-08-10T12:00:00.000Z",
        now: "2026-08-10T12:05:00.000Z",
      },
      {
        name: "month",
        count: 6,
        cadence: { unit: "month", interval: 1, atUtc: "12:00", dayOfMonth: 2 },
        anchorAt: "2026-08-02T12:00:00.000Z",
        storedBoundary: "2026-09-02T03:17:00.000Z",
        recoveredStart: "2026-09-02T12:00:00.000Z",
        dueAt: "2026-10-02T12:00:00.000Z",
        now: "2026-10-02T12:05:00.000Z",
      },
    ];
    let recoveredCount = 0;
    for (const group of groups) {
      const database = new DatabaseSync(":memory:");
      try {
        applyMigrations(database);
        insertTenant(database, "tenant-a");
        const repository = createD1ScheduledExportRepository(
          sqliteDatabase(database),
          memoryArchive(),
        );
        for (let index = 0; index < group.count; index += 1) {
          const scheduleId = `recovered-${group.name}-${String(index).padStart(2, "0")}`;
          await repository.createSchedule(
            "tenant-a",
            schedule("tenant-a", scheduleId, {
              cadence: group.cadence,
              anchorAt: group.anchorAt,
            }),
            "2026-07-01T00:00:00.000Z",
          );
          database
            .prepare(
              `UPDATE export_schedule SET last_completed_period_end = ?
               WHERE tenant_id = ? AND schedule_id = ?`,
            )
            .run(group.storedBoundary, "tenant-a", scheduleId);
        }

        const now = new Date(group.now);
        const listing = await repository.listDueSchedules(
          group.now,
          new Date(now.getTime() - 15 * 60_000).toISOString(),
          16,
        );
        expect(listing.skippedInvalid).toBe(0);
        expect(listing.schedules).toHaveLength(group.count);
        for (const candidate of listing.schedules) {
          expect(candidate.lastCompletedPeriodEnd).toBe(group.recoveredStart);
          expect(candidate.dueAt).toBe(group.dueAt);
          expect(calculateDueExportPeriod(candidate, now)?.period).toEqual({
            key: `${group.recoveredStart}/${group.dueAt}`,
            start: group.recoveredStart,
            end: group.dueAt,
          });
        }
        recoveredCount += listing.schedules.length;
      } finally {
        database.close();
      }
    }
    expect(recoveredCount).toBeGreaterThanOrEqual(20);
  });

  it("counts SQL-admitted invalid rows and shows they occupy all sixteen candidates", async () => {
    const database = new DatabaseSync(":memory:");
    try {
      applyMigrations(database);
      const repository = createD1ScheduledExportRepository(
        sqliteDatabase(database),
        memoryArchive(),
      );
      for (let index = 0; index < 16; index += 1) {
        const tenantId = `a-residual-${String(index).padStart(2, "0")}`;
        insertTenant(database, tenantId);
        await repository.createSchedule(
          tenantId,
          schedule(tenantId, "schedule-1", {
            cadence: { unit: "day", interval: 1, atUtc: "00:00" },
            anchorAt: "2026-08-01T00:00:00.000Z",
          }),
          "2026-08-01T00:00:00.000Z",
        );
        database
          .prepare(
            `UPDATE export_schedule SET email_channel_id = ?
             WHERE tenant_id = ? AND schedule_id = ?`,
          )
          .run("NOT_A_CHANNEL!", tenantId, "schedule-1");
        // Direct fixture SQL bypasses application validation to exercise the residual schema state.
      }
      insertTenant(database, "z-good");
      await repository.createSchedule(
        "z-good",
        schedule("z-good", "schedule-1", {
          cadence: { unit: "day", interval: 31, atUtc: "00:00" },
          anchorAt: "2026-07-04T00:00:00.000Z",
        }),
        "2026-08-01T00:00:00.000Z",
      );

      const now = new Date("2026-08-04T00:05:00.000Z");
      const listing = await repository.listDueSchedules(
        now.toISOString(),
        "2026-08-03T23:50:00.000Z",
        16,
      );
      expect(listing.schedules).toEqual([]);
      expect(listing.skippedInvalid).toBe(16);

      const result = await runScheduledExports({
        schedules: repository,
        artifacts: repository,
        source: emptySource(),
        now,
        maxClaims: 1,
      });
      expect(result.skippedInvalid).toBe(16);
      expect(result.skippedNotDue).toBe(0);
      expect(result.results["z-good"]).toBeUndefined();
      expect(database.prepare("SELECT COUNT(*) AS count FROM export_run").get()).toEqual({
        count: 0,
      });
    } finally {
      database.close();
    }
  });

  it("canonicalizes anchors and boundaries stored with or without milliseconds", async () => {
    const database = new DatabaseSync(":memory:");
    try {
      applyMigrations(database);
      insertTenant(database, "anchor-without-ms");
      insertTenant(database, "boundary-without-ms");
      const repository = createD1ScheduledExportRepository(
        sqliteDatabase(database),
        memoryArchive(),
      );
      await repository.createSchedule(
        "anchor-without-ms",
        schedule("anchor-without-ms", "schedule-1", { anchorAt: "2026-08-01T00:00:00.000Z" }),
        "2026-07-01T00:00:00.000Z",
      );
      database
        .prepare("UPDATE export_schedule SET anchor_at = ? WHERE tenant_id = ?")
        .run("2026-08-01T00:00:00Z", "anchor-without-ms");
      await repository.createSchedule(
        "boundary-without-ms",
        schedule("boundary-without-ms", "schedule-1", {
          anchorAt: "2026-07-31T00:00:00.000Z",
          lastCompletedPeriodEnd: "2026-08-01T00:00:00.000Z",
        }),
        "2026-07-01T00:00:00.000Z",
      );
      database
        .prepare("UPDATE export_schedule SET last_completed_period_end = ? WHERE tenant_id = ?")
        .run("2026-08-01T00:00:00Z", "boundary-without-ms");

      const now = new Date("2026-08-02T00:01:00.000Z");
      let generated = 0;
      for (let invocation = 0; invocation < 3; invocation += 1) {
        const result = await runScheduledExports({
          schedules: repository,
          artifacts: repository,
          source: emptySource(),
          now,
          maxClaims: 1,
        });
        generated += Object.values(result.results).reduce(
          (count, item) => count + item.generated,
          0,
        );
      }
      expect(generated).toBe(2);
      expect(
        database.prepare("SELECT tenant_id, period_key FROM export_run ORDER BY tenant_id").all(),
      ).toEqual([
        {
          tenant_id: "anchor-without-ms",
          period_key: "2026-08-01T00:00:00.000Z/2026-08-02T00:00:00.000Z",
        },
        {
          tenant_id: "boundary-without-ms",
          period_key: "2026-08-01T00:00:00.000Z/2026-08-02T00:00:00.000Z",
        },
      ]);
    } finally {
      database.close();
    }
  });

  it("serves three due tenants within three invocations at the one-claim cap", async () => {
    const database = new DatabaseSync(":memory:");
    try {
      applyMigrations(database);
      const repository = createD1ScheduledExportRepository(
        sqliteDatabase(database),
        memoryArchive(),
      );
      for (const tenantId of ["tenant-a", "tenant-b", "tenant-c"]) {
        insertTenant(database, tenantId);
        await repository.createSchedule(
          tenantId,
          schedule(tenantId, "schedule-1", { anchorAt: "2026-08-01T00:00:00.000Z" }),
          "2026-08-01T00:00:00.000Z",
        );
      }

      const generatedTenants: string[] = [];
      for (let invocation = 0; invocation < 3; invocation += 1) {
        const result = await runScheduledExports({
          schedules: repository,
          artifacts: repository,
          source: emptySource(),
          now: new Date("2026-08-02T00:01:00.000Z"),
          maxClaims: MAX_SCHEDULED_EXPORT_CLAIMS,
        });
        expect(Object.values(result.results).reduce((count, item) => count + item.claimed, 0)).toBe(
          1,
        );
        generatedTenants.push(
          ...Object.entries(result.results)
            .filter(([, item]) => item.generated === 1)
            .map(([tenantId]) => tenantId),
        );
      }
      expect(MAX_SCHEDULED_EXPORT_CLAIMS).toBe(1);
      expect(generatedTenants.sort()).toEqual(["tenant-a", "tenant-b", "tenant-c"]);
      expect(database.prepare("SELECT COUNT(*) AS count FROM export_run").get()).toEqual({
        count: 3,
      });
    } finally {
      database.close();
    }
  });
});

function schedule(
  tenantId: string,
  scheduleId = "schedule-1",
  overrides: Partial<ExportSchedule> = {},
): ExportSchedule {
  return {
    scheduleId,
    tenantId,
    scope: { kind: "all-domains" },
    cadence: { unit: "day", interval: 1, atUtc: "00:00" },
    anchorAt: "2026-08-01T00:00:00Z",
    enabled: true,
    lastCompletedPeriodEnd: null,
    emailChannelId: null,
    ...overrides,
  };
}

function artifactDescriptor(kind: ExportArtifactDescriptor["kind"]): ExportArtifactDescriptor {
  return {
    tenantId: "default",
    scheduleId: "schedule-1",
    periodKey: period.key,
    kind,
    filename: `scheduled-${kind}.txt`,
    contentType: "text/plain; charset=utf-8",
    createdAt: period.end,
  };
}

async function completeArtifact(
  repository: ReturnType<typeof createD1ScheduledExportRepository>,
  tenantId: string,
  kind: ExportArtifactDescriptor["kind"],
) {
  const claim = await repository.claimPeriod(tenantId, "schedule-1", period.key, period.end);
  if (claim.state !== "claimed") throw new Error("artifact fixture claim was not acquired");
  const artifact = await repository.put(
    tenantId,
    { ...artifactDescriptor(kind), tenantId },
    textStream(`payload-${tenantId}-${kind}`),
    claim.claimToken,
  );
  await repository.completePeriod(
    tenantId,
    "schedule-1",
    period.key,
    claim.claimToken,
    [artifact],
    period.end,
  );
  return artifact;
}

function emptySource(): ScheduledExportDataSource {
  return {
    loadSnapshot(_tenantId, scope, exportPeriod) {
      return Promise.resolve({
        scope,
        period: exportPeriod,
        generatedAt: exportPeriod.end,
        totals: {
          messageCount: 0,
          alignedMessageCount: 0,
          failedMessageCount: 0,
          reportCount: 0,
          domainsTotal: 0,
          domainsChecked: 0,
        },
        reportInclusion: { defaultIncludedReportCount: 0, operatorIncludedReportCount: 0 },
        complianceTrend: {
          direction: "unavailable" as const,
          startScore: null,
          endScore: null,
          domainsCompared: 0,
        },
        previousPeriod: {
          period: exportPeriod,
          messageCount: null,
          alignedPassRate: null,
          reportCount: null,
        },
        topSources: [],
        domains: [],
        findings: [],
        changes: [],
      });
    },
    streamExportRows() {
      return Promise.resolve({
        async *[Symbol.asyncIterator]() {
          await Promise.resolve();
          yield* [];
        },
      });
    },
  };
}

function applyMigrations(database: DatabaseSync): void {
  loadMigrations(database);
}

function insertTenant(database: DatabaseSync, tenantId: string): void {
  database
    .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
    .run(tenantId, tenantId, "2026-08-01T00:00:00.000Z");
}

function sqliteDatabase(database: DatabaseSync): ExportPersistenceDatabase {
  return {
    all(query) {
      return Promise.resolve(database.prepare(query.sql).all(...(query.params as SQLInputValue[])));
    },
    first(query) {
      return Promise.resolve(
        database.prepare(query.sql).get(...(query.params as SQLInputValue[])) ?? null,
      );
    },
    async batch(queries) {
      await Promise.resolve();
      database.exec("BEGIN");
      try {
        const results = queries.map((query) =>
          database.prepare(query.sql).all(...(query.params as SQLInputValue[])),
        );
        database.exec("COMMIT");
        return results;
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

async function sweepSqliteKey(
  database: DatabaseSync,
  archive: ReturnType<typeof memoryArchive>,
  key: string,
) {
  const listedArchive = {
    ...archive,
    list: () =>
      Promise.resolve({
        objects: [{ key, uploaded: new Date("2026-08-01T00:00:00.000Z") }],
        delimitedPrefixes: [],
        truncated: false,
      }),
  } as unknown as R2Bucket;
  const d1 = {
    prepare(sql: string) {
      return {
        bind(...params: SQLInputValue[]) {
          return {
            first: () => Promise.resolve(database.prepare(sql).get(...params) ?? null),
          };
        },
      };
    },
  } as unknown as D1Database;
  const cache = {
    get: () => Promise.resolve(null),
    put: () => Promise.resolve(),
    delete: () => Promise.resolve(),
  } as unknown as KVNamespace;
  return sweepUnreachableExportPayloads({
    archive: listedArchive,
    database: d1,
    cache,
    now: new Date("2026-09-25T00:00:00.000Z"),
  });
}

function memoryArchive(options: { readonly failDelete?: boolean } = {}): R2Bucket & {
  has(key: string): boolean;
  readonly deletedKeys: readonly string[];
  readonly deleteCalls: readonly (readonly string[])[];
} {
  const values = new Map<string, Uint8Array>();
  const deletedKeys: string[] = [];
  const deleteCalls: string[][] = [];
  return {
    head: () => Promise.resolve(null),
    async put(key, value) {
      const bytes = await new Response(value as BodyInit).arrayBuffer();
      values.set(key, new Uint8Array(bytes));
      return { size: bytes.byteLength } as R2Object;
    },
    get(key) {
      const value = values.get(key);
      if (value === undefined) return Promise.resolve(null);
      return Promise.resolve({
        body: new Response(value).body,
      } as R2ObjectBody);
    },
    createMultipartUpload: () => Promise.reject(new Error("not used")),
    resumeMultipartUpload: () => {
      throw new Error("not used");
    },
    async delete(key) {
      const keys = typeof key === "string" ? [key] : key;
      deleteCalls.push([...keys]);
      deletedKeys.push(...keys);
      if (options.failDelete === true) throw new Error("R2 deletion failed");
      for (const item of keys) values.delete(item);
    },
    list: () =>
      Promise.resolve({
        objects: [],
        delimitedPrefixes: [],
        truncated: false,
      }),
    has: (key) => values.has(key),
    deletedKeys,
    deleteCalls,
  };
}

function textStream(value: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(value));
      controller.close();
    },
  });
}
