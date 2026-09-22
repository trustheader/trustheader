import { describe, expect, it, vi } from "vitest";

import type { AlertDispatchRequest } from "../../src/alerting/engine";
import {
  type AlertTemplateTrigger,
  runAlertTemplateTriggerHarness,
  triggerDesignedAlertTemplate,
} from "../../src/alerting/template-trigger-harness";

const eventBase: AlertDispatchRequest = {
  tenantId: "default",
  ruleId: 1,
  ruleType: "synthetic-real-shaped-rule",
  eventKey: null,
  policyDomain: "example.invalid",
  eventType: "new-sender",
  severity: "warn",
  detail: JSON.stringify({
    sourceIp: "192.0.2.10",
    messageCount: 5,
    observationHours: 24,
    previouslyObserved: false,
    onboardingUrl: "/sources/192.0.2.10",
  }),
  delivery: "digest",
  channelIds: ["primary"],
  dedupeWindowSeconds: 300,
};

const digest = {
  digestId: "digest-real-shaped",
  channelId: "primary",
  periodStart: "2026-08-18T00:00:00.000Z",
  periodEnd: "2026-08-19T00:00:00.000Z",
  attemptNumber: 0,
  lastAttemptAt: null,
  lastOutcome: null,
  members: [],
} as const;

describe("alert template trigger harness", () => {
  it("runs exactly five designed events plus one digest and records timestamps", async () => {
    const dispatch = vi.fn(() => Promise.resolve({ state: "delivered" }));
    const deliverDigest = vi.fn(() => Promise.resolve({ outcome: "delivered" }));
    const triggers: readonly AlertTemplateTrigger[] = [
      { kind: "event", event: eventBase },
      {
        kind: "event",
        event: {
          ...eventBase,
          eventType: "aligned-pass-rate-regression",
          detail: JSON.stringify({
            baselineAlignedPercent: 96,
            comparisonAlignedPercent: 81,
            responsibleSources: ["192.0.2.11"],
          }),
        },
      },
      {
        kind: "event",
        event: {
          ...eventBase,
          eventType: "dns-policy-downgrade",
          severity: "critical",
          delivery: "immediate",
          detail: JSON.stringify({
            changes: [
              {
                recordKind: "dmarc",
                policyDowngrade: true,
                before: [{ state: "present", value: "v=DMARC1; p=reject" }],
                after: [{ state: "present", value: "v=DMARC1; p=none" }],
              },
            ],
          }),
        },
      },
      {
        kind: "event",
        event: {
          ...eventBase,
          eventType: "authentication-failure-spike",
          detail: JSON.stringify({
            baselineFailurePercent: 3,
            comparisonFailurePercent: 12,
            multiplier: 4,
            baselineDays: 14,
            responsibleSources: ["192.0.2.12"],
          }),
        },
      },
      {
        kind: "event",
        event: {
          ...eventBase,
          eventType: "tls-certificate-expired",
          severity: "critical",
          delivery: "immediate",
          detail: JSON.stringify({
            resultTypes: ["certificate-expired"],
            mxHosts: ["mx.example.invalid"],
            failedSessions: 12,
            reportingSenders: 2,
          }),
        },
      },
      { kind: "digest", digest },
    ];

    const receipts = await runAlertTemplateTriggerHarness({
      triggers,
      dispatch,
      deliverDigest,
      now: () => new Date("2026-08-20T12:34:56.000Z"),
    });

    expect(receipts.map((receipt) => receipt.template)).toEqual([
      "new-sender",
      "compliance-regression",
      "policy-downgrade",
      "failure-spike",
      "tls-delivery",
      "daily-digest",
    ]);
    expect(receipts.every((receipt) => receipt.at === "2026-08-20T12:34:56.000Z")).toBe(true);
    expect(dispatch).toHaveBeenCalledTimes(5);
    expect(deliverDigest).toHaveBeenCalledTimes(1);
  });

  it("fails before dispatch when an event would use the generic fallback", async () => {
    const dispatch = vi.fn(() => Promise.resolve());
    await expect(
      runAlertTemplateTriggerHarness({
        triggers: [
          ...Array.from({ length: 5 }, () => ({
            kind: "event" as const,
            event: {
              ...eventBase,
              eventType: "unmapped-alert",
            },
          })),
          { kind: "digest", digest },
        ],
        dispatch,
        deliverDigest: () => Promise.resolve(),
        now: () => new Date("2026-08-20T12:34:56.000Z"),
      }),
    ).rejects.toThrow("generic fallback");
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("rejects a plan outside the six-message bound", async () => {
    await expect(
      runAlertTemplateTriggerHarness({
        triggers: [],
        dispatch: () => Promise.resolve(),
        deliverDigest: () => Promise.resolve(),
      }),
    ).rejects.toThrow("exactly six");
  });

  it("preflights duplicate coverage before invoking either delivery seam", async () => {
    const dispatch = vi.fn(() => Promise.resolve());
    const deliverDigest = vi.fn(() => Promise.resolve());
    const triggers: readonly AlertTemplateTrigger[] = [
      { kind: "event", event: eventBase },
      { kind: "event", event: eventBase },
      { kind: "event", event: eventBase },
      { kind: "event", event: eventBase },
      { kind: "event", event: eventBase },
      { kind: "digest", digest },
    ];

    await expect(
      runAlertTemplateTriggerHarness({
        triggers,
        dispatch,
        deliverDigest,
      }),
    ).rejects.toThrow("duplicate designed alert trigger");
    expect(dispatch).not.toHaveBeenCalled();
    expect(deliverDigest).not.toHaveBeenCalled();
  });

  it.each([
    ["new-sender", { kind: "event", event: eventBase }],
    [
      "compliance-regression",
      { kind: "event", event: { ...eventBase, eventType: "aligned-pass-rate-regression" } },
    ],
    [
      "policy-downgrade",
      { kind: "event", event: { ...eventBase, eventType: "dns-policy-downgrade" } },
    ],
    [
      "failure-spike",
      { kind: "event", event: { ...eventBase, eventType: "authentication-failure-spike" } },
    ],
    ["tls-delivery", { kind: "event", event: { ...eventBase, eventType: "tls-delivery-failure" } }],
    ["daily-digest", { kind: "digest", digest }],
  ] as const)(
    "selects the designed %s renderer without a generic fallback",
    async (template, trigger) => {
      const dispatch = vi.fn(() => Promise.resolve());
      const deliverDigest = vi.fn(() => Promise.resolve());

      const receipt = await triggerDesignedAlertTemplate({
        template,
        trigger,
        dispatch,
        deliverDigest,
        now: () => new Date("2026-08-21T12:00:00.000Z"),
      });

      expect(receipt.template).toBe(template);
      expect(dispatch).toHaveBeenCalledTimes(template === "daily-digest" ? 0 : 1);
      expect(deliverDigest).toHaveBeenCalledTimes(template === "daily-digest" ? 1 : 0);
    },
  );
});
