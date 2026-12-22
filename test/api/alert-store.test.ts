import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, URL } from "node:url";

import { describe, expect, it, vi } from "vitest";

import {
  type AlertDatabase,
  type AlertQuery,
  createAlertRepository,
} from "../../src/alerting/repository";
import {
  type AlertChannelTestDelivery,
  type AlertStoreDatabase,
  createAlertApiStore,
  createAlertChannelTestAttemptStore,
} from "../../src/api/alert-store";

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));
const now = "2026-08-19T14:00:00.000Z";

describe("alert API store", () => {
  it("rejects an invalid channel-test attempt before issuing SQL", async () => {
    let batchCalls = 0;
    const attempts = createAlertChannelTestAttemptStore({
      all: () => Promise.reject(new Error("database must not be called")),
      first: () => Promise.reject(new Error("database must not be called")),
      batch: () => {
        batchCalls += 1;
        return Promise.reject(new Error("database must not be called"));
      },
    });

    await expect(
      attempts.appendAttempt("default", {
        attemptId: "invalid-time",
        eventId: null,
        digestId: null,
        channelId: "primary",
        attemptNumber: 1,
        at: "2026-08-19T14:00:00Z",
        outcome: "delivered",
        statusCode: 204,
        detail: null,
      }),
    ).rejects.toThrow("alert attempt is invalid");
    expect(batchCalls).toBe(0);
  });

  it("merges mutable rule fields while preserving frozen schedule state", async () => {
    const sqlite = migratedDatabase();
    try {
      addTenant(sqlite, "tenant-b");
      const ruleId = seededRuleId(sqlite);
      const foreignRuleId = addRule(sqlite, "tenant-b", "foreign-rule", {
        severity: "info",
      });
      const store = apiStore(sqlite);

      const updated = await store.updateRule("default", ruleId, {
        enabled: false,
        severity: "warn",
        delivery: "digest",
        scope: ["example.invalid"],
        channelIds: ["primary"],
        threshold: 12,
        parameters: { consecutiveRuns: 3 },
      });

      expect(updated).toMatchObject({
        ruleId,
        enabled: false,
        severity: "warn",
        config: {
          configVersion: 1,
          delivery: "digest",
          scope: ["example.invalid"],
          channelIds: ["primary"],
          threshold: 12,
          parameters: { severity: "warn", consecutiveRuns: 3 },
        },
      });
      expect(updated?.config.evaluationIntervalSeconds).toBe(3600);
      expect(updated?.config.dedupeWindowSeconds).toBe(86400);
      expect(updated?.config.suppressions).toEqual([]);
      expect(
        sqlite
          .prepare(
            `SELECT is_enabled, config_json, updated_at FROM alert_rule
             WHERE tenant_id = 'default' AND id = ?`,
          )
          .get(ruleId),
      ).toMatchObject({ is_enabled: 0, updated_at: now });

      await expect(
        store.updateRule("default", foreignRuleId, { enabled: false }),
      ).resolves.toBeNull();
      expect(
        sqlite
          .prepare(
            `SELECT is_enabled FROM alert_rule
             WHERE tenant_id = 'tenant-b' AND id = ?`,
          )
          .get(foreignRuleId),
      ).toEqual({ is_enabled: 1 });
    } finally {
      sqlite.close();
    }
  });

  it("keeps no-report scope fixed and requires a valid interval and channel before enabling", async () => {
    const sqlite = migratedDatabase();
    try {
      const ruleId = addNoReportRule(sqlite, "default", "example.invalid");
      const store = apiStore(sqlite);

      await expect(store.updateRule("default", ruleId, { enabled: true })).rejects.toThrow(
        "an enabled no-report rule requires at least one delivery channel",
      );
      await expect(
        store.updateRule("default", ruleId, { scope: ["other.invalid"] }),
      ).rejects.toThrow("no-report rule scope must match its subject domain");
      await expect(
        store.updateRule("default", ruleId, {
          parameters: { expectedReportIntervalSeconds: 0 },
        }),
      ).rejects.toThrow(
        "expectedReportIntervalSeconds must be a whole number from 1 through 31536000",
      );

      const updated = await store.updateRule("default", ruleId, {
        channelIds: ["primary"],
        enabled: true,
        parameters: { expectedReportIntervalSeconds: 172_800 },
      });
      expect(updated).toMatchObject({
        ruleId,
        ruleType: "no-report",
        subjectDomain: "example.invalid",
        enabled: true,
        config: {
          scope: ["example.invalid"],
          channelIds: ["primary"],
          parameters: {
            expectedReportIntervalSeconds: 172_800,
            severity: "warn",
          },
        },
      });
    } finally {
      sqlite.close();
    }
  });

  it("updates every registered domain-scoped rule type", async () => {
    const sqlite = migratedDatabase();
    try {
      const store = apiStore(sqlite);
      for (const ruleType of [
        "registration-change",
        "dependency-failure",
        "lockdown-drift",
        "inbound-spoof-observed",
      ]) {
        const ruleId = addDomainRule(sqlite, "default", ruleType, "example.invalid");
        await expect(store.updateRule("default", ruleId, { enabled: true })).resolves.toMatchObject(
          {
            ruleId,
            ruleType,
            subjectDomain: "example.invalid",
            enabled: true,
          },
        );
      }
    } finally {
      sqlite.close();
    }
  });

  it("rejects removing the last channel from an enabled no-report rule", async () => {
    const sqlite = migratedDatabase();
    try {
      const ruleId = addNoReportRule(sqlite, "default", "example.invalid", ["primary"], true);
      const store = apiStore(sqlite);
      await store.createChannel("default", {
        channelId: "primary",
        kind: "email",
        target: "operator@example.invalid",
      });

      await expect(store.deleteChannel("default", "primary")).rejects.toThrow(
        "an enabled no-report rule must retain at least one delivery channel",
      );
      expect(ruleChannels(sqlite, "default", ruleId)).toEqual(["primary"]);
      expect(
        sqlite
          .prepare(
            `SELECT 1 AS present FROM alert_channel
             WHERE tenant_id = 'default' AND channel_id = 'primary'`,
          )
          .get(),
      ).toEqual({ present: 1 });
    } finally {
      sqlite.close();
    }
  });

  it("does not treat a stale no-report channel reference as a channel deletion", async () => {
    const sqlite = migratedDatabase();
    try {
      const ruleId = addNoReportRule(sqlite, "default", "example.invalid", ["missing"], true);
      const store = apiStore(sqlite);

      await expect(store.deleteChannel("default", "missing")).resolves.toBeNull();
      expect(ruleChannels(sqlite, "default", ruleId)).toEqual(["missing"]);
    } finally {
      sqlite.close();
    }
  });

  it("returns a full target only for the owning tenant's email channels", async () => {
    const sqlite = migratedDatabase();
    try {
      addTenant(sqlite, "tenant-b");
      const store = apiStore(sqlite);
      const created = await store.createChannel("default", {
        channelId: "primary",
        kind: "webhook",
        target: "https://hooks.example.com/private/path?token=secret",
      });
      const createdEmail = await store.createChannel("default", {
        channelId: "mail",
        kind: "email",
        target: "operator@example.invalid",
      });
      await store.createChannel("tenant-b", {
        channelId: "primary",
        kind: "email",
        target: "operator@example.invalid",
      });

      expect(created).toEqual({
        channelId: "primary",
        kind: "webhook",
        enabled: true,
        targetPreview: "https://hooks.example.com/••••••••",
        createdAt: now,
        lastAttemptAt: null,
        lastOutcome: null,
      });
      expect(JSON.stringify(created)).not.toContain("secret");
      expect(createdEmail).toMatchObject({
        channelId: "mail",
        kind: "email",
        target: "operator@example.invalid",
      });
      await expect(store.listChannels("default")).resolves.toEqual([createdEmail, created]);
      expect(
        sqlite
          .prepare(
            `SELECT target FROM alert_channel
             WHERE tenant_id = 'default' AND channel_id = 'primary'`,
          )
          .get(),
      ).toEqual({
        target: "https://hooks.example.com/private/path?token=secret",
      });
    } finally {
      sqlite.close();
    }
  });

  it.each([
    "http://hooks.example.invalid/private",
    "https://127.0.0.1/private",
    "https://169.254.169.254/private",
    "https://[::1]/private",
    "https://[fe80::1]/private",
  ])("rejects an unsafe webhook target at the store boundary: %s", async (target) => {
    const sqlite = migratedDatabase();
    try {
      await expect(
        apiStore(sqlite).createChannel("default", {
          channelId: "primary",
          kind: "webhook",
          target,
        }),
      ).rejects.toThrow("delivery channel is invalid");
      expect(sqlite.prepare("SELECT COUNT(*) AS count FROM alert_channel").get()).toEqual({
        count: 0,
      });
    } finally {
      sqlite.close();
    }
  });

  it("rejects an enabled external channel outside the configured approval set", async () => {
    const sqlite = migratedDatabase();
    try {
      await expect(
        apiStore(sqlite).createChannel("default", {
          channelId: "public-echo",
          kind: "webhook",
          target: "https://public-echo.example.com/alert",
        }),
      ).rejects.toThrow("delivery channel is invalid");
      expect(sqlite.prepare("SELECT COUNT(*) AS count FROM alert_channel").get()).toEqual({
        count: 0,
      });
    } finally {
      sqlite.close();
    }
  });

  it("atomically deletes a channel and detaches it from every tenant rule", async () => {
    const sqlite = migratedDatabase();
    try {
      addTenant(sqlite, "tenant-b");
      const firstRule = seededRuleId(sqlite);
      const secondRule = seededRuleId(sqlite, 1);
      const foreignRule = addRule(sqlite, "tenant-b", "foreign-rule", {
        channelIds: ["primary"],
      });
      setRuleChannels(sqlite, "default", firstRule, ["primary", "backup"]);
      setLegacyRuleChannels(sqlite, "default", secondRule, ["primary"]);
      const store = apiStore(sqlite);
      await store.createChannel("default", {
        channelId: "primary",
        kind: "email",
        target: "operator@example.invalid",
      });
      await store.createChannel("tenant-b", {
        channelId: "primary",
        kind: "email",
        target: "foreign@example.invalid",
      });

      const deleted = await store.deleteChannel("default", "primary");

      expect(deleted).toMatchObject({
        channel: { channelId: "primary" },
        detachedFromRules: [firstRule, secondRule],
      });
      expect(ruleChannels(sqlite, "default", firstRule)).toEqual(["backup"]);
      expect(ruleChannels(sqlite, "default", secondRule)).toEqual([]);
      expect(ruleConfig(sqlite, "default", secondRule)).not.toHaveProperty("channels");
      expect(ruleChannels(sqlite, "tenant-b", foreignRule)).toEqual(["primary"]);
      expect(
        sqlite
          .prepare(
            `SELECT target FROM alert_channel
             WHERE tenant_id = 'tenant-b' AND channel_id = 'primary'`,
          )
          .get(),
      ).toEqual({ target: "foreign@example.invalid" });
      await expect(store.deleteChannel("default", "missing")).resolves.toBeNull();
    } finally {
      sqlite.close();
    }
  });

  it("rolls back every detachment when the atomic batch fails", async () => {
    const sqlite = migratedDatabase();
    try {
      const ruleId = seededRuleId(sqlite);
      setRuleChannels(sqlite, "default", ruleId, ["primary"]);
      const database = sqliteStoreDatabase(sqlite, { failBatchAt: 1 });
      const store = createAlertApiStore(
        database,
        createAlertRepository(sqliteAlertDatabase(sqlite)),
        successfulTestDelivery(),
        { now: () => new Date(now) },
      );
      sqlite.exec(`
        INSERT INTO alert_channel
          (tenant_id, channel_id, kind, enabled, target, created_at,
           last_attempt_at, last_outcome)
        VALUES
          ('default', 'primary', 'email', 1, 'operator@example.invalid',
           '${now}', NULL, NULL)
      `);

      await expect(store.deleteChannel("default", "primary")).rejects.toThrow(
        "injected batch failure",
      );
      expect(ruleChannels(sqlite, "default", ruleId)).toEqual(["primary"]);
      expect(
        sqlite
          .prepare(
            `SELECT 1 AS present FROM alert_channel
             WHERE tenant_id = 'default' AND channel_id = 'primary'`,
          )
          .get(),
      ).toEqual({ present: 1 });
    } finally {
      sqlite.close();
    }
  });

  it("deletes a channel when an unrelated legacy rule has scalar channels", async () => {
    const sqlite = migratedDatabase();
    try {
      const ruleId = seededRuleId(sqlite);
      const config = ruleConfig(sqlite, "default", ruleId);
      sqlite
        .prepare(
          `UPDATE alert_rule SET config_json = ?
           WHERE tenant_id = 'default' AND id = ?`,
        )
        .run(
          JSON.stringify({
            ...config,
            channelIds: undefined,
            channels: "invalid",
          }),
          ruleId,
        );
      const store = apiStore(sqlite);
      await store.createChannel("default", {
        channelId: "primary",
        kind: "email",
        target: "operator@example.invalid",
      });

      await expect(store.deleteChannel("default", "primary")).resolves.toEqual(
        expect.objectContaining({ detachedFromRules: [] }),
      );
      expect(
        sqlite
          .prepare(
            `SELECT 1 AS present FROM alert_channel
             WHERE tenant_id = 'default' AND channel_id = 'primary'`,
          )
          .get(),
      ).toBeUndefined();
    } finally {
      sqlite.close();
    }
  });

  it("delegates tenant history and joins digest members and attempts", async () => {
    const sqlite = migratedDatabase();
    try {
      addTenant(sqlite, "tenant-b");
      const repository = createAlertRepository(sqliteAlertDatabase(sqlite));
      const listHistory = vi.spyOn(repository, "listHistory");
      const store = createAlertApiStore(
        sqliteStoreDatabase(sqlite),
        repository,
        successfulTestDelivery(),
        { now: () => new Date(now) },
      );
      const event = await repository.createEvent("default", {
        ruleId: seededRuleId(sqlite),
        eventKey: null,
        policyDomain: "example.invalid",
        eventType: "digest-member",
        severity: "warn",
        detail: null,
        createdAt: now,
        deliveryState: "digested",
      });
      sqlite
        .prepare(
          `INSERT INTO alert_digest
             (tenant_id, digest_id, channel_id, period_start, period_end, state)
           VALUES
             ('default', 'digest-1', 'primary', '2026-08-18T00:00:00.000Z',
              NULL, 'open'),
             ('tenant-b', 'digest-1', 'foreign', '2026-08-18T00:00:00.000Z',
              '2026-08-19T00:00:00.000Z', 'pending')`,
        )
        .run();
      await expect(store.listDigests("default", 10)).resolves.toEqual([]);
      sqlite
        .prepare(
          `INSERT INTO alert_digest_member
             (tenant_id, digest_id, event_id, channel_id)
           VALUES ('default', 'digest-1', ?, 'primary')`,
        )
        .run(event.eventId);
      sqlite.exec(`
        UPDATE alert_digest
        SET period_end = '2026-08-19T00:00:00.000Z', state = 'failed'
        WHERE tenant_id = 'default' AND digest_id = 'digest-1';
        INSERT INTO alert_delivery_attempt
          (tenant_id, attempt_id, event_id, digest_id, channel_id,
           attempt_number, at, outcome, status_code, detail)
        VALUES
          ('default', 'attempt-1', NULL, 'digest-1', 'primary', 1,
           '2026-08-19T00:01:00.000Z', 'retryable-failure', 503,
           'Temporary response')
      `);

      await store.listHistory("default", { severity: "warn", limit: 10 });
      expect(listHistory).toHaveBeenCalledWith("default", {
        severity: "warn",
        limit: 10,
      });
      await expect(store.listDigests("default", 10)).resolves.toEqual([
        {
          digestId: "digest-1",
          channelId: "primary",
          periodStart: "2026-08-18T00:00:00.000Z",
          periodEnd: "2026-08-19T00:00:00.000Z",
          eventIds: [event.eventId],
          state: "failed",
          attempts: [
            {
              attemptId: "attempt-1",
              eventId: null,
              digestId: "digest-1",
              channelId: "primary",
              attemptNumber: 1,
              at: "2026-08-19T00:01:00.000Z",
              outcome: "retryable-failure",
              statusCode: 503,
              detail: "Temporary response",
            },
          ],
        },
      ]);
    } finally {
      sqlite.close();
    }
  });

  it("passes one tenant channel credential to injected test delivery", async () => {
    const sqlite = migratedDatabase();
    try {
      addTenant(sqlite, "tenant-b");
      const test = vi.fn<AlertChannelTestDelivery["test"]>(() =>
        Promise.resolve({
          attemptId: "test-attempt",
          eventId: null,
          digestId: null,
          channelId: "primary",
          attemptNumber: 1,
          at: now,
          outcome: "delivered",
          statusCode: 204,
          detail: null,
        }),
      );
      const store = apiStore(sqlite, { test });
      await store.createChannel("default", {
        channelId: "primary",
        kind: "webhook",
        target: "https://hooks.example.com/private",
      });
      await store.createChannel("tenant-b", {
        channelId: "primary",
        kind: "webhook",
        target: "https://foreign.example.com/private",
      });

      await expect(store.testChannel("default", "primary")).resolves.toMatchObject({
        attemptId: "test-attempt",
      });
      expect(test).toHaveBeenCalledWith("default", {
        channelId: "primary",
        kind: "webhook",
        target: "https://hooks.example.com/private",
      });
      await expect(store.testChannel("default", "missing")).resolves.toBeNull();
      expect(test).toHaveBeenCalledTimes(1);
    } finally {
      sqlite.close();
    }
  });

  it("persists a channel test attempt and refreshes the channel summary atomically", async () => {
    const sqlite = migratedDatabase();
    try {
      const store = apiStore(sqlite);
      await store.createChannel("default", {
        channelId: "primary",
        kind: "teams",
        target: "https://teams.example.com/incoming",
      });
      const attempts = createAlertChannelTestAttemptStore(sqliteStoreDatabase(sqlite));

      await expect(
        attempts.appendAttempt("default", {
          attemptId: "test-attempt-persisted",
          eventId: null,
          digestId: null,
          channelId: "primary",
          attemptNumber: 1,
          at: now,
          outcome: "delivered",
          statusCode: 204,
          detail: null,
        }),
      ).resolves.toMatchObject({ attemptId: "test-attempt-persisted" });
      await expect(
        attempts.appendAttempt("default", {
          attemptId: "test-attempt-older",
          eventId: null,
          digestId: null,
          channelId: "primary",
          attemptNumber: 1,
          at: "2026-08-19T13:00:00.000Z",
          outcome: "permanent-failure",
          statusCode: 400,
          detail: "Older completion arrived after the newer attempt.",
        }),
      ).resolves.toMatchObject({ attemptId: "test-attempt-older" });

      await expect(store.listChannels("default")).resolves.toEqual([
        expect.objectContaining({
          channelId: "primary",
          lastAttemptAt: now,
          lastOutcome: "delivered",
        }),
      ]);
      expect(
        sqlite
          .prepare(
            `SELECT attempt_id FROM alert_delivery_attempt
             WHERE tenant_id = 'default' AND channel_id = 'primary'
             ORDER BY at`,
          )
          .all(),
      ).toEqual([{ attempt_id: "test-attempt-older" }, { attempt_id: "test-attempt-persisted" }]);
    } finally {
      sqlite.close();
    }
  });

  it("does not persist a channel-test attempt after its channel is deleted", async () => {
    const sqlite = migratedDatabase();
    try {
      const attempts = createAlertChannelTestAttemptStore(sqliteStoreDatabase(sqlite));

      await expect(
        attempts.appendAttempt("default", {
          attemptId: "test-attempt-missing-channel",
          eventId: null,
          digestId: null,
          channelId: "deleted",
          attemptNumber: 1,
          at: now,
          outcome: "permanent-failure",
          statusCode: null,
          detail: "Channel was deleted.",
        }),
      ).rejects.toThrow("could not update its channel");
      expect(
        sqlite
          .prepare(
            `SELECT COUNT(*) AS count FROM alert_delivery_attempt
             WHERE tenant_id = 'default' AND attempt_id = ?`,
          )
          .get("test-attempt-missing-channel"),
      ).toEqual({ count: 0 });
    } finally {
      sqlite.close();
    }
  });

  it("rejects a non-canonical channel summary timestamp", async () => {
    const sqlite = migratedDatabase();
    try {
      const store = apiStore(sqlite);
      await store.createChannel("default", {
        channelId: "primary",
        kind: "teams",
        target: "https://teams.example.com/incoming",
      });
      sqlite
        .prepare(
          `UPDATE alert_channel
           SET last_attempt_at = ?, last_outcome = 'delivered'
           WHERE tenant_id = 'default' AND channel_id = 'primary'`,
        )
        .run("2026-08-19T14:00:00Z");

      await expect(store.listChannels("default")).rejects.toThrow(
        "alert channel query returned an invalid row",
      );
    } finally {
      sqlite.close();
    }
  });
});

function apiStore(
  sqlite: DatabaseSync,
  testDelivery: AlertChannelTestDelivery = successfulTestDelivery(),
) {
  return createAlertApiStore(
    sqliteStoreDatabase(sqlite),
    createAlertRepository(sqliteAlertDatabase(sqlite)),
    testDelivery,
    {
      now: () => new Date(now),
      approvedExternalHosts: new Set([
        "foreign.example.com",
        "hooks.example.com",
        "teams.example.com",
      ]),
    },
  );
}

function successfulTestDelivery(): AlertChannelTestDelivery {
  return {
    test(_tenantId, channel) {
      return Promise.resolve({
        attemptId: "test-attempt",
        eventId: null,
        digestId: null,
        channelId: channel.channelId,
        attemptNumber: 1,
        at: now,
        outcome: "delivered",
        statusCode: 204,
        detail: null,
      });
    },
  };
}

function migratedDatabase(): DatabaseSync {
  const sqlite = new DatabaseSync(":memory:");
  for (const migration of readdirSync(join(repositoryRoot, "migrations"))
    .filter((name) => name.endsWith(".sql"))
    .sort()) {
    sqlite.exec(readFileSync(join(repositoryRoot, "migrations", migration), "utf8"));
  }
  return sqlite;
}

function sqliteAlertDatabase(sqlite: DatabaseSync): AlertDatabase {
  return {
    all(query: AlertQuery): Promise<readonly Record<string, unknown>[]> {
      return Promise.resolve(sqlite.prepare(query.sql).all(...query.params));
    },
    first(query: AlertQuery): Promise<Record<string, unknown> | null> {
      return Promise.resolve(sqlite.prepare(query.sql).get(...query.params) ?? null);
    },
    batch(queries) {
      sqlite.exec("BEGIN");
      try {
        const results = queries.map((query) => sqlite.prepare(query.sql).all(...query.params));
        sqlite.exec("COMMIT");
        return Promise.resolve(results);
      } catch (error: unknown) {
        sqlite.exec("ROLLBACK");
        return Promise.reject(error instanceof Error ? error : new Error("batch failed"));
      }
    },
  };
}

function sqliteStoreDatabase(
  sqlite: DatabaseSync,
  options: { readonly failBatchAt?: number } = {},
): AlertStoreDatabase {
  return {
    all(query) {
      return Promise.resolve(sqlite.prepare(query.sql).all(...query.params));
    },
    first(query) {
      return Promise.resolve(sqlite.prepare(query.sql).get(...query.params) ?? null);
    },
    batch(queries) {
      sqlite.exec("BEGIN");
      try {
        const results = queries.map((query, index) => {
          if (index === options.failBatchAt) {
            throw new Error("injected batch failure");
          }
          return sqlite.prepare(query.sql).all(...query.params);
        });
        sqlite.exec("COMMIT");
        return Promise.resolve(results);
      } catch (error) {
        sqlite.exec("ROLLBACK");
        return Promise.reject(error instanceof Error ? error : new Error("batch failed"));
      }
    },
  };
}

function addTenant(sqlite: DatabaseSync, tenantId: string): void {
  sqlite
    .prepare(
      `INSERT INTO tenant (tenant_id, name, created_at)
       VALUES (?, ?, ?)`,
    )
    .run(tenantId, tenantId, now);
}

function seededRuleId(sqlite: DatabaseSync, offset = 0): number {
  const value = sqlite
    .prepare(
      `SELECT id FROM alert_rule
       WHERE tenant_id = 'default' ORDER BY id LIMIT 1 OFFSET ?`,
    )
    .get(offset)?.id;
  if (typeof value !== "number") throw new Error("seeded rule missing");
  return value;
}

function addRule(
  sqlite: DatabaseSync,
  tenantId: string,
  ruleType: string,
  changes: { severity?: string; channelIds?: readonly string[] },
): number {
  const config = {
    configVersion: 1,
    delivery: "digest",
    scope: "all",
    channelIds: changes.channelIds ?? [],
    threshold: 1,
    evaluationIntervalSeconds: 3600,
    dedupeWindowSeconds: 86400,
    suppressions: [],
    parameters: { severity: changes.severity ?? "warn" },
  };
  const result = sqlite
    .prepare(
      `INSERT INTO alert_rule
         (tenant_id, rule_type, config_json, is_enabled, created_at, updated_at)
       VALUES (?, ?, ?, 1, ?, ?)`,
    )
    .run(tenantId, ruleType, JSON.stringify(config), now, now);
  return Number(result.lastInsertRowid);
}

function addNoReportRule(
  sqlite: DatabaseSync,
  tenantId: string,
  subjectDomain: string,
  channelIds: readonly string[] = [],
  enabled = false,
): number {
  const config = {
    configVersion: 1,
    delivery: "digest",
    scope: [subjectDomain],
    channelIds,
    threshold: 1,
    evaluationIntervalSeconds: 3_600,
    dedupeWindowSeconds: 86_400,
    suppressions: [],
    parameters: { severity: "warn", expectedReportIntervalSeconds: 86_400 },
  };
  const result = sqlite
    .prepare(
      `INSERT INTO alert_rule
         (tenant_id, rule_type, subject_domain, config_json, is_enabled, created_at, updated_at)
       VALUES (?, 'no-report', ?, ?, ?, ?, ?)`,
    )
    .run(tenantId, subjectDomain, JSON.stringify(config), enabled ? 1 : 0, now, now);
  return Number(result.lastInsertRowid);
}

function addDomainRule(
  sqlite: DatabaseSync,
  tenantId: string,
  ruleType: string,
  subjectDomain: string,
): number {
  const config = {
    configVersion: 1,
    delivery: "immediate",
    scope: [subjectDomain],
    channelIds: ["primary"],
    threshold: 1,
    evaluationIntervalSeconds: 3_600,
    dedupeWindowSeconds: 86_400,
    suppressions: [],
    parameters: { severity: "warn" },
  };
  const result = sqlite
    .prepare(
      `INSERT INTO alert_rule
         (tenant_id, rule_type, subject_domain, config_json, is_enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, ?, ?)`,
    )
    .run(tenantId, ruleType, subjectDomain, JSON.stringify(config), now, now);
  return Number(result.lastInsertRowid);
}

function setRuleChannels(
  sqlite: DatabaseSync,
  tenantId: string,
  ruleId: number,
  channelIds: readonly string[],
): void {
  const config = ruleConfig(sqlite, tenantId, ruleId);
  config.channelIds = channelIds;
  sqlite
    .prepare(`UPDATE alert_rule SET config_json = ? WHERE tenant_id = ? AND id = ?`)
    .run(JSON.stringify(config), tenantId, ruleId);
}

function setLegacyRuleChannels(
  sqlite: DatabaseSync,
  tenantId: string,
  ruleId: number,
  channels: readonly string[],
): void {
  const config = ruleConfig(sqlite, tenantId, ruleId);
  delete config.channelIds;
  config.channels = channels;
  sqlite
    .prepare(`UPDATE alert_rule SET config_json = ? WHERE tenant_id = ? AND id = ?`)
    .run(JSON.stringify(config), tenantId, ruleId);
}

function ruleConfig(
  sqlite: DatabaseSync,
  tenantId: string,
  ruleId: number,
): Record<string, unknown> {
  const row = sqlite
    .prepare(`SELECT config_json FROM alert_rule WHERE tenant_id = ? AND id = ?`)
    .get(tenantId, ruleId);
  if (typeof row?.config_json !== "string") throw new Error("rule missing");
  return JSON.parse(row.config_json) as Record<string, unknown>;
}

function ruleChannels(sqlite: DatabaseSync, tenantId: string, ruleId: number): readonly string[] {
  const config = ruleConfig(sqlite, tenantId, ruleId);
  if (!isStringArray(config.channelIds)) throw new Error("channels missing");
  return config.channelIds;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((candidate) => typeof candidate === "string");
}
