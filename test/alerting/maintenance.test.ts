import { expect, it } from "vitest";

import {
  AlertMaintenanceProcessor,
  type AlertMaintenanceStore,
  createD1AlertMaintenanceStore,
  type FrozenAlertDigest,
  type PendingAlertDigest,
  type RetryableEventChannel,
} from "../../src/alerting/maintenance";
import type { AlertDatabase } from "../../src/alerting/repository";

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
  const store = createD1AlertMaintenanceStore(database);

  await expect(
    store.appendAttempt("default", {
      attemptId: "attempt-noncanonical-time",
      eventId: null,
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

it("retries only the failed event channel through attempts two and three", async () => {
  let now = Date.parse("2026-08-19T10:00:05.000Z");
  const operations: string[] = [];
  const work: RetryableEventChannel = retryWork();
  const store = eventStore(work, operations);
  const processor = new AlertMaintenanceProcessor({
    store,
    coordinator: {
      deferEvent: async () => undefined,
      confirmEvent(key, token) {
        operations.push(`confirm:${key}:${token}`);
        return Promise.resolve(true);
      },
      scheduleNextRun(_kind, at) {
        operations.push(`schedule:${String(at)}`);
        return Promise.resolve();
      },
    },
    eventDelivery: {
      deliver(channelId, ...args: unknown[]) {
        const identity = args[1] as { readonly eventId?: unknown } | undefined;
        operations.push(`identity:${String(identity?.eventId)}`);
        operations.push(`deliver:${channelId}`);
        return Promise.resolve({
          outcome:
            operations.filter((value) => value.startsWith("deliver:")).length === 1
              ? "retryable-failure"
              : "permanent-failure",
          statusCode: 503,
          detail: "Synthetic failure.",
        });
      },
    },
    digestDelivery: unreachableDigestDelivery(),
    now: () => new Date(now),
    id: () => `attempt-${String(operations.length)}`,
  });

  await processor.processEventRetries("default");
  expect(operations).toEqual([
    "identity:17",
    "deliver:webhook-primary",
    "attempt:2:retryable-failure",
    `schedule:${String(now + 10_000)}`,
  ]);

  now += 10_000;
  await processor.processEventRetries("default");
  expect(operations.slice(4)).toEqual([
    "identity:17",
    "deliver:webhook-primary",
    "attempt:3:permanent-failure",
    "state:failed",
    "confirm:event-key:claim-token",
  ]);
});

it("keeps partial success delivered and never guesses a legacy null claim token", async () => {
  const operations: string[] = [];
  const store = eventStore(
    {
      ...retryWork(),
      claimToken: null,
      deliveryState: "delivered",
      anotherChannelDelivered: true,
    },
    operations,
  );
  const processor = new AlertMaintenanceProcessor({
    store,
    coordinator: {
      deferEvent: async () => undefined,
      confirmEvent: () => Promise.reject(new Error("must not confirm")),
      scheduleNextRun: () => Promise.resolve(),
    },
    eventDelivery: {
      deliver: () =>
        Promise.resolve({
          outcome: "permanent-failure",
          statusCode: 400,
          detail: null,
        }),
    },
    digestDelivery: unreachableDigestDelivery(),
    now: () => new Date("2026-08-19T10:00:05.000Z"),
    id: () => "attempt-2",
  });

  await processor.processEventRetries("default");
  expect(operations).toEqual(["attempt:2:permanent-failure"]);
});

it("reconciles a persisted successful attempt after a parent-state crash", async () => {
  const operations: string[] = [];
  const store = eventStore(
    {
      ...retryWork(),
      lastOutcome: "delivered",
      attemptNumber: 2,
    },
    operations,
  );
  const processor = new AlertMaintenanceProcessor({
    store,
    coordinator: {
      deferEvent: async () => undefined,
      confirmEvent(key, token) {
        operations.push(`confirm:${key}:${token}`);
        return Promise.resolve(true);
      },
      scheduleNextRun: () => Promise.resolve(),
    },
    eventDelivery: {
      deliver: () => Promise.reject(new Error("must not redeliver")),
    },
    digestDelivery: unreachableDigestDelivery(),
    now: () => new Date("2026-08-19T10:00:05.000Z"),
  });

  await processor.processEventRetries("default");
  expect(operations).toEqual(["state:delivered", "confirm:event-key:claim-token"]);
});

it("recovers a persisted obligation with no attempts after a dispatch crash", async () => {
  const operations: string[] = [];
  const processor = new AlertMaintenanceProcessor({
    store: eventStore(
      {
        ...retryWork(),
        attemptNumber: 1,
        lastAttemptAt: null,
        lastOutcome: null,
      },
      operations,
    ),
    coordinator: {
      deferEvent: async () => undefined,
      confirmEvent(key, token) {
        operations.push(`confirm:${key}:${token}`);
        return Promise.resolve(true);
      },
      scheduleNextRun: () => Promise.resolve(),
    },
    eventDelivery: {
      deliver(channelId) {
        operations.push(`deliver:${channelId}`);
        return Promise.resolve({
          outcome: "delivered",
          statusCode: 204,
          detail: null,
        });
      },
    },
    digestDelivery: unreachableDigestDelivery(),
    now: () => new Date("2026-08-19T10:00:05.000Z"),
    id: () => "attempt-1",
  });

  await processor.processEventRetries("default");

  expect(operations).toEqual([
    "deliver:webhook-primary",
    "attempt:1:delivered",
    "state:delivered",
    "confirm:event-key:claim-token",
  ]);
});

it("does not let a missing retry timestamp block the remaining obligation", async () => {
  const operations: string[] = [];
  const processor = new AlertMaintenanceProcessor({
    store: eventStore(
      {
        ...retryWork(),
        lastAttemptAt: null,
        lastOutcome: "retryable-failure",
      },
      operations,
    ),
    coordinator: {
      deferEvent: async () => undefined,
      confirmEvent: () => Promise.resolve(true),
      scheduleNextRun: () => Promise.resolve(),
    },
    eventDelivery: {
      deliver: () =>
        Promise.resolve({
          outcome: "permanent-failure",
          statusCode: 400,
          detail: null,
        }),
    },
    digestDelivery: unreachableDigestDelivery(),
    now: () => new Date("2026-08-19T10:00:05.000Z"),
    id: () => "attempt-2",
  });

  await processor.processEventRetries("default");

  expect(operations).toEqual(["attempt:2:permanent-failure", "state:failed"]);
});

it("reschedules without starting another obligation when the chunk deadline is reached", async () => {
  const operations: string[] = [];
  const now = Date.parse("2026-08-19T10:00:05.000Z");
  const processor = new AlertMaintenanceProcessor({
    store: eventStore(retryWork(), operations),
    coordinator: {
      deferEvent: async () => undefined,
      confirmEvent: () => Promise.reject(new Error("must not confirm")),
      scheduleNextRun(_kind, at) {
        operations.push(`schedule:${String(at)}`);
        return Promise.resolve();
      },
    },
    eventDelivery: {
      deliver: () => Promise.reject(new Error("must not deliver")),
    },
    digestDelivery: unreachableDigestDelivery(),
    now: () => new Date(now),
  });

  await processor.processEventRetries("default", { deadlineAt: now + 500 });

  expect(operations).toEqual([`schedule:${String(now)}`]);
});

it("freezes a digest once, retries it as a whole, then carries its members", async () => {
  let now = Date.parse("2026-08-19T11:00:00.000Z");
  const operations: string[] = [];
  let pending: PendingAlertDigest = {
    digestId: "digest-1",
    channelId: "email-primary",
    periodStart: "2026-08-19T09:00:00.000Z",
    periodEnd: "2026-08-19T09:00:00.000Z",
    attemptNumber: 0,
    lastAttemptAt: null,
    lastOutcome: null,
  };
  const digest: FrozenAlertDigest = {
    ...pending,
    periodEnd: new Date(now).toISOString(),
    members: [
      {
        eventId: 7,
        ruleType: "failure-spike",
        policyDomain: "example.invalid",
        eventType: "failure-spike",
        severity: "warn",
        detail: null,
        createdAt: "2026-08-19T09:00:00.000Z",
      },
    ],
  };
  let open = true;
  const store: AlertMaintenanceStore = {
    listEventDeliveryObligations: () => Promise.resolve([]),
    listOpenDigests: () => Promise.resolve(open ? [pending] : []),
    listPendingDigests: () => Promise.resolve(open ? [] : [pending]),
    freezeDigest(_tenantId, _digestId, periodEnd) {
      operations.push(`freeze:${periodEnd}`);
      open = false;
      pending = { ...pending, periodEnd };
      return Promise.resolve({ ...digest, periodEnd });
    },
    loadDigest() {
      operations.push("load");
      return Promise.resolve({ ...digest, ...pending });
    },
    appendAttempt(_tenantId, attempt) {
      operations.push(`attempt:${String(attempt.attemptNumber)}`);
      pending = {
        ...pending,
        attemptNumber: attempt.attemptNumber,
        lastAttemptAt: attempt.at,
        lastOutcome: attempt.outcome,
      };
      return Promise.resolve();
    },
    setEventDeliveryState: () => Promise.reject(new Error("event path")),
    setDigestDelivered: () => Promise.reject(new Error("must not deliver")),
    failDigestAndCarryForward(_tenantId, digestId, nextDigestId) {
      operations.push(`carry:${digestId}:${nextDigestId}`);
      return Promise.resolve();
    },
  };
  const processor = new AlertMaintenanceProcessor({
    store,
    coordinator: {
      deferEvent: async () => undefined,
      confirmEvent: () => Promise.reject(new Error("event path")),
      scheduleNextRun(_kind, at) {
        operations.push(`schedule:${String(at)}`);
        return Promise.resolve();
      },
    },
    eventDelivery: { deliver: () => Promise.reject(new Error("event path")) },
    digestDelivery: {
      deliver(value) {
        operations.push(`deliver:${String(value.members.length)}`);
        return Promise.resolve({
          outcome: "retryable-failure",
          statusCode: 503,
          detail: null,
        });
      },
    },
    now: () => new Date(now),
    id: () =>
      pending.attemptNumber < 3 ? `attempt-${String(pending.attemptNumber + 1)}` : "digest-2",
  });

  await processor.processDigests("default", { freezeOpen: true });
  now += 5_000;
  await processor.processDigests("default", { freezeOpen: true });
  now += 10_000;
  await processor.processDigests("default", { freezeOpen: true });

  expect(operations.filter((value) => value.startsWith("freeze:"))).toHaveLength(1);
  expect(operations.filter((value) => value === "deliver:1")).toHaveLength(3);
  expect(operations.at(-1)).toBe("carry:digest-1:digest-2");
});

it("handles expired claim grace-period confirmation without aborting subsequent retries in the batch", async () => {
  const operations: string[] = [];
  const firstEvent: RetryableEventChannel = {
    ...retryWork(),
    eventId: 17,
    eventKey: "event-key-1",
    claimToken: "expired-claim-token",
    lastAttemptAt: "2026-08-19T09:58:00.000Z",
  };
  const secondEvent: RetryableEventChannel = {
    ...retryWork(),
    eventId: 18,
    eventKey: "event-key-2",
    claimToken: "fresh-claim-token",
    lastAttemptAt: "2026-08-19T09:59:50.000Z",
  };
  const store: AlertMaintenanceStore = {
    listEventDeliveryObligations: () => Promise.resolve([firstEvent, secondEvent]),
    listPendingDigests: () => Promise.resolve([]),
    freezeDigest: () => Promise.reject(new Error("digest path")),
    loadDigest: () => Promise.reject(new Error("digest path")),
    appendAttempt(_tenantId, attempt) {
      operations.push(`attempt:${String(attempt.eventId)}:${attempt.outcome}`);
      return Promise.resolve();
    },
    setEventDeliveryState(_tenantId, eventId, state) {
      operations.push(`state:${String(eventId)}:${state}`);
      return Promise.resolve();
    },
    setDigestDelivered: () => Promise.reject(new Error("digest path")),
    failDigestAndCarryForward: () => Promise.reject(new Error("digest path")),
  };
  const processor = new AlertMaintenanceProcessor({
    store,
    coordinator: {
      claimEvent(key) {
        operations.push(`reclaim:${key}`);
        return Promise.resolve({
          claimed: true,
          claimToken: "reclaimed-token",
          suppressedUntil: null,
        });
      },
      deferEvent: async () => undefined,
      confirmEvent(key, token) {
        operations.push(`confirm:${key}:${token}`);
        // First event's original claim expired past CLAIM_GRACE_MS (60s).
        return Promise.resolve(token !== "expired-claim-token");
      },
      scheduleNextRun: () => Promise.resolve(),
    },
    eventDelivery: {
      deliver(_channelId, _event, identity) {
        operations.push(`deliver:${String(identity.eventId)}`);
        return Promise.resolve({ outcome: "delivered", statusCode: 204, detail: null });
      },
    },
    digestDelivery: unreachableDigestDelivery(),
    now: () => new Date("2026-08-19T10:00:05.000Z"),
    id: () => `attempt-${String(operations.length)}`,
  });

  await expect(processor.processEventRetries("default")).resolves.toBeUndefined();
  expect(operations).toEqual([
    "deliver:17",
    "attempt:17:delivered",
    "state:17:delivered",
    "confirm:event-key-1:expired-claim-token",
    "reclaim:event-key-1",
    "confirm:event-key-1:reclaimed-token",
    "deliver:18",
    "attempt:18:delivered",
    "state:18:delivered",
    "confirm:event-key-2:fresh-claim-token",
  ]);
});

it("never delivers a digest with zero members", async () => {
  const operations: string[] = [];
  const emptyDigest: FrozenAlertDigest = {
    digestId: "empty-digest",
    channelId: "email-primary",
    periodStart: "2026-08-19T00:00:00.000Z",
    periodEnd: "2026-08-19T11:00:00.000Z",
    attemptNumber: 0,
    lastAttemptAt: null,
    lastOutcome: null,
    members: [],
  };
  const processor = new AlertMaintenanceProcessor({
    store: {
      listEventDeliveryObligations: () => Promise.resolve([]),
      listPendingDigests: () => Promise.resolve([emptyDigest]),
      freezeDigest: () => Promise.resolve(emptyDigest),
      loadDigest: () => Promise.resolve(emptyDigest),
      appendAttempt: () => {
        operations.push("append");
        return Promise.resolve();
      },
      setEventDeliveryState: () => Promise.reject(new Error("event path")),
      setDigestDelivered: () => {
        operations.push("delivered");
        return Promise.resolve();
      },
      failDigestAndCarryForward: () => {
        operations.push("carry");
        return Promise.resolve();
      },
    },
    coordinator: {
      deferEvent: async () => undefined,
      confirmEvent: () => Promise.resolve(true),
      scheduleNextRun: () => Promise.resolve(),
    },
    eventDelivery: { deliver: () => Promise.reject(new Error("event path")) },
    digestDelivery: {
      deliver: () => {
        operations.push("deliver");
        return Promise.resolve({ outcome: "delivered", statusCode: 200, detail: null });
      },
    },
    now: () => new Date("2026-08-19T11:00:00.000Z"),
  });

  await processor.processDigests("default");
  expect(operations).not.toContain("deliver");
  expect(operations).not.toContain("append");
});

it("waits past the 60s window reset before retrying a rate-limited event obligation", async () => {
  let now = Date.parse("2026-08-19T10:00:15.000Z");
  const operations: string[] = [];
  const work: RetryableEventChannel = {
    ...retryWork(),
    lastAttemptAt: "2026-08-19T10:00:00.000Z",
    lastOutcome: "retryable-failure",
    lastStatusCode: null,
    lastDetail: "Slack notifications are rate limited; retry will be coordinated.",
  };
  const processor = new AlertMaintenanceProcessor({
    store: eventStore(work, operations),
    coordinator: {
      deferEvent: async () => undefined,
      confirmEvent: () => Promise.resolve(true),
      scheduleNextRun(_kind, at) {
        operations.push(`schedule:${String(at)}`);
        return Promise.resolve();
      },
    },
    eventDelivery: {
      deliver() {
        operations.push("deliver");
        return Promise.resolve({ outcome: "delivered", statusCode: 204, detail: null });
      },
    },
    digestDelivery: unreachableDigestDelivery(),
    now: () => new Date(now),
    id: () => "attempt-2",
  });

  // At t+15s it is still inside the 60s window, so it must reschedule past t+60s without delivering.
  await processor.processEventRetries("default");
  expect(operations).toEqual([`schedule:${String(Date.parse("2026-08-19T10:01:01.000Z"))}`]);

  // At t+61s the window has reset, so delivery proceeds.
  now = Date.parse("2026-08-19T10:01:01.000Z");
  await processor.processEventRetries("default");
  expect(operations.slice(1)).toEqual(["deliver", "attempt:2:delivered", "state:delivered"]);
});

it("short-circuits remaining obligations on a capacity-deferred chat channel without burning attempts", async () => {
  const operations: string[] = [];
  const firstSlack: RetryableEventChannel = {
    ...retryWork(),
    eventId: 21,
    eventKey: "event-21",
    channelId: "slack-primary",
    attemptNumber: 1,
    lastAttemptAt: null,
    lastOutcome: null,
    createdAt: "2026-08-19T10:00:00.000Z",
  };
  const secondSlack: RetryableEventChannel = {
    ...firstSlack,
    eventId: 22,
    eventKey: "event-22",
  };
  const otherWebhook: RetryableEventChannel = {
    ...retryWork(),
    eventId: 23,
    eventKey: "event-23",
    channelId: "webhook-primary",
    attemptNumber: 1,
    lastAttemptAt: null,
    lastOutcome: null,
    createdAt: "2026-08-19T10:00:00.000Z",
  };
  const processor = new AlertMaintenanceProcessor({
    store: {
      listEventDeliveryObligations: () => Promise.resolve([firstSlack, secondSlack, otherWebhook]),
      listPendingDigests: () => Promise.resolve([]),
      freezeDigest: () => Promise.reject(new Error("digest path")),
      loadDigest: () => Promise.reject(new Error("digest path")),
      appendAttempt(_tenantId, attempt) {
        operations.push(
          `attempt:${String(attempt.eventId)}:${attempt.channelId}:${attempt.outcome}`,
        );
        return Promise.resolve();
      },
      setEventDeliveryState(_tenantId, eventId, state) {
        operations.push(`state:${String(eventId)}:${state}`);
        return Promise.resolve();
      },
      setDigestDelivered: () => Promise.reject(new Error("digest path")),
      failDigestAndCarryForward: () => Promise.reject(new Error("digest path")),
    },
    coordinator: {
      deferEvent: async () => undefined,
      confirmEvent: () => Promise.resolve(true),
      scheduleNextRun(_kind, at) {
        operations.push(`schedule:${String(at)}`);
        return Promise.resolve();
      },
    },
    eventDelivery: {
      deliver(channelId, _event, identity) {
        operations.push(`deliver:${String(identity.eventId)}:${channelId}`);
        if (channelId === "slack-primary") {
          return Promise.resolve({
            outcome: "deferred",
            statusCode: null,
            detail: "Slack notifications are rate limited; retry will be coordinated.",
          });
        }
        return Promise.resolve({ outcome: "delivered", statusCode: 204, detail: null });
      },
    },
    digestDelivery: unreachableDigestDelivery(),
    now: () => new Date("2026-08-19T10:01:00.000Z"),
    id: () => `attempt-${String(operations.length)}`,
  });

  await processor.processEventRetries("default");
  expect(operations).toEqual([
    "deliver:21:slack-primary",
    "deliver:23:webhook-primary",
    "attempt:23:webhook-primary:delivered",
    "state:23:delivered",
    `schedule:${String(Date.parse("2026-08-19T10:02:01.000Z"))}`,
  ]);
});

it("bounds capacity deferrals with a safety age ceiling so stuck channels still terminate", async () => {
  const operations: string[] = [];
  const staleObligation: RetryableEventChannel = {
    ...retryWork(),
    eventId: 31,
    eventKey: "event-31",
    channelId: "slack-primary",
    attemptNumber: 3,
    lastAttemptAt: "2026-08-19T11:00:00.000Z",
    lastOutcome: "retryable-failure",
    lastStatusCode: null,
    lastDetail: "Slack notifications are rate limited; retry will be coordinated.",
    createdAt: "2026-08-19T10:00:00.000Z",
  };
  const processor = new AlertMaintenanceProcessor({
    store: eventStore(staleObligation, operations),
    coordinator: {
      deferEvent: async () => undefined,
      confirmEvent: () => Promise.resolve(true),
      scheduleNextRun(_kind, at) {
        operations.push(`schedule:${String(at)}`);
        return Promise.resolve();
      },
    },
    eventDelivery: {
      deliver: () =>
        Promise.resolve({
          outcome: "deferred",
          statusCode: null,
          detail: "Slack notifications are rate limited; retry will be coordinated.",
        }),
    },
    digestDelivery: unreachableDigestDelivery(),
    now: () => new Date("2026-08-19T11:01:05.000Z"),
    id: () => "attempt-3",
  });

  await processor.processEventRetries("default");
  expect(operations).toEqual(["attempt:3:retryable-failure", "state:failed"]);
});

it("reserves a pending claim when the second attempt hits HTTP 429 and confirms on delivery", async () => {
  let now = Date.parse("2026-08-19T10:00:05.000Z");
  const operations: string[] = [];
  let calls = 0;
  const processor = new AlertMaintenanceProcessor({
    store: eventStore(retryWork(), operations),
    coordinator: {
      async deferEvent(key, token, withinMs) {
        operations.push(["defer", key, token, withinMs].join(":"));
      },
      async confirmEvent(key, token) {
        operations.push(["confirm", key, token].join(":"));
        return true;
      },
      async scheduleNextRun(_kind, at) {
        operations.push(["schedule", at - now].join(":"));
      },
    },
    eventDelivery: {
      async deliver() {
        calls++;
        return calls === 1
          ? { outcome: "retryable-failure", statusCode: 429, detail: null }
          : { outcome: "delivered", statusCode: 204, detail: null };
      },
    },
    digestDelivery: unreachableDigestDelivery(),
    now: () => new Date(now),
  });
  await processor.processEventRetries("default");
  expect(operations).toEqual([
    "attempt:2:retryable-failure",
    "defer:event-key:claim-token:300000",
    "schedule:61000",
  ]);
  now += 60_000;
  await processor.processEventRetries("default");
  expect(calls).toBe(1);
  now += 1000;
  await processor.processEventRetries("default");
  expect(operations.slice(-3)).toEqual([
    "attempt:3:delivered",
    "state:delivered",
    "confirm:event-key:claim-token",
  ]);
});

function retryWork(): RetryableEventChannel {
  return {
    eventId: 17,
    eventKey: "event-key",
    claimToken: "claim-token",
    deliveryState: "pending",
    request: {
      tenantId: "default",
      ruleId: 2,
      ruleType: "failure-spike",
      eventKey: "event-key",
      policyDomain: "example.invalid",
      eventType: "failure-spike",
      severity: "critical",
      detail: null,
      delivery: "immediate",
      channelIds: ["webhook-primary"],
      dedupeWindowSeconds: 300,
    },
    channelId: "webhook-primary",
    attemptNumber: 2,
    lastAttemptAt: "2026-08-19T10:00:00.000Z",
    lastOutcome: "retryable-failure",
    anotherChannelDelivered: false,
  };
}

function eventStore(initial: RetryableEventChannel, operations: string[]): AlertMaintenanceStore {
  let work: RetryableEventChannel | null = initial;
  return {
    listEventDeliveryObligations: () => Promise.resolve(work === null ? [] : [work]),
    listPendingDigests: () => Promise.resolve([]),
    freezeDigest: () => Promise.reject(new Error("digest path")),
    loadDigest: () => Promise.reject(new Error("digest path")),
    appendAttempt(_tenantId, attempt) {
      operations.push(`attempt:${String(attempt.attemptNumber)}:${attempt.outcome}`);
      work =
        attempt.outcome === "retryable-failure" && attempt.attemptNumber < 3
          ? {
              ...initial,
              attemptNumber: attempt.attemptNumber + 1,
              lastAttemptAt: attempt.at,
              lastOutcome: attempt.outcome,
              lastStatusCode: attempt.statusCode,
            }
          : null;
      return Promise.resolve();
    },
    setEventDeliveryState(_tenantId, _eventId, state) {
      operations.push(`state:${state}`);
      return Promise.resolve();
    },
    setDigestDelivered: () => Promise.reject(new Error("digest path")),
    failDigestAndCarryForward: () => Promise.reject(new Error("digest path")),
  };
}

function unreachableDigestDelivery() {
  return { deliver: () => Promise.reject(new Error("digest path")) };
}
