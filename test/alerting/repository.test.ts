import type { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import {
  type AlertDatabase,
  type AlertQuery,
  createAlertRepository,
} from "../../src/alerting/repository";
import { migratedDatabase } from "../support/migrated-database";

describe("alert repository", () => {
  it("rejects a non-canonical attempt timestamp before issuing SQL", async () => {
    let calls = 0;
    const database: AlertDatabase = {
      all: () => {
        calls += 1;
        return Promise.reject(new Error("database must not be called"));
      },
      first: () => {
        calls += 1;
        return Promise.reject(new Error("database must not be called"));
      },
      batch: () => {
        calls += 1;
        return Promise.reject(new Error("database must not be called"));
      },
    };
    const repository = createAlertRepository(database);

    await expect(
      repository.appendAttempt("default", {
        attemptId: "attempt-noncanonical-time",
        eventId: 1,
        digestId: null,
        channelId: "primary",
        attemptNumber: 1,
        at: "2026-08-19T03:01:00Z",
        outcome: "delivered",
        statusCode: 200,
        detail: null,
      }),
    ).rejects.toThrow("alert attempt is invalid");
    expect(calls).toBe(0);
  });

  it("lists only the requested tenant rules with parsed frozen configuration", async () => {
    const database = migratedDatabase();
    try {
      database.exec(`
        INSERT INTO tenant (tenant_id, name, created_at)
        VALUES ('tenant-b', 'Tenant B', '2026-08-19T00:00:00.000Z');
        INSERT INTO alert_rule
          (tenant_id, rule_type, config_json, is_enabled, created_at, updated_at)
        VALUES
          ('tenant-b', 'foreign-rule',
           '{"configVersion":1,"delivery":"immediate","scope":"all","channelIds":[],"threshold":1,"evaluationIntervalSeconds":60,"dedupeWindowSeconds":60,"suppressions":[],"parameters":{"severity":"critical"}}',
           1, '2026-08-19T00:00:00.000Z', '2026-08-19T00:00:00.000Z');
      `);

      const repository = createAlertRepository(sqliteAlertDatabase(database));
      const rules = await repository.listRules("default");

      expect(rules).toHaveLength(5);
      expect(rules.every((rule) => rule.config.channelIds.length === 0)).toBe(true);
      expect(rules.map((rule) => rule.ruleType)).not.toContain("foreign-rule");
      expect(rules.map((rule) => rule.severity)).toEqual(
        expect.arrayContaining(["critical", "warn"]),
      );
    } finally {
      database.close();
    }
  });

  it("maps legacy event delivery state from delivered_at without rewriting rows", async () => {
    const database = migratedDatabase();
    try {
      const ruleId = database
        .prepare(
          `SELECT id FROM alert_rule
           WHERE tenant_id = 'default' ORDER BY id LIMIT 1`,
        )
        .get()?.id;
      if (typeof ruleId !== "number") throw new Error("seeded rule missing");
      database
        .prepare(
          `INSERT INTO alert_event
             (tenant_id, alert_rule_id, domain, event_type, severity, detail,
              created_at, delivered_at, event_key, delivery_state)
           VALUES
             ('default', ?, 'example.invalid', 'pending-event', 'warn', NULL,
              '2026-08-19T01:00:00.000Z', NULL, NULL, NULL),
             ('default', ?, 'example.invalid', 'delivered-event', 'critical', NULL,
              '2026-08-19T02:00:00.000Z', '2026-08-19T02:01:00.000Z',
              'stable-key', NULL)`,
        )
        .run(ruleId, ruleId);

      const repository = createAlertRepository(sqliteAlertDatabase(database));
      const history = await repository.listHistory("default", { limit: 10 });

      expect(
        history.map(({ eventType, deliveryState }) => ({
          eventType,
          deliveryState,
        })),
      ).toEqual([
        { eventType: "delivered-event", deliveryState: "delivered" },
        { eventType: "pending-event", deliveryState: "pending" },
      ]);
      expect(history[0]?.eventKey).toBe("stable-key");
      expect(history[1]?.eventKey).toBeNull();
      expect(history.every((event) => event.attempts.length === 0)).toBe(true);
    } finally {
      database.close();
    }
  });

  it("finds the newest requested event type beyond one hundred newer non-matches", async () => {
    const database = migratedDatabase();
    try {
      const repository = createAlertRepository(sqliteAlertDatabase(database));
      const ruleId = seededRuleId(database);
      await repository.createEvent("default", {
        ruleId,
        eventKey: "selected-event",
        policyDomain: "example.invalid",
        eventType: "new-sender",
        severity: "warn",
        detail: "Persisted selected event.",
        createdAt: "2026-08-21T00:00:00.000Z",
        deliveryState: "pending",
      });
      for (let index = 1; index <= 101; index += 1) {
        await repository.createEvent("default", {
          ruleId,
          eventKey: `newer-non-match-${index}`,
          policyDomain: "example.invalid",
          eventType: "unrelated-event",
          severity: "warn",
          detail: null,
          createdAt: new Date(Date.UTC(2026, 7, 21, 0, 0, index)).toISOString(),
          deliveryState: "pending",
        });
      }

      await expect(
        repository.findLatestEventForTypes("default", ["new-sender"]),
      ).resolves.toMatchObject({
        eventKey: "selected-event",
        eventType: "new-sender",
      });
    } finally {
      database.close();
    }
  });

  it("returns append-only delivery attempts with their tenant event", async () => {
    const database = migratedDatabase();
    try {
      const repository = createAlertRepository(sqliteAlertDatabase(database));
      const event = await repository.createEvent("default", {
        ruleId: seededRuleId(database),
        eventKey: "delivery-key",
        policyDomain: "example.invalid",
        eventType: "delivery-event",
        severity: "critical",
        detail: "Synthetic event.",
        createdAt: "2026-08-19T03:00:00.000Z",
        deliveryState: "pending",
      });
      await repository.appendAttempt("default", {
        attemptId: "attempt-1",
        eventId: event.eventId,
        digestId: null,
        channelId: "operations",
        attemptNumber: 1,
        at: "2026-08-19T03:01:00.000Z",
        outcome: "retryable-failure",
        statusCode: 503,
        detail: "Endpoint returned a retryable status.",
      });
      const history = await repository.listHistory("default", { limit: 10 });

      expect(history[0]?.attempts).toEqual([
        {
          attemptId: "attempt-1",
          eventId: event.eventId,
          digestId: null,
          channelId: "operations",
          attemptNumber: 1,
          at: "2026-08-19T03:01:00.000Z",
          outcome: "retryable-failure",
          statusCode: 503,
          detail: "Endpoint returned a retryable status.",
        },
      ]);
    } finally {
      database.close();
    }
  });

  it("persists an alert event before it becomes visible in history", async () => {
    const database = migratedDatabase();
    try {
      const repository = createAlertRepository(sqliteAlertDatabase(database));

      const created = await repository.createEvent("default", {
        ruleId: seededRuleId(database),
        eventKey: null,
        policyDomain: "example.invalid",
        eventType: "new-condition",
        severity: "warn",
        detail: "Synthetic event detail.",
        createdAt: "2026-08-19T04:00:00.000Z",
        deliveryState: "pending",
      });

      expect(created).toMatchObject({
        eventKey: null,
        eventType: "new-condition",
        deliveryState: "pending",
      });
      await expect(repository.listHistory("default", { limit: 10 })).resolves.toEqual([created]);
    } finally {
      database.close();
    }
  });

  it("persists a tenant-wide event and its claim token atomically", async () => {
    const database = migratedDatabase();
    try {
      const repository = createAlertRepository(sqliteAlertDatabase(database));

      const created = await repository.createEvent("default", {
        ruleId: seededRuleId(database),
        eventKey: "tenant-health",
        claimToken: "claim-1",
        policyDomain: null,
        eventType: "ingest-pipeline-health",
        severity: "critical",
        detail: null,
        createdAt: "2026-08-19T04:30:00.000Z",
        deliveryState: "pending",
      });

      expect(created).toMatchObject({
        policyDomain: null,
      });
      expect(
        database
          .prepare(
            `SELECT domain, claim_token FROM alert_event
             WHERE tenant_id = 'default' AND id = ?`,
          )
          .get(created.eventId),
      ).toEqual({ domain: null, claim_token: "claim-1" });
    } finally {
      database.close();
    }
  });

  it("stores per-rule per-domain evaluation cadence without crossing tenants", async () => {
    const database = migratedDatabase();
    try {
      database.exec(`
        INSERT INTO tenant (tenant_id, name, created_at)
        VALUES ('tenant-b', 'Tenant B', '2026-08-19T00:00:00.000Z');
      `);
      const repository = createAlertRepository(sqliteAlertDatabase(database));
      const ruleId = seededRuleId(database);

      await expect(
        repository.lastEvaluatedAt("default", ruleId, "example.invalid"),
      ).resolves.toBeNull();
      await repository.markEvaluated(
        "default",
        ruleId,
        "example.invalid",
        "2026-08-19T05:00:00.000Z",
      );
      await expect(repository.lastEvaluatedAt("default", ruleId, "example.invalid")).resolves.toBe(
        "2026-08-19T05:00:00.000Z",
      );
      await expect(
        repository.lastEvaluatedAt("tenant-b", ruleId, "example.invalid"),
      ).resolves.toBeNull();
    } finally {
      database.close();
    }
  });

  it("records a channel test attempt without creating alert history", async () => {
    const database = migratedDatabase();
    try {
      database.exec(`
        INSERT INTO alert_channel (
          tenant_id, channel_id, kind, enabled, target, created_at,
          last_attempt_at, last_outcome
        ) VALUES (
          'default', 'operations', 'teams', 1,
          'https://teams.example.com/incoming',
          '2026-08-19T05:00:00.000Z', NULL, NULL
        );
      `);
      const repository = createAlertRepository(sqliteAlertDatabase(database));

      await expect(
        repository.appendAttempt("default", {
          attemptId: "test-attempt-1",
          eventId: null,
          digestId: null,
          channelId: "operations",
          attemptNumber: 1,
          at: "2026-08-19T05:30:00.000Z",
          outcome: "delivered",
          statusCode: null,
          detail: null,
        }),
      ).resolves.toMatchObject({ eventId: null, digestId: null });
      expect(database.prepare("SELECT COUNT(*) AS count FROM alert_event").get()).toEqual({
        count: 0,
      });
    } finally {
      database.close();
    }
  });

  it("does not persist a parentless attempt after its channel is deleted", async () => {
    const database = migratedDatabase();
    try {
      const repository = createAlertRepository(sqliteAlertDatabase(database));

      await expect(
        repository.appendAttempt("default", {
          attemptId: "test-attempt-deleted-channel",
          eventId: null,
          digestId: null,
          channelId: "deleted",
          attemptNumber: 1,
          at: "2026-08-19T05:30:00.000Z",
          outcome: "permanent-failure",
          statusCode: null,
          detail: "Channel was deleted.",
        }),
      ).rejects.toThrow("alert test attempt channel does not exist");
      expect(
        database
          .prepare(
            `SELECT COUNT(*) AS count FROM alert_delivery_attempt
             WHERE tenant_id = 'default' AND attempt_id = ?`,
          )
          .get("test-attempt-deleted-channel"),
      ).toEqual({ count: 0 });
    } finally {
      database.close();
    }
  });

  it("keeps the newest channel attempt summary when completions arrive out of order", async () => {
    const database = migratedDatabase();
    try {
      database.exec(`
        INSERT INTO alert_channel (
          tenant_id, channel_id, kind, enabled, target, created_at,
          last_attempt_at, last_outcome
        ) VALUES (
          'default', 'primary', 'teams', 1,
          'https://teams.example.com/incoming',
          '2026-08-19T05:00:00.000Z', NULL, NULL
        );
      `);
      const repository = createAlertRepository(sqliteAlertDatabase(database));
      await repository.appendAttempt("default", {
        attemptId: "newer-attempt",
        eventId: null,
        digestId: null,
        channelId: "primary",
        attemptNumber: 1,
        at: "2026-08-19T05:32:00.000Z",
        outcome: "delivered",
        statusCode: 200,
        detail: null,
      });
      await repository.appendAttempt("default", {
        attemptId: "older-attempt",
        eventId: null,
        digestId: null,
        channelId: "primary",
        attemptNumber: 1,
        at: "2026-08-19T05:31:00.000Z",
        outcome: "retryable-failure",
        statusCode: 503,
        detail: null,
      });

      expect(
        database
          .prepare(
            `SELECT last_attempt_at, last_outcome FROM alert_channel
             WHERE tenant_id = 'default' AND channel_id = 'primary'`,
          )
          .get(),
      ).toEqual({
        last_attempt_at: "2026-08-19T05:32:00.000Z",
        last_outcome: "delivered",
      });
    } finally {
      database.close();
    }
  });

  it("ignores stale destination versions and pre-rotation timestamps when updating channel summaries", async () => {
    const database = migratedDatabase();
    try {
      database.exec(`
        INSERT INTO alert_channel (
          tenant_id, channel_id, kind, enabled, target, created_at,
          last_attempt_at, last_outcome, destination_version, target_updated_at
        ) VALUES (
          'default', 'primary', 'teams', 1,
          'https://teams.example.com/replacement',
          '2026-08-19T05:00:00.000Z', NULL, NULL, 2, '2026-08-19T05:30:00.000Z'
        );
      `);
      const repository = createAlertRepository(sqliteAlertDatabase(database));
      const staleVersion = await repository.appendAttempt("default", {
        attemptId: "stale-version-attempt",
        eventId: null,
        digestId: null,
        channelId: "primary",
        attemptNumber: 1,
        at: "2026-08-19T05:35:00.000Z",
        outcome: "delivered",
        statusCode: 204,
        detail: null,
        destinationVersion: 1,
      });
      expect("destinationVersion" in staleVersion).toBe(false);

      await repository.appendAttempt("default", {
        attemptId: "pre-rotation-timestamp-attempt",
        eventId: null,
        digestId: null,
        channelId: "primary",
        attemptNumber: 1,
        at: "2026-08-19T05:29:00.000Z",
        outcome: "permanent-failure",
        statusCode: 400,
        detail: "Pre-rotation timestamp.",
      });

      expect(
        database
          .prepare(
            `SELECT last_attempt_at, last_outcome FROM alert_channel
             WHERE tenant_id = 'default' AND channel_id = 'primary'`,
          )
          .get(),
      ).toEqual({
        last_attempt_at: null,
        last_outcome: null,
      });
      expect(
        database
          .prepare(
            `SELECT attempt_id FROM alert_delivery_attempt
             WHERE tenant_id = 'default' AND channel_id = 'primary'
             ORDER BY at`,
          )
          .all(),
      ).toEqual([
        { attempt_id: "pre-rotation-timestamp-attempt" },
        { attempt_id: "stale-version-attempt" },
      ]);
    } finally {
      database.close();
    }
  });

  it("snapshots each digest channel at enrolment and reuses its pending digest", async () => {
    const database = migratedDatabase();
    try {
      const repository = createAlertRepository(sqliteAlertDatabase(database));
      const ruleId = seededRuleId(database);

      const first = await repository.createDigestedEvent("default", {
        ruleId,
        eventKey: "digest-first",
        claimToken: "claim-first",
        policyDomain: "example.invalid",
        eventType: "digest-condition",
        severity: "warn",
        detail: null,
        createdAt: "2026-08-19T06:00:00.000Z",
        deliveryState: "digested",
        channelIds: ["email-primary", "webhook-primary"],
      });
      const second = await repository.createDigestedEvent("default", {
        ruleId,
        eventKey: "digest-second",
        claimToken: "claim-second",
        policyDomain: "example.invalid",
        eventType: "digest-condition",
        severity: "info",
        detail: null,
        createdAt: "2026-08-19T06:05:00.000Z",
        deliveryState: "digested",
        channelIds: ["email-primary", "webhook-primary"],
      });

      expect(first.eventId).not.toBe(second.eventId);
      expect(
        database
          .prepare(
            `SELECT channel_id, period_start, period_end, state
             FROM alert_digest ORDER BY channel_id`,
          )
          .all(),
      ).toEqual([
        {
          channel_id: "email-primary",
          period_start: "2026-08-19T06:00:00.000Z",
          period_end: null,
          state: "open",
        },
        {
          channel_id: "webhook-primary",
          period_start: "2026-08-19T06:00:00.000Z",
          period_end: null,
          state: "open",
        },
      ]);
      expect(
        database
          .prepare(
            `SELECT channel_id, event_id FROM alert_digest_member
             ORDER BY channel_id, event_id`,
          )
          .all(),
      ).toEqual(
        expect.arrayContaining([
          { channel_id: "email-primary", event_id: first.eventId },
          { channel_id: "email-primary", event_id: second.eventId },
          { channel_id: "webhook-primary", event_id: first.eventId },
          { channel_id: "webhook-primary", event_id: second.eventId },
        ]),
      );
    } finally {
      database.close();
    }
  });

  it("rejects digest enrolment without a channel before writing an event", async () => {
    const database = migratedDatabase();
    try {
      const repository = createAlertRepository(sqliteAlertDatabase(database));
      await expect(
        repository.createDigestedEvent("default", {
          ruleId: seededRuleId(database),
          eventKey: "digest-without-channel",
          claimToken: "claim-1",
          policyDomain: "example.invalid",
          eventType: "digest-condition",
          severity: "warn",
          detail: null,
          createdAt: "2026-08-19T06:00:00.000Z",
          deliveryState: "digested",
          channelIds: [],
        }),
      ).rejects.toThrow("digest channel IDs must be nonempty");
      expect(database.prepare("SELECT COUNT(*) AS count FROM alert_event").get()).toEqual({
        count: 0,
      });
    } finally {
      database.close();
    }
  });

  it("atomically reuses one open digest when enrolments race", async () => {
    const database = migratedDatabase();
    try {
      const repository = createAlertRepository(racingAlertDatabase(sqliteAlertDatabase(database)));
      const ruleId = seededRuleId(database);
      const event = (suffix: string) => ({
        ruleId,
        eventKey: `digest-${suffix}`,
        claimToken: `claim-${suffix}`,
        policyDomain: "example.invalid",
        eventType: "digest-condition",
        severity: "warn" as const,
        detail: null,
        createdAt: "2026-08-19T06:00:00.000Z",
        deliveryState: "digested" as const,
        channelIds: ["email-primary"],
      });

      await Promise.all([
        repository.createDigestedEvent("default", event("first")),
        repository.createDigestedEvent("default", event("second")),
      ]);

      expect(
        database
          .prepare(
            `SELECT COUNT(*) AS count FROM alert_digest
             WHERE tenant_id = 'default' AND channel_id = 'email-primary'
               AND state = 'open' AND period_end IS NULL`,
          )
          .get(),
      ).toEqual({ count: 1 });
      expect(
        database
          .prepare(
            `SELECT COUNT(*) AS count FROM alert_digest_member
             WHERE tenant_id = 'default' AND channel_id = 'email-primary'`,
          )
          .get(),
      ).toEqual({ count: 2 });
    } finally {
      database.close();
    }
  });

  it("rejects non-canonical policy domains before writing alert history", async () => {
    const database = migratedDatabase();
    try {
      const repository = createAlertRepository(sqliteAlertDatabase(database));
      await expect(
        repository.createEvent("default", {
          ruleId: seededRuleId(database),
          eventKey: null,
          policyDomain: "Example.INVALID",
          eventType: "new-condition",
          severity: "warn",
          detail: null,
          createdAt: "2026-08-19T04:00:00.000Z",
          deliveryState: "pending",
        }),
      ).rejects.toThrow("alert event is invalid");
      expect(database.prepare("SELECT COUNT(*) AS count FROM alert_event").get()).toEqual({
        count: 0,
      });
    } finally {
      database.close();
    }
  });

  it("marks one tenant event delivered without crossing the tenant boundary", async () => {
    const database = migratedDatabase();
    try {
      const repository = createAlertRepository(sqliteAlertDatabase(database));
      database.exec(`
        INSERT INTO tenant (tenant_id, name, created_at)
        VALUES ('tenant-b', 'Tenant B', '2026-08-19T00:00:00.000Z');
      `);
      const event = await repository.createEvent("default", {
        ruleId: seededRuleId(database),
        eventKey: "delivered-key",
        policyDomain: "example.invalid",
        eventType: "delivered-condition",
        severity: "critical",
        detail: null,
        createdAt: "2026-08-19T05:00:00.000Z",
        deliveryState: "pending",
      });

      await repository.setEventDeliveryState(
        "default",
        event.eventId,
        "delivered",
        "2026-08-19T05:01:00.000Z",
      );

      await expect(repository.listHistory("default", { limit: 10 })).resolves.toEqual([
        expect.objectContaining({
          eventId: event.eventId,
          deliveryState: "delivered",
        }),
      ]);
      expect(
        database
          .prepare(
            `SELECT delivered_at FROM alert_event
             WHERE tenant_id = 'default' AND id = ?`,
          )
          .get(event.eventId),
      ).toEqual({ delivered_at: "2026-08-19T05:01:00.000Z" });
      await expect(
        repository.setEventDeliveryState(
          "tenant-b",
          event.eventId,
          "failed",
          "2026-08-19T05:02:00.000Z",
        ),
      ).rejects.toThrow("not found");
      expect(
        database
          .prepare(
            `SELECT delivery_state, delivered_at FROM alert_event
             WHERE tenant_id = 'default' AND id = ?`,
          )
          .get(event.eventId),
      ).toEqual({
        delivery_state: "delivered",
        delivered_at: "2026-08-19T05:01:00.000Z",
      });
    } finally {
      database.close();
    }
  });

  it("filters history by policy domain and severity before applying the limit", async () => {
    const database = migratedDatabase();
    try {
      const repository = createAlertRepository(sqliteAlertDatabase(database));
      const ruleId = seededRuleId(database);
      for (const event of [
        {
          policyDomain: "other.example.invalid",
          eventType: "newest-unmatched",
          severity: "critical" as const,
          createdAt: "2026-08-19T06:03:00.000Z",
        },
        {
          policyDomain: "example.invalid",
          eventType: "matching",
          severity: "warn" as const,
          createdAt: "2026-08-19T06:02:00.000Z",
        },
        {
          policyDomain: "example.invalid",
          eventType: "wrong-severity",
          severity: "info" as const,
          createdAt: "2026-08-19T06:01:00.000Z",
        },
      ]) {
        await repository.createEvent("default", {
          ruleId,
          eventKey: null,
          detail: null,
          deliveryState: "pending",
          ...event,
        });
      }

      await expect(
        repository.listHistory("default", {
          policyDomain: "example.invalid",
          severity: "warn",
          limit: 1,
        }),
      ).resolves.toEqual([expect.objectContaining({ eventType: "matching", severity: "warn" })]);
    } finally {
      database.close();
    }
  });

  it("chunks attempt lookups below D1's 100-bound-parameter limit when listing 100 events", async () => {
    const database = migratedDatabase();
    try {
      const base = sqliteAlertDatabase(database);
      let maxBoundParams = 0;
      const guarded: AlertDatabase = {
        all(query) {
          maxBoundParams = Math.max(maxBoundParams, query.params.length);
          if (query.params.length > 100) {
            return Promise.reject(new Error("D1_ERROR: too many SQL variables"));
          }
          return base.all(query);
        },
        first(query) {
          maxBoundParams = Math.max(maxBoundParams, query.params.length);
          if (query.params.length > 100) {
            return Promise.reject(new Error("D1_ERROR: too many SQL variables"));
          }
          return base.first(query);
        },
        batch(queries) {
          for (const query of queries) {
            maxBoundParams = Math.max(maxBoundParams, query.params.length);
            if (query.params.length > 100) {
              return Promise.reject(new Error("D1_ERROR: too many SQL variables"));
            }
          }
          return base.batch(queries);
        },
      };
      const repository = createAlertRepository(guarded);
      const ruleId = seededRuleId(database);
      const eventIds: number[] = [];
      for (let index = 1; index <= 105; index += 1) {
        const created = await repository.createEvent("default", {
          ruleId,
          eventKey: `bulk-${String(index)}`,
          policyDomain: "example.invalid",
          eventType: "bulk-event",
          severity: "warn",
          detail: null,
          createdAt: new Date(Date.UTC(2026, 7, 19, 10, 0, index)).toISOString(),
          deliveryState: "pending",
        });
        eventIds.push(created.eventId);
        if (index === 1 || index === 50 || index === 105) {
          await repository.appendAttempt("default", {
            attemptId: `attempt-bulk-${String(index)}`,
            eventId: created.eventId,
            digestId: null,
            channelId: "primary",
            attemptNumber: 1,
            at: new Date(Date.UTC(2026, 7, 19, 10, 5, index)).toISOString(),
            outcome: "delivered",
            statusCode: 204,
            detail: null,
          });
        }
      }

      const history = await repository.listHistory("default", { limit: 100 });
      expect(history).toHaveLength(100);
      expect(maxBoundParams).toBeLessThanOrEqual(91);
      // Newest event (index 105) and middle event (index 50) carry their attempts across chunks.
      expect(history[0]?.attempts).toHaveLength(1);
      const middle = history.find((entry) => entry.eventId === eventIds[49]);
      expect(middle?.attempts).toHaveLength(1);
    } finally {
      database.close();
    }
  });
});

function seededRuleId(database: DatabaseSync): number {
  const value = database
    .prepare(
      `SELECT id FROM alert_rule
       WHERE tenant_id = 'default' ORDER BY id LIMIT 1`,
    )
    .get()?.id;
  if (typeof value !== "number") throw new Error("seeded rule missing");
  return value;
}

function sqliteAlertDatabase(database: DatabaseSync): AlertDatabase {
  return {
    all(query: AlertQuery): Promise<readonly Record<string, unknown>[]> {
      return Promise.resolve(database.prepare(query.sql).all(...query.params));
    },
    first(query: AlertQuery): Promise<Record<string, unknown> | null> {
      return Promise.resolve(database.prepare(query.sql).get(...query.params) ?? null);
    },
    batch(queries) {
      database.exec("BEGIN");
      try {
        const results = queries.map((query) => database.prepare(query.sql).all(...query.params));
        database.exec("COMMIT");
        return Promise.resolve(results);
      } catch (error: unknown) {
        database.exec("ROLLBACK");
        return Promise.reject(error instanceof Error ? error : new Error("batch failed"));
      }
    },
  };
}

function racingAlertDatabase(database: AlertDatabase): AlertDatabase {
  let ruleLookups = 0;
  let release: (() => void) | undefined;
  const bothAtRuleLookup = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    all: (query) => database.all(query),
    async first(query) {
      if (query.sql.includes("FROM alert_rule")) {
        ruleLookups += 1;
        if (ruleLookups === 2) release?.();
        await bothAtRuleLookup;
      }
      return database.first(query);
    },
    batch: (queries) => database.batch(queries),
  };
}
