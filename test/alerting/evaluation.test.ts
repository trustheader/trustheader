import { describe, expect, it, vi } from "vitest";

import { AlertEvaluationEngine, type AlertEvaluationStore } from "../../src/alerting/evaluation";
import type { AlertRuleRecord } from "../../src/alerting/repository";

const now = new Date("2026-08-19T10:00:00.000Z");

describe("alert evaluation engine", () => {
  it("persists cadence so a fresh engine skips a rule that is not due", async () => {
    const store = evaluationStore([rule(1, "synthetic")]);
    const evaluate = vi.fn(() => Promise.resolve(null));
    const dispatcher = { dispatch: vi.fn() };

    for (let run = 0; run < 2; run += 1) {
      const engine = new AlertEvaluationEngine({
        store,
        dispatcher,
        evaluators: [{ ruleType: "synthetic", evaluate }],
        now: () => now,
      });
      await engine.evaluate({
        tenantId: "default",
        policyDomains: ["example.invalid"],
        deadlineAt: now.getTime() + 60_000,
      });
    }

    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(store.markEvaluated.mock.calls).toContainEqual([
      "default",
      1,
      "example.invalid",
      now.toISOString(),
    ]);
  });

  it("isolates one evaluator failure and dispatches a later eligible rule", async () => {
    const store = evaluationStore([rule(1, "broken"), rule(2, "working", { threshold: 5 })]);
    const dispatch = vi.fn(() => Promise.resolve({ state: "delivered" as const, delivered: 1 }));
    const engine = new AlertEvaluationEngine({
      store,
      dispatcher: { dispatch },
      evaluators: [
        {
          ruleType: "broken",
          evaluate: () => Promise.reject(new Error("synthetic failure")),
        },
        {
          ruleType: "working",
          evaluate: () =>
            Promise.resolve({
              value: 7,
              eventType: "threshold-crossed",
              severity: "critical" as const,
              detail: "Synthetic threshold crossed.",
            }),
        },
      ],
      now: () => now,
    });

    const result = await engine.evaluate({
      tenantId: "default",
      policyDomains: ["example.invalid"],
      deadlineAt: now.getTime() + 60_000,
    });

    expect(result.errors).toEqual([
      expect.objectContaining({
        ruleId: 1,
        policyDomain: "example.invalid",
        stage: "evaluate",
      }),
    ]);
    expect(dispatch).toHaveBeenCalledWith({
      tenantId: "default",
      ruleId: 2,
      ruleType: "working",
      eventKey: "2:example.invalid:threshold-crossed",
      policyDomain: "example.invalid",
      eventType: "threshold-crossed",
      severity: "critical",
      detail: "Synthetic threshold crossed.",
      delivery: "immediate",
      channelIds: ["primary"],
      dedupeWindowSeconds: 300,
    });
    expect(result.dispatched).toBe(1);
  });

  it("does not evaluate a domain excluded by the rule scope", async () => {
    const store = evaluationStore([rule(1, "synthetic", { scope: ["included.example.invalid"] })]);
    const evaluate = vi.fn(() => Promise.resolve(null));
    const engine = new AlertEvaluationEngine({
      store,
      dispatcher: { dispatch: vi.fn() },
      evaluators: [{ ruleType: "synthetic", evaluate }],
      now: () => now,
    });

    const result = await engine.evaluate({
      tenantId: "default",
      policyDomains: ["excluded.example.invalid"],
      deadlineAt: now.getTime() + 60_000,
    });

    expect(evaluate).not.toHaveBeenCalled();
    expect(result.skipped).toBe(1);
  });

  it("rejects an explicitly empty evaluator event key", async () => {
    const dispatch = vi.fn();
    const engine = new AlertEvaluationEngine({
      store: evaluationStore([rule(1, "synthetic")]),
      dispatcher: { dispatch },
      evaluators: [
        {
          ruleType: "synthetic",
          evaluate: () =>
            Promise.resolve({
              value: 2,
              eventType: "threshold-crossed",
              eventKey: "   ",
              severity: "critical" as const,
              detail: null,
            }),
        },
      ],
      now: () => now,
    });

    const result = await engine.evaluate({
      tenantId: "default",
      policyDomains: ["example.invalid"],
      deadlineAt: now.getTime() + 60_000,
    });

    expect(result.errors).toEqual([expect.objectContaining({ stage: "evaluate" })]);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("persists tenant-wide cadence independently from domain cadence", async () => {
    const store = evaluationStore([rule(1, "tenant-health")]);
    const evaluate = vi.fn(() => Promise.resolve(null));
    const engine = new AlertEvaluationEngine({
      store,
      dispatcher: { dispatch: vi.fn() },
      evaluators: [
        {
          ruleType: "tenant-health",
          scopeKind: "tenant",
          evaluate,
        },
      ],
      now: () => now,
    });

    for (let run = 0; run < 2; run += 1) {
      await engine.evaluate({
        tenantId: "default",
        policyDomains: [null],
        deadlineAt: now.getTime() + 60_000,
      });
    }

    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(store.markEvaluated.mock.calls).toContainEqual(["default", 1, null, now.toISOString()]);
  });

  it("emits one tenant quiet event and suppresses simultaneous domain no-report events", async () => {
    const store = evaluationStore([
      rule(1, "ingest-pipeline-quiet"),
      rule(2, "no-report", { scope: ["one.example.invalid"] }),
      rule(3, "no-report", { scope: ["two.example.invalid"] }),
    ]);
    const dispatch = vi.fn(() => Promise.resolve({ state: "delivered" as const, delivered: 1 }));
    const tenantEvaluate = vi.fn(() =>
      Promise.resolve({
        value: 1,
        eventType: "ingest-pipeline-quiet",
        severity: "critical" as const,
        detail: "tenant receipt deadline reached",
      }),
    );
    const domainEvaluate = vi.fn(() =>
      Promise.resolve({
        value: 1,
        eventType: "no-report",
        severity: "warn" as const,
        detail: "domain receipt deadline reached",
      }),
    );
    const engine = new AlertEvaluationEngine({
      store,
      dispatcher: { dispatch },
      evaluators: [
        {
          ruleType: "ingest-pipeline-quiet",
          scopeKind: "tenant",
          evaluate: tenantEvaluate,
        },
        { ruleType: "no-report", evaluate: domainEvaluate },
      ],
      now: () => now,
    });

    const result = await engine.evaluate({
      tenantId: "default",
      policyDomains: ["one.example.invalid", "two.example.invalid", null],
      deadlineAt: now.getTime() + 60_000,
    });

    expect(tenantEvaluate).toHaveBeenCalledTimes(1);
    expect(domainEvaluate).toHaveBeenCalledTimes(2);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        ruleType: "ingest-pipeline-quiet",
        policyDomain: null,
        eventType: "ingest-pipeline-quiet",
        channelIds: ["primary"],
      }),
    );
    expect(result).toMatchObject({ evaluated: 3, suppressed: 2, dispatched: 1 });
    expect(store.markEvaluated.mock.calls).toEqual([
      ["default", 1, null, now.toISOString()],
      ["default", 2, "one.example.invalid", now.toISOString()],
      ["default", 3, "two.example.invalid", now.toISOString()],
    ]);
  });

  it("still emits per-domain no-report events while the tenant receipt is fresh", async () => {
    const store = evaluationStore([
      rule(1, "ingest-pipeline-quiet"),
      rule(2, "no-report", { scope: ["one.example.invalid"] }),
    ]);
    const dispatch = vi.fn(() => Promise.resolve({ state: "delivered" as const, delivered: 1 }));
    const engine = new AlertEvaluationEngine({
      store,
      dispatcher: { dispatch },
      evaluators: [
        {
          ruleType: "ingest-pipeline-quiet",
          scopeKind: "tenant",
          evaluate: () => Promise.resolve(null),
        },
        {
          ruleType: "no-report",
          evaluate: () =>
            Promise.resolve({
              value: 1,
              eventType: "no-report",
              severity: "warn" as const,
              detail: null,
            }),
        },
      ],
      now: () => now,
    });

    const result = await engine.evaluate({
      tenantId: "default",
      policyDomains: ["one.example.invalid", null],
      deadlineAt: now.getTime() + 60_000,
    });

    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ ruleType: "no-report", policyDomain: "one.example.invalid" }),
    );
    expect(result).toMatchObject({ evaluated: 2, suppressed: 0, dispatched: 1 });
  });

  it("suppresses domain alarms from a fresh quiet verdict when tenant cadence is not due", async () => {
    const store = evaluationStore([
      rule(1, "ingest-pipeline-quiet"),
      rule(2, "no-report", { scope: ["one.example.invalid"] }),
    ]);
    await store.markEvaluated("default", 1, null, now.toISOString());
    const dispatch = vi.fn(() => Promise.resolve({ state: "delivered" as const, delivered: 1 }));
    const tenantEvaluate = vi.fn(() =>
      Promise.resolve({
        value: 1,
        eventType: "ingest-pipeline-quiet",
        severity: "critical" as const,
        detail: "tenant receipt deadline reached",
      }),
    );
    const domainEvaluate = vi.fn(() =>
      Promise.resolve({
        value: 1,
        eventType: "no-report",
        severity: "warn" as const,
        detail: "domain receipt deadline reached",
      }),
    );
    const engine = new AlertEvaluationEngine({
      store,
      dispatcher: { dispatch },
      evaluators: [
        {
          ruleType: "ingest-pipeline-quiet",
          scopeKind: "tenant",
          evaluate: tenantEvaluate,
        },
        { ruleType: "no-report", evaluate: domainEvaluate },
      ],
      now: () => now,
    });

    const result = await engine.evaluate({
      tenantId: "default",
      policyDomains: ["one.example.invalid", null],
      deadlineAt: now.getTime() + 60_000,
    });

    expect(tenantEvaluate).toHaveBeenCalledTimes(1);
    expect(domainEvaluate).toHaveBeenCalledTimes(1);
    expect(dispatch).not.toHaveBeenCalled();
    expect(result).toMatchObject({ evaluated: 1, skipped: 3, suppressed: 1, dispatched: 0 });
  });

  it("resumes only undispatched signals after the deadline in a fresh engine", async () => {
    const store = evaluationStore([rule(1, "burst", { dedupeWindowSeconds: 0 })]);
    let time = now.getTime();
    const keys: (string | null)[] = [];
    const signals = Array.from({ length: 50 }, (_, index) => ({
      value: 1,
      eventType: "burst",
      eventKey: String(index),
      severity: "warn" as const,
      detail: null,
    }));
    const evaluate = vi
      .fn()
      .mockResolvedValueOnce({
        ...signals[0],
        additionalSignals: signals.slice(1),
      })
      .mockResolvedValue(null);
    const engine = () =>
      new AlertEvaluationEngine({
        store,
        evaluators: [{ ruleType: "burst", evaluate }],
        now: () => new Date(time),
        dispatcher: {
          dispatch(request) {
            keys.push(request.eventKey);
            time += 1_000;
            return Promise.resolve({ state: "delivered", delivered: 1 });
          },
        },
      });
    const request = { tenantId: "default", policyDomains: ["example.invalid"] };
    const first = await engine().evaluate({ ...request, deadlineAt: time + 29_000 });
    expect(first).toMatchObject({ dispatched: 29, deadlineReached: true, errors: [] });
    expect(store.markEvaluated).not.toHaveBeenCalled();
    const second = await engine().evaluate({
      ...request,
      deadlineAt: time + 29_000,
      continuation: structuredClone(first.continuation),
    });
    expect(second).toMatchObject({ dispatched: 21, deadlineReached: false, errors: [] });
    expect(keys).toEqual(signals.map((signal) => signal.eventKey));
    expect(store.markEvaluated).toHaveBeenCalledOnce();
  });

  it("dispatches every signal in additionalSignals alongside the primary signal", async () => {
    const dispatch = vi.fn((_request: { readonly eventKey: string | null }) =>
      Promise.resolve({ state: "delivered" as const, delivered: 1 }),
    );
    const engine = new AlertEvaluationEngine({
      store: evaluationStore([rule(1, "multi-signal")]),
      dispatcher: { dispatch },
      evaluators: [
        {
          ruleType: "multi-signal",
          evaluate: () =>
            Promise.resolve({
              value: 10,
              eventType: "signal-a",
              eventKey: "1:example.invalid:signal-a",
              severity: "warn" as const,
              detail: null,
              additionalSignals: [
                {
                  value: 8,
                  eventType: "signal-b",
                  eventKey: "1:example.invalid:signal-b",
                  severity: "warn" as const,
                  detail: null,
                },
                {
                  value: 6,
                  eventType: "signal-c",
                  eventKey: "1:example.invalid:signal-c",
                  severity: "warn" as const,
                  detail: null,
                },
              ],
            }),
        },
      ],
      now: () => now,
    });

    const result = await engine.evaluate({
      tenantId: "default",
      policyDomains: ["example.invalid"],
      deadlineAt: now.getTime() + 60_000,
    });

    expect(result).toMatchObject({ evaluated: 1, dispatched: 3, errors: [] });
    expect(dispatch).toHaveBeenCalledTimes(3);
    expect(dispatch.mock.calls.map(([arg]) => arg.eventKey)).toEqual([
      "1:example.invalid:signal-a",
      "1:example.invalid:signal-b",
      "1:example.invalid:signal-c",
    ]);
  });
});

function rule(
  ruleId: number,
  ruleType: string,
  overrides: Partial<AlertRuleRecord["config"]> = {},
): AlertRuleRecord {
  return {
    ruleId,
    ruleType,
    enabled: true,
    severity: "critical",
    config: {
      configVersion: 1,
      delivery: "immediate",
      scope: "all",
      channelIds: ["primary"],
      threshold: 1,
      evaluationIntervalSeconds: 3600,
      dedupeWindowSeconds: 300,
      baselineWindowDays: null,
      comparisonWindowDays: null,
      suppressions: [],
      parameters: {},
      ...overrides,
    },
  };
}

function evaluationStore(rules: readonly AlertRuleRecord[]): AlertEvaluationStore & {
  markEvaluated: ReturnType<typeof vi.fn<AlertEvaluationStore["markEvaluated"]>>;
} {
  const evaluated = new Map<string, string>();
  const markEvaluated = vi.fn<AlertEvaluationStore["markEvaluated"]>(
    (tenantId, ruleId, policyDomain, evaluatedAt) => {
      evaluated.set(`${tenantId}:${String(ruleId)}:${policyDomain ?? "tenant"}`, evaluatedAt);
      return Promise.resolve();
    },
  );
  return {
    listRules: () => Promise.resolve(rules),
    lastEvaluatedAt(tenantId, ruleId, policyDomain) {
      return Promise.resolve(
        evaluated.get(`${tenantId}:${String(ruleId)}:${policyDomain ?? "tenant"}`) ?? null,
      );
    },
    markEvaluated,
  };
}

it("runs the affected family once after fresh evidence inside the interval", async () => {
  const store = evaluationStore([rule(1, "failure-spike-delivery-health"), rule(2, "no-report")]);
  const evaluate = vi.fn(async () => null);
  let clock = now.getTime();
  const engine = new AlertEvaluationEngine({
    store,
    dispatcher: { dispatch: vi.fn() },
    evaluators: ["failure-spike-delivery-health", "no-report"].map((ruleType) => ({
      ruleType,
      evaluate,
    })),
    now: () => new Date(clock),
  });
  const request = {
    tenantId: "default",
    policyDomains: ["example.invalid"],
    deadlineAt: clock + 60000,
  };
  await engine.evaluate(request);
  clock += 100;
  const wake = { ...request, triggeredAt: { "failure-spike-delivery-health": clock } };
  expect((await engine.evaluate(wake)).evaluated).toBe(1);
  expect((await engine.evaluate(wake)).evaluated).toBe(0);
});

it("rechecks evidence received during a multi-chunk dispatch using the original observation time", async () => {
  const store = evaluationStore([rule(1, "burst")]);
  let time = now.getTime();
  const keys: (string | null)[] = [];
  const signal = (eventKey: string) => ({
    eventKey,
    eventType: "burst",
    detail: null,
    severity: "warn" as const,
    value: 1,
  });
  const evaluate = vi
    .fn()
    .mockResolvedValueOnce({
      ...signal("first"),
      additionalSignals: [signal("second"), signal("third")],
    })
    .mockResolvedValueOnce(signal("fresh"));
  const engine = new AlertEvaluationEngine({
    store,
    evaluators: [{ ruleType: "burst", evaluate }],
    now: () => new Date(time),
    dispatcher: {
      async dispatch(request) {
        keys.push(request.eventKey);
        time += 1000;
        return { state: "delivered", delivered: 1 };
      },
    },
  });
  const request = { tenantId: "default", policyDomains: ["example.invalid"] };
  const first = await engine.evaluate({ ...request, deadlineAt: time + 1000 });
  const trigger = { burst: time };
  const second = await engine.evaluate({
    ...request,
    deadlineAt: time + 1000,
    triggeredAt: trigger,
    continuation: first.continuation,
  });
  const third = await engine.evaluate({
    ...request,
    deadlineAt: time + 60000,
    triggeredAt: trigger,
    continuation: second.continuation,
  });
  expect(third.errors).toEqual([]);
  expect(keys).toEqual(["first", "second", "third", "fresh"]);
  expect(store.markEvaluated.mock.calls[0]?.[3]).toBe(now.toISOString());
  expect(evaluate).toHaveBeenCalledTimes(2);
});

it("revisits an earlier rule triggered while a later rule has pending signals", async () => {
  const store = evaluationStore([rule(1, "earlier"), rule(2, "burst")]);
  let time = now.getTime();
  const earlier = vi.fn(async () => null);
  const signal = { eventType: "burst", detail: null, severity: "warn" as const, value: 1 };
  const burst = vi.fn(async () => ({
    ...signal,
    eventKey: "first",
    additionalSignals: [{ ...signal, eventKey: "second" }],
  }));
  const keys: (string | null)[] = [];
  const engine = new AlertEvaluationEngine({
    store,
    evaluators: [
      { ruleType: "earlier", evaluate: earlier },
      { ruleType: "burst", evaluate: burst },
    ],
    now: () => new Date(time),
    dispatcher: {
      async dispatch(request) {
        keys.push(request.eventKey);
        time += 1000;
        return { state: "delivered", delivered: 1 };
      },
    },
  });
  const request = { tenantId: "default", policyDomains: ["example.invalid"] };
  const first = await engine.evaluate({ ...request, deadlineAt: time + 1000 });
  expect(first.continuation?.ruleId).toBe(2);
  const second = await engine.evaluate({
    ...request,
    deadlineAt: time + 60000,
    triggeredAt: { earlier: time },
    continuation: first.continuation,
  });
  expect(second).toMatchObject({ continuation: null, errors: [], deadlineReached: false });
  expect(earlier).toHaveBeenCalledTimes(2);
  expect(burst).toHaveBeenCalledOnce();
  expect(keys).toEqual(["first", "second"]);
});
