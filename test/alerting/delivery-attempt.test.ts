import type { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createAlertChannelDelivery, createAlertDigestDelivery } from "../../src/alerting/channels";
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
import { migratedDatabase } from "../support/migrated-database";

const startedAt = Date.parse("2026-08-19T12:00:00.000Z");
const minute = 60_000;

describe("alert delivery attempts against the applied schema", () => {
  let sqlite: DatabaseSync;
  let nowMs: number;
  let nextRunAt: number | null;
  let limiterRecoversAt: number;
  let requests: number;

  beforeEach(() => {
    sqlite = migratedDatabase();
    nowMs = startedAt;
    nextRunAt = null;
    limiterRecoversAt = startedAt;
    requests = 0;
  });
  afterEach(() => {
    sqlite.close();
  });

  it("keeps every try for an event while the chat limiter is unavailable", async () => {
    limiterRecoversAt = startedAt + 5 * minute;

    await dispatchEvent();
    await runUntilIdle();

    expect(requests).toBe(1);
    expect(attempts()).toEqual([{ attempt_number: 1, outcome: "delivered" }]);
    expect(eventState()).toBe("delivered");
  });

  it("keeps every try for a digest while the chat limiter is unavailable", async () => {
    limiterRecoversAt = startedAt + 5 * minute;

    await dispatchEvent("digest");
    await processor().processDigests("default", { freezeOpen: true });
    await runUntilIdle();

    expect(requests).toBe(1);
    expect(attempts()).toEqual([{ attempt_number: 1, outcome: "delivered" }]);
    expect(sqlite.prepare("SELECT state FROM alert_digest").all()).toEqual([
      { state: "delivered" },
    ]);
  });

  it("stops waiting for the chat limiter after an hour and then fails the event", async () => {
    limiterRecoversAt = Number.POSITIVE_INFINITY;

    await dispatchEvent();
    await runUntilIdle();

    expect(requests).toBe(0);
    expect(attempts()).toEqual([
      { attempt_number: 1, outcome: "retryable-failure" },
      { attempt_number: 2, outcome: "retryable-failure" },
      { attempt_number: 3, outcome: "retryable-failure" },
    ]);
    const first = sqlite.prepare("SELECT MIN(at) AS at FROM alert_delivery_attempt").get()?.at;
    expect(Date.parse(String(first))).toBeGreaterThanOrEqual(startedAt + 60 * minute);
    expect(eventState()).toBe("failed");
  });

  it("does not fail an event while one of its channels is still pending", async () => {
    limiterRecoversAt = Number.POSITIVE_INFINITY;
    await dispatchEvent();
    // The last try is recorded but the channel row was never settled.
    sqlite.exec(`
      INSERT INTO alert_delivery_attempt
        (tenant_id, attempt_id, event_id, digest_id, channel_id, attempt_number, at, outcome)
      SELECT tenant_id, 'unsettled', id, NULL, 'chat', 3, '2026-08-19T12:00:00.000Z',
             'permanent-failure'
      FROM alert_event;
    `);

    await processor().processEventRetries("default");

    expect(eventState()).toBe("pending");
    // A failed event with a pending channel makes the next listing throw.
    await expect(processor().processEventRetries("default")).resolves.toBeUndefined();
  });

  const coordinator = {
    claimEvent: () =>
      Promise.resolve({ claimed: true, claimToken: "claim-1", suppressedUntil: null }),
    deferEvent: () => Promise.resolve(),
    confirmEvent: () => Promise.resolve(true),
    releaseClaim: () => Promise.resolve(true),
    scheduleNextRun(_kind: "alert-evaluation", at: number) {
      nextRunAt = nextRunAt === null ? at : Math.min(nextRunAt, at);
      return Promise.resolve();
    },
  };

  function channelOptions() {
    return {
      channels: {
        find: (_tenantId: string, channelId: string) =>
          Promise.resolve({
            channelId,
            kind: "slack" as const,
            enabled: true,
            target: "https://hooks.example.com/incoming",
          }),
      },
      email: { send: () => Promise.reject(new Error("must not send email")) },
      emailFrom: "alerts@example.invalid",
      request: () => {
        requests += 1;
        return Promise.resolve(new Response(null, { status: 204 }));
      },
      chatCeiling: {
        reserve: () =>
          nowMs < limiterRecoversAt
            ? Promise.reject(new Error("coordinator unavailable"))
            : Promise.resolve(true),
      },
      approvedExternalHosts: new Set(["hooks.example.com"]),
      now: () => new Date(nowMs),
    };
  }

  function dispatchEvent(delivery: "immediate" | "digest" = "immediate") {
    const dispatcher = new AlertEventDispatcher({
      coordinator,
      store: createAlertRepository(sqliteDatabase(sqlite)),
      delivery: createAlertChannelDelivery(channelOptions()),
      now: () => new Date(nowMs),
      id: () => crypto.randomUUID(),
    });
    return dispatcher.dispatch({
      tenantId: "default",
      ruleId: Number(sqlite.prepare("SELECT MIN(id) AS id FROM alert_rule").get()?.id),
      ruleType: "synthetic",
      eventKey: "synthetic:example.invalid",
      policyDomain: "example.invalid",
      eventType: "synthetic",
      severity: "critical",
      detail: null,
      delivery,
      channelIds: ["chat"],
      dedupeWindowSeconds: 300,
    });
  }

  function processor() {
    return new AlertMaintenanceProcessor({
      store: createD1AlertMaintenanceStore(sqliteDatabase(sqlite)),
      coordinator,
      eventDelivery: createAlertChannelDelivery(channelOptions()),
      digestDelivery: createAlertDigestDelivery({ ...channelOptions(), tenantId: "default" }),
      now: () => new Date(nowMs),
    });
  }

  async function runUntilIdle() {
    for (let run = 0; run < 100 && nextRunAt !== null; run += 1) {
      nowMs = Math.max(nowMs, nextRunAt);
      nextRunAt = null;
      await processor().processEventRetries("default");
      await processor().processDigests("default");
    }
    expect(nextRunAt).toBeNull();
  }

  function attempts() {
    return sqlite
      .prepare("SELECT attempt_number, outcome FROM alert_delivery_attempt ORDER BY attempt_number")
      .all();
  }

  function eventState() {
    return sqlite.prepare("SELECT delivery_state FROM alert_event").get()?.delivery_state;
  }
});

function sqliteDatabase(sqlite: DatabaseSync): AlertDatabase {
  return {
    all: (query: AlertQuery) => Promise.resolve(sqlite.prepare(query.sql).all(...query.params)),
    first: (query: AlertQuery) =>
      Promise.resolve(sqlite.prepare(query.sql).get(...query.params) ?? null),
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
