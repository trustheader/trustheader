import { describe, expect, it, vi } from "vitest";
import type { FrozenAlertDigest } from "../../src/alerting/maintenance";
import type { AlertHistoryEntry } from "../../src/alerting/repository";
import { createPersistedTemplateTriggerResolver } from "../../src/alerting/template-trigger-live";

function event(eventType: string): AlertHistoryEntry {
  return {
    eventId: 41,
    ruleId: 7,
    ruleType: "persisted-rule",
    eventKey: "persisted-key",
    policyDomain: "example.invalid",
    eventType,
    severity: "warn",
    detail: null,
    createdAt: "2026-08-21T12:00:00.000Z",
    deliveryState: "delivered",
    attempts: [],
  };
}

const digest: FrozenAlertDigest = {
  digestId: "persisted-digest",
  channelId: "verified-email",
  periodStart: "2026-08-20T00:00:00.000Z",
  periodEnd: "2026-08-21T00:00:00.000Z",
  attemptNumber: 1,
  lastAttemptAt: null,
  lastOutcome: null,
  members: [],
};

function resolver(history: readonly AlertHistoryEntry[] = []) {
  const findLatestEventForTypes = vi.fn((_tenantId: string, eventTypes: readonly string[]) =>
    Promise.resolve(history.find((entry) => eventTypes.includes(entry.eventType)) ?? null),
  );
  const listPendingDigests = vi.fn(() =>
    Promise.resolve([
      {
        digestId: digest.digestId,
        channelId: digest.channelId,
        periodStart: digest.periodStart,
        periodEnd: digest.periodEnd,
        attemptNumber: digest.attemptNumber,
        lastAttemptAt: digest.lastAttemptAt,
        lastOutcome: digest.lastOutcome,
      },
    ]),
  );
  const loadDigest = vi.fn(() => Promise.resolve(digest));
  return {
    resolve: createPersistedTemplateTriggerResolver({
      tenantId: "tenant-a",
      alerts: { findLatestEventForTypes },
      digests: { listPendingDigests, loadDigest },
    }),
    findLatestEventForTypes,
    listPendingDigests,
    loadDigest,
  };
}

describe("persisted notification template trigger data", () => {
  it.each([
    ["new-sender", "new-sender"],
    ["compliance-regression", "aligned-pass-rate-regression"],
    ["policy-downgrade", "dns-policy-downgrade"],
    ["failure-spike", "authentication-failure-spike"],
    ["tls-delivery", "tls-certificate-expired"],
  ] as const)("resolves %s from a persisted %s event", async (template, eventType) => {
    const state = resolver([event(eventType)]);

    await expect(state.resolve(template)).resolves.toEqual({
      kind: "event",
      event: {
        tenantId: "tenant-a",
        ruleId: 7,
        ruleType: "persisted-rule",
        eventKey: "persisted-key",
        policyDomain: "example.invalid",
        eventType,
        severity: "warn",
        detail: null,
        delivery: "immediate",
        channelIds: [],
        dedupeWindowSeconds: 0,
      },
    });
    expect(state.findLatestEventForTypes).toHaveBeenCalledWith(
      "tenant-a",
      template === "tls-delivery"
        ? ["tls-delivery-failure", "tls-certificate-expired"]
        : [eventType],
    );
    expect(state.listPendingDigests).not.toHaveBeenCalled();
  });

  it("resolves the daily digest from persisted frozen membership", async () => {
    const state = resolver();

    await expect(state.resolve("daily-digest")).resolves.toEqual({ kind: "digest", digest });
    expect(state.listPendingDigests).toHaveBeenCalledWith("tenant-a");
    expect(state.loadDigest).toHaveBeenCalledWith("tenant-a", "persisted-digest");
    expect(state.findLatestEventForTypes).not.toHaveBeenCalled();
  });

  it("returns unavailable rather than inventing alert data", async () => {
    const state = resolver();
    state.listPendingDigests.mockResolvedValueOnce([]);

    await expect(state.resolve("new-sender")).resolves.toBeNull();
    await expect(state.resolve("daily-digest")).resolves.toBeNull();
  });
});
