import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, URL } from "node:url";

import { expect, it, vi } from "vitest";

import { createAlertChannelDelivery } from "../../src/alerting/channels";
import { createDurableChatChannelCeiling } from "../../src/alerting/channels/channel-ceiling";
import { AlertEventDispatcher } from "../../src/alerting/engine";
import {
  AlertMaintenanceProcessor,
  createD1AlertMaintenanceStore,
} from "../../src/alerting/maintenance";
import {
  type AlertDatabase,
  type AlertQuery,
  createAlertRepository,
} from "../../src/alerting/repository";

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));

it("loads only retryable event channels with persisted claim context", async () => {
  const sqlite = migratedDatabase();
  try {
    const eventId = insertEvent(sqlite, "pending", "claim-1");
    sqlite
      .prepare(
        `INSERT INTO alert_event_channel
           (tenant_id, event_id, channel_id, state, resolved_at)
         VALUES ('default', ?, ?, 'pending', NULL)`,
      )
      .run(eventId, "retrying");
    sqlite
      .prepare(
        `INSERT INTO alert_event_channel
           (tenant_id, event_id, channel_id, state, resolved_at)
         VALUES ('default', ?, ?, 'pending', NULL)`,
      )
      .run(eventId, "working");
    insertAttempt(sqlite, eventId, "retrying", 1, "retryable-failure");
    insertAttempt(sqlite, eventId, "working", 1, "delivered");
    sqlite
      .prepare(
        `UPDATE alert_event_channel
         SET state = 'delivered', resolved_at = ?
         WHERE tenant_id = 'default' AND event_id = ? AND channel_id = 'working'`,
      )
      .run("2026-08-19T10:01:00.000Z", eventId);
    const store = createD1AlertMaintenanceStore(sqliteDatabase(sqlite));

    const obligations = await store.listEventDeliveryObligations("default");
    expect(obligations).toHaveLength(1);
    expect(obligations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          eventId,
          eventKey: "event-key",
          claimToken: "claim-1",
          channelId: "retrying",
          attemptNumber: 2,
          lastOutcome: "retryable-failure",
          anotherChannelDelivered: true,
        }),
      ]),
    );
    await store.appendAttempt("default", {
      attemptId: "attempt-terminal",
      eventId,
      digestId: null,
      channelId: "retrying",
      attemptNumber: 2,
      at: "2026-08-19T10:02:00.000Z",
      outcome: "permanent-failure",
      statusCode: 400,
      detail: "Synthetic terminal response.",
    });
    expect(
      sqlite
        .prepare(
          `SELECT state, resolved_at FROM alert_event_channel
           WHERE tenant_id = 'default' AND event_id = ? AND channel_id = ?`,
        )
        .get(eventId, "retrying"),
    ).toEqual({
      state: "permanently-failed",
      resolved_at: "2026-08-19T10:02:00.000Z",
    });
  } finally {
    sqlite.close();
  }
});

it("does not let an older completion replace a channel attempt summary", async () => {
  const sqlite = migratedDatabase();
  try {
    sqlite.exec(`
      INSERT INTO alert_channel (
        tenant_id, channel_id, kind, enabled, target, created_at,
        last_attempt_at, last_outcome
      ) VALUES (
        'default', 'primary', 'slack', 1,
        'https://hooks.slack.com/services/T000/B000/secret',
        '2026-08-19T09:00:00.000Z', NULL, NULL
      );
    `);
    const store = createD1AlertMaintenanceStore(sqliteDatabase(sqlite));
    await store.appendAttempt("default", {
      attemptId: "newer-attempt",
      eventId: null,
      digestId: null,
      channelId: "primary",
      attemptNumber: 1,
      at: "2026-08-19T10:02:00.000Z",
      outcome: "delivered",
      statusCode: 200,
      detail: null,
    });
    await store.appendAttempt("default", {
      attemptId: "older-attempt",
      eventId: null,
      digestId: null,
      channelId: "primary",
      attemptNumber: 1,
      at: "2026-08-19T10:01:00.000Z",
      outcome: "permanent-failure",
      statusCode: 400,
      detail: null,
    });

    expect(
      sqlite
        .prepare(
          `SELECT last_attempt_at, last_outcome FROM alert_channel
           WHERE tenant_id = 'default' AND channel_id = 'primary'`,
        )
        .get(),
    ).toEqual({
      last_attempt_at: "2026-08-19T10:02:00.000Z",
      last_outcome: "delivered",
    });
  } finally {
    sqlite.close();
  }
});

it("freezes half-open boundaries and carries failed members into one open digest", async () => {
  const sqlite = migratedDatabase();
  try {
    const eventId = insertEvent(sqlite, "digested", null);
    sqlite
      .prepare(
        `INSERT INTO alert_digest
           (tenant_id, digest_id, channel_id, period_start, period_end, state)
         VALUES ('default', 'digest-1', 'primary', ?, NULL, 'open')`,
      )
      .run("2026-08-19T10:00:00.000Z");
    sqlite
      .prepare(
        `INSERT INTO alert_digest_member
           (tenant_id, digest_id, event_id, channel_id)
         VALUES ('default', 'digest-1', ?, 'primary')`,
      )
      .run(eventId);
    const store = createD1AlertMaintenanceStore(sqliteDatabase(sqlite));

    const frozen = await store.freezeDigest("default", "digest-1", "2026-08-19T12:00:00.000Z");
    expect(frozen).toMatchObject({
      periodStart: "2026-08-19T10:00:00.000Z",
      periodEnd: "2026-08-19T12:00:00.000Z",
      members: [expect.objectContaining({ eventId })],
    });
    // Freezing does not create an empty open digest to deliver on the next day.
    await expect(store.listOpenDigests?.("default", "2026-08-19T00:00:00.000Z")).resolves.toEqual(
      [],
    );
    await expect(store.listOpenDigests?.("default", "2026-08-20T00:00:00.000Z")).resolves.toEqual(
      [],
    );

    await store.failDigestAndCarryForward("default", "digest-1", "digest-carry-1");
    const openDigestId = sqlite
      .prepare(
        `SELECT digest_id FROM alert_digest
         WHERE tenant_id = 'default' AND channel_id = 'primary' AND state = 'open'`,
      )
      .get()?.digest_id;
    if (typeof openDigestId !== "string") throw new Error("open digest missing");

    const newerEventId = insertEvent(sqlite, "digested", null, "2026-08-19T13:00:00.000Z");
    sqlite
      .prepare(
        `INSERT INTO alert_digest_member
           (tenant_id, digest_id, event_id, channel_id)
         VALUES ('default', ?, ?, 'primary')`,
      )
      .run(openDigestId, newerEventId);

    expect(
      sqlite
        .prepare(
          `SELECT period_start, period_end, state
           FROM alert_digest WHERE tenant_id = 'default' ORDER BY state DESC`,
        )
        .all(),
    ).toEqual([
      {
        period_start: "2026-08-19T12:00:00.000Z",
        period_end: null,
        state: "open",
      },
      {
        period_start: "2026-08-19T10:00:00.000Z",
        period_end: "2026-08-19T12:00:00.000Z",
        state: "failed",
      },
    ]);
    expect(
      sqlite
        .prepare(
          `SELECT digest_id, event_id FROM alert_digest_member
           WHERE tenant_id = 'default'
           ORDER BY digest_id = 'digest-1', event_id`,
        )
        .all(),
    ).toEqual([
      { digest_id: openDigestId, event_id: eventId },
      { digest_id: openDigestId, event_id: newerEventId },
      { digest_id: "digest-1", event_id: eventId },
    ]);

    // Freezing the carried-forward digest preserves events created before period_start.
    const retried = await store.freezeDigest("default", openDigestId, "2026-08-20T12:00:00.000Z");
    expect(retried.members.map((member) => member.eventId)).toEqual([eventId, newerEventId]);
  } finally {
    sqlite.close();
  }
});

it("ignores an existing open digest that has zero members", async () => {
  const sqlite = migratedDatabase();
  try {
    sqlite
      .prepare(
        `INSERT INTO alert_digest
           (tenant_id, digest_id, channel_id, period_start, period_end, state)
         VALUES ('default', 'empty-open', 'primary', '2026-08-18T10:00:00.000Z', NULL, 'open')`,
      )
      .run();
    const store = createD1AlertMaintenanceStore(sqliteDatabase(sqlite));

    await expect(store.listOpenDigests?.("default", "2026-08-20T00:00:00.000Z")).resolves.toEqual(
      [],
    );
  } finally {
    sqlite.close();
  }
});

it("delivers all 50 immediate Slack alerts across consecutive ceiling windows while still exhausting real HTTP 500 failures", async () => {
  const sqlite = migratedDatabase();
  try {
    let nowMs = Date.parse("2026-08-19T12:00:00.000Z");
    let idCounter = 0;
    const nextId = () => {
      idCounter += 1;
      return `id-${String(idCounter)}`;
    };
    const db = sqliteDatabase(sqlite);
    const repository = createAlertRepository(db);
    const maintenanceStore = createD1AlertMaintenanceStore(db);
    const ruleId = seededRuleId(sqlite);

    // Durable coordinator with 60s unconfirmed grace period and per-key dedupe/ceiling claims.
    const claims = new Map<
      string,
      { token: string; claimedAt: number; confirmedAt: number | null }
    >();
    let scheduledNextRun: number | null = null;
    const coordinator = {
      async claimEvent(key: string, withinMs: number) {
        const existing = claims.get(key);
        if (existing !== undefined) {
          const suppressedUntil =
            existing.confirmedAt === null
              ? existing.claimedAt + 60_000
              : existing.confirmedAt + withinMs;
          if (suppressedUntil > nowMs) {
            return { claimed: false, claimToken: null, suppressedUntil };
          }
        }
        const token = `claim-${nextId()}`;
        claims.set(key, { token, claimedAt: nowMs, confirmedAt: null });
        return { claimed: true, claimToken: token, suppressedUntil: null };
      },
      deferEvent: async () => undefined,
      async confirmEvent(key: string, claimToken: string) {
        const existing = claims.get(key);
        if (
          existing?.token !== claimToken ||
          existing.confirmedAt !== null ||
          existing.claimedAt + 60_000 <= nowMs
        ) {
          return false;
        }
        claims.set(key, { ...existing, confirmedAt: nowMs });
        return true;
      },
      async releaseClaim(key: string, claimToken: string) {
        const existing = claims.get(key);
        if (existing?.token !== claimToken || existing.confirmedAt !== null) return false;
        claims.delete(key);
        return true;
      },
      async scheduleNextRun(_kind: "alert-evaluation", atEpochMs: number) {
        scheduledNextRun =
          scheduledNextRun === null ? atEpochMs : Math.min(scheduledNextRun, atEpochMs);
      },
    };

    let deliveredRequests = 0;
    const failingRequests = vi.fn(() => Promise.resolve(new Response(null, { status: 500 })));
    const makeDelivery = () =>
      createAlertChannelDelivery({
        channels: {
          find: (_tenantId, channelId) =>
            Promise.resolve({
              channelId,
              kind: "slack" as const,
              enabled: true,
              target:
                channelId === "slack-failing"
                  ? "https://hooks.example.com/failing"
                  : "https://hooks.example.com/incoming",
            }),
        },
        email: { send: () => Promise.reject(new Error("must not send email")) },
        emailFrom: "alerts@example.invalid",
        request: (url) => {
          if (String(url).endsWith("/failing")) return failingRequests();
          deliveredRequests += 1;
          return Promise.resolve(new Response(null, { status: 204 }));
        },
        chatCeiling: createDurableChatChannelCeiling(coordinator),
        approvedExternalHosts: new Set(["hooks.example.com"]),
        now: () => new Date(nowMs),
      });

    // Dispatch a 50-sender immediate batch at t=0 to slack-primary.
    const dispatcher = new AlertEventDispatcher({
      coordinator,
      store: repository,
      delivery: makeDelivery(),
      now: () => new Date(nowMs),
      id: nextId,
    });
    for (let i = 1; i <= 50; i += 1) {
      await dispatcher.dispatch({
        tenantId: "default",
        ruleId,
        ruleType: "new-sender",
        eventKey: `${String(ruleId)}:example.invalid:new-sender:192.0.2.${String(i)}`,
        policyDomain: "example.invalid",
        eventType: "new-sender",
        severity: "warn",
        detail: JSON.stringify({ sourceIp: `192.0.2.${String(i)}`, messageCount: 10 }),
        delivery: "immediate",
        channelIds: ["slack-primary"],
        dedupeWindowSeconds: 86_400,
      });
    }
    expect(deliveredRequests).toBe(10);

    // Run maintenance across consecutive scheduled ceiling windows (simulating fresh isolates).
    for (let tick = 0; tick < 6 && scheduledNextRun !== null; tick += 1) {
      nowMs = scheduledNextRun;
      scheduledNextRun = null;
      const processor = new AlertMaintenanceProcessor({
        store: maintenanceStore,
        coordinator,
        eventDelivery: makeDelivery(),
        digestDelivery: { deliver: () => Promise.reject(new Error("unused")) },
        now: () => new Date(nowMs),
        id: nextId,
      });
      await processor.processEventRetries("default");
    }

    expect(deliveredRequests).toBe(50);
    expect(
      sqlite
        .prepare(
          `SELECT state, COUNT(*) AS count FROM alert_event_channel
           WHERE tenant_id = 'default' AND channel_id = 'slack-primary'
           GROUP BY state`,
        )
        .all(),
    ).toEqual([{ state: "delivered", count: 50 }]);

    // Verify a real HTTP 500 failure on a Slack channel still exhausts after 3 attempts.
    scheduledNextRun = null;
    await dispatcher.dispatch({
      tenantId: "default",
      ruleId,
      ruleType: "new-sender",
      eventKey: `${String(ruleId)}:example.invalid:new-sender:198.51.100.1`,
      policyDomain: "example.invalid",
      eventType: "new-sender",
      severity: "warn",
      detail: JSON.stringify({ sourceIp: "198.51.100.1", messageCount: 10 }),
      delivery: "immediate",
      channelIds: ["slack-failing"],
      dedupeWindowSeconds: 86_400,
    });
    for (let tick = 0; tick < 5 && scheduledNextRun !== null; tick += 1) {
      nowMs = scheduledNextRun;
      scheduledNextRun = null;
      const processor = new AlertMaintenanceProcessor({
        store: maintenanceStore,
        coordinator,
        eventDelivery: makeDelivery(),
        digestDelivery: { deliver: () => Promise.reject(new Error("unused")) },
        now: () => new Date(nowMs),
        id: nextId,
      });
      await processor.processEventRetries("default");
    }

    expect(failingRequests).toHaveBeenCalledTimes(3);
    expect(
      sqlite
        .prepare(
          `SELECT state FROM alert_event_channel
           WHERE tenant_id = 'default' AND channel_id = 'slack-failing'`,
        )
        .all(),
    ).toEqual([{ state: "exhausted" }]);
    expect(
      sqlite
        .prepare(
          `SELECT delivery_state FROM alert_event
           WHERE tenant_id = 'default'
             AND event_key = '${String(ruleId)}:example.invalid:new-sender:198.51.100.1'`,
        )
        .get(),
    ).toEqual({ delivery_state: "failed" });
  } finally {
    sqlite.close();
  }
});

function insertEvent(
  sqlite: DatabaseSync,
  state: "pending" | "digested",
  claimToken: string | null,
  createdAt = "2026-08-19T10:00:00.000Z",
): number {
  const id = sqlite
    .prepare(
      `INSERT INTO alert_event
         (tenant_id, alert_rule_id, domain, event_type, severity, detail,
          created_at, delivered_at, event_key, delivery_state, claim_token)
       VALUES ('default', ?, 'example.invalid', 'synthetic', 'critical', NULL,
               ?, NULL, 'event-key', ?, ?)
       RETURNING id`,
    )
    .get(seededRuleId(sqlite), createdAt, state, claimToken)?.id;
  if (typeof id !== "number") throw new Error("event fixture missing");
  return id;
}

function insertAttempt(
  sqlite: DatabaseSync,
  eventId: number,
  channelId: string,
  attemptNumber: number,
  outcome: "delivered" | "retryable-failure",
): void {
  sqlite
    .prepare(
      `INSERT INTO alert_delivery_attempt
         (tenant_id, attempt_id, event_id, digest_id, channel_id,
          attempt_number, at, outcome, status_code, detail)
       VALUES ('default', ?, ?, NULL, ?, ?,
               '2026-08-19T10:01:00.000Z', ?, NULL, NULL)`,
    )
    .run(`${channelId}-${String(attemptNumber)}`, eventId, channelId, attemptNumber, outcome);
}

function seededRuleId(sqlite: DatabaseSync): number {
  const id = sqlite
    .prepare(
      `SELECT id FROM alert_rule
       WHERE tenant_id = 'default' ORDER BY id LIMIT 1`,
    )
    .get()?.id;
  if (typeof id !== "number") throw new Error("seeded rule missing");
  return id;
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

function sqliteDatabase(sqlite: DatabaseSync): AlertDatabase {
  return {
    all(query: AlertQuery) {
      return Promise.resolve(sqlite.prepare(query.sql).all(...query.params));
    },
    first(query: AlertQuery) {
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
