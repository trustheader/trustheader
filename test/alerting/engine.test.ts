import { expect, it } from "vitest";

import { AlertEventDispatcher, parseAlertRuleConfig } from "../../src/alerting/engine";

it("skips claiming for a null event key and confirms an immediate event on first channel success", async () => {
  const operations: string[] = [];
  const dispatcher = new AlertEventDispatcher({
    coordinator: {
      claimEvent: () => Promise.reject(new Error("claim must be skipped")),
      deferEvent: async () => undefined,
      confirmEvent: () => Promise.reject(new Error("confirm must be skipped")),
      releaseClaim: () => Promise.reject(new Error("release must be skipped")),
      scheduleNextRun: () => Promise.resolve(),
    },
    store: dispatcherStore(operations),
    delivery: {
      deliver(channelId, ...args: unknown[]) {
        const identity = args[1] as { readonly eventId?: unknown } | undefined;
        operations.push(`identity:${String(identity?.eventId)}`);
        operations.push(`deliver:${channelId}`);
        return Promise.resolve(
          channelId === "working"
            ? { outcome: "delivered" as const, statusCode: 204, detail: null }
            : {
                outcome: "permanent-failure" as const,
                statusCode: 400,
                detail: "Rejected request.",
              },
        );
      },
    },
    now: () => new Date("2026-08-19T07:00:00.000Z"),
    id: () => `attempt-${String(operations.length)}`,
  });

  const result = await dispatcher.dispatch({
    tenantId: "default",
    ruleId: 1,
    ruleType: "synthetic",
    eventKey: null,
    policyDomain: "example.invalid",
    eventType: "synthetic",
    severity: "critical",
    detail: null,
    delivery: "immediate",
    channelIds: ["broken", "working"],
    dedupeWindowSeconds: 300,
  });

  expect(result).toMatchObject({ state: "delivered", delivered: 1 });
  expect(operations).toEqual([
    "create-immediate:broken,working",
    "identity:41",
    "deliver:broken",
    "attempt:broken:permanent-failure",
    "identity:41",
    "deliver:working",
    "attempt:working:delivered",
    "state:delivered",
  ]);
});

it("persists the event idempotency key on the first immediate webhook attempt", async () => {
  const attempts: unknown[] = [];
  const dispatcher = new AlertEventDispatcher({
    coordinator: {
      claimEvent: () => Promise.reject(new Error("claim must be skipped")),
      deferEvent: async () => undefined,
      confirmEvent: () => Promise.reject(new Error("confirm must be skipped")),
      releaseClaim: () => Promise.reject(new Error("release must be skipped")),
      scheduleNextRun: () => Promise.resolve(),
    },
    store: {
      ...dispatcherStore([]),
      appendAttempt(_tenantId: string, attempt: unknown) {
        attempts.push(attempt);
        return Promise.resolve();
      },
    },
    delivery: {
      deliver: () =>
        Promise.resolve({
          outcome: "delivered" as const,
          statusCode: 204,
          detail: null,
        }),
    },
    now: () => new Date("2026-08-19T07:00:00.000Z"),
    id: () => "attempt-1",
  });

  await expect(
    dispatcher.dispatch({
      tenantId: "default",
      ruleId: 1,
      ruleType: "synthetic",
      eventKey: null,
      policyDomain: "example.invalid",
      eventType: "synthetic",
      severity: "critical",
      detail: null,
      delivery: "immediate",
      channelIds: ["webhook-primary"],
      dedupeWindowSeconds: 300,
    }),
  ).resolves.toMatchObject({ state: "delivered", delivered: 1 });

  expect(attempts).toEqual([
    expect.objectContaining({
      eventId: 41,
      channelId: "webhook-primary",
      attemptNumber: 1,
      idempotencyKey: "event:41:channel:webhook-primary",
    }),
  ]);
});

it("releases a claimed event when persistence fails before delivery", async () => {
  const operations: string[] = [];
  const dispatcher = new AlertEventDispatcher({
    coordinator: {
      claimEvent: () =>
        Promise.resolve({
          claimed: true,
          claimToken: "claim-1",
          suppressedUntil: null,
        }),
      deferEvent: async () => undefined,
      confirmEvent: () => Promise.resolve(true),
      releaseClaim(key, token) {
        operations.push(`release:${key}:${token}`);
        return Promise.resolve(true);
      },
      scheduleNextRun: () => Promise.resolve(),
    },
    store: {
      ...dispatcherStore(operations),
      createImmediateEvent: () => Promise.reject(new Error("D1 unavailable")),
    },
    delivery: {
      deliver: () => Promise.reject(new Error("delivery must not run")),
    },
    now: () => new Date("2026-08-19T07:00:00.000Z"),
    id: () => "attempt-1",
  });

  await expect(
    dispatcher.dispatch({
      tenantId: "default",
      ruleId: 1,
      ruleType: "synthetic",
      eventKey: "1:example.invalid:synthetic",
      policyDomain: "example.invalid",
      eventType: "synthetic",
      severity: "critical",
      detail: null,
      delivery: "immediate",
      channelIds: ["working"],
      dedupeWindowSeconds: 300,
    }),
  ).rejects.toThrow("D1 unavailable");
  expect(operations).toEqual(["release:1:example.invalid:synthetic:claim-1"]);
});

it("records a thrown channel as retryable and continues to a succeeding channel", async () => {
  const operations: string[] = [];
  const scheduled: number[] = [];
  const dispatcher = new AlertEventDispatcher({
    coordinator: {
      claimEvent: () =>
        Promise.resolve({
          claimed: true,
          claimToken: "claim-1",
          suppressedUntil: null,
        }),
      deferEvent: async () => undefined,
      confirmEvent: () => Promise.resolve(true),
      releaseClaim: () => Promise.resolve(true),
      scheduleNextRun(_kind, at) {
        scheduled.push(at);
        return Promise.resolve();
      },
    },
    store: dispatcherStore(operations),
    delivery: {
      deliver(channelId) {
        if (channelId === "broken") return Promise.reject(new Error("network unavailable"));
        return Promise.resolve({
          outcome: "delivered" as const,
          statusCode: 204,
          detail: null,
        });
      },
    },
    now: () => new Date("2026-08-19T07:00:00.000Z"),
    id: () => `attempt-${String(operations.length)}`,
  });

  await expect(
    dispatcher.dispatch({
      tenantId: "default",
      ruleId: 1,
      ruleType: "synthetic",
      eventKey: "1:example.invalid:synthetic",
      policyDomain: "example.invalid",
      eventType: "synthetic",
      severity: "critical",
      detail: null,
      delivery: "immediate",
      channelIds: ["broken", "working"],
      dedupeWindowSeconds: 300,
    }),
  ).resolves.toMatchObject({ state: "delivered", delivered: 1 });
  expect(operations).toContain("attempt:broken:retryable-failure");
  expect(operations).toContain("attempt:working:delivered");
  expect(scheduled).toEqual([Date.parse("2026-08-19T07:00:05.000Z")]);
});

it("schedules a rate-limited chat retry past the 60s window reset instead of exhausting in 15s", async () => {
  const operations: string[] = [];
  const scheduled: number[] = [];
  const now = new Date("2026-08-19T07:00:00.000Z");
  const dispatcher = new AlertEventDispatcher({
    coordinator: {
      claimEvent: () =>
        Promise.resolve({
          claimed: true,
          claimToken: "claim-1",
          suppressedUntil: null,
        }),
      deferEvent: async () => undefined,
      confirmEvent: () => Promise.resolve(true),
      releaseClaim: () => Promise.resolve(true),
      scheduleNextRun(_kind, at) {
        scheduled.push(at);
        return Promise.resolve();
      },
    },
    store: dispatcherStore(operations),
    delivery: {
      deliver: () =>
        Promise.resolve({
          outcome: "retryable-failure" as const,
          statusCode: null,
          detail: "Slack notifications are rate limited; retry will be coordinated.",
        }),
    },
    now: () => now,
    id: () => `attempt-${String(operations.length)}`,
  });

  await expect(
    dispatcher.dispatch({
      tenantId: "default",
      ruleId: 1,
      ruleType: "synthetic",
      eventKey: "1:example.invalid:rate-limited",
      policyDomain: "example.invalid",
      eventType: "synthetic",
      severity: "critical",
      detail: null,
      delivery: "immediate",
      channelIds: ["slack-primary"],
      dedupeWindowSeconds: 300,
    }),
  ).resolves.toMatchObject({ state: "pending", delivered: 0 });
  expect(scheduled).toHaveLength(1);
  expect(scheduled[0]).toBeGreaterThan(now.getTime() + 60_000);
});

function dispatcherStore(operations: string[]) {
  return {
    createEvent(_tenantId: string, event: { deliveryState: string }) {
      operations.push(`create:${event.deliveryState}`);
      return Promise.resolve({ eventId: 41 });
    },
    createImmediateEvent(_tenantId: string, event: { readonly channelIds: readonly string[] }) {
      operations.push(`create-immediate:${event.channelIds.join(",")}`);
      return Promise.resolve({ eventId: 41 });
    },
    createDigestedEvent(_tenantId: string, event: { deliveryState: string }) {
      operations.push(`create:${event.deliveryState}`);
      return Promise.resolve({ eventId: 41 });
    },
    appendAttempt(_tenantId: string, attempt: { channelId: string; outcome: string }) {
      operations.push(`attempt:${attempt.channelId}:${attempt.outcome}`);
      return Promise.resolve();
    },
    setEventDeliveryState(_tenantId: string, _eventId: number, state: string) {
      operations.push(`state:${state}`);
      return Promise.resolve();
    },
  };
}

it("reads frozen version 1 and legacy rule configuration without rewriting rows", () => {
  const parameters: Record<string, string | number | boolean> = {
    includeForwarders: false,
  };
  Object.defineProperty(parameters, "__proto__", {
    value: "retained",
    enumerable: true,
  });
  const frozen = parseAlertRuleConfig(
    JSON.stringify({
      configVersion: 1,
      delivery: "immediate",
      scope: ["example.invalid"],
      channelIds: [],
      threshold: 4,
      evaluationIntervalSeconds: 60,
      dedupeWindowSeconds: 300,
      baselineWindowDays: 14,
      comparisonWindowDays: 1,
      suppressions: [],
      parameters,
    }),
    "critical",
  );
  expect(frozen).toEqual({
    configVersion: 1,
    delivery: "immediate",
    scope: ["example.invalid"],
    channelIds: [],
    threshold: 4,
    evaluationIntervalSeconds: 60,
    dedupeWindowSeconds: 300,
    baselineWindowDays: 14,
    comparisonWindowDays: 1,
    suppressions: [],
    parameters,
  });
  expect(Object.hasOwn(frozen.parameters, "__proto__")).toBe(true);
  expect(Object.getOwnPropertyDescriptor(frozen.parameters, "__proto__")?.value).toBe("retained");

  expect(
    parseAlertRuleConfig(
      JSON.stringify({
        threshold: 2,
        channels: ["operations"],
        evaluationIntervalSeconds: 120,
        dedupeWindowSeconds: 600,
        suppressions: [],
      }),
      "warn",
    ),
  ).toEqual({
    configVersion: 1,
    delivery: "digest",
    scope: "all",
    channelIds: ["operations"],
    threshold: 2,
    evaluationIntervalSeconds: 120,
    dedupeWindowSeconds: 600,
    baselineWindowDays: null,
    comparisonWindowDays: null,
    suppressions: [],
    parameters: {},
  });
});
