import { describe, expect, it, vi } from "vitest";

import { runScheduledExports } from "../../../src/features/exports/processor";
import { runDueExportOccurrence } from "../../../src/features/exports/runner";
import type {
  ExportArtifactStore,
  ExportRow,
  ExportSchedule,
  ExportScheduleStore,
  ExportSnapshot,
  ScheduledExportDataSource,
  StoredExportArtifact,
} from "../../../src/features/exports/types";

const schedule: ExportSchedule = {
  scheduleId: "schedule-1",
  tenantId: "tenant-a",
  scope: { kind: "all-domains" },
  cadence: { unit: "day", interval: 1, atUtc: "09:00" },
  anchorAt: "2026-08-01T09:00:00Z",
  enabled: true,
  lastCompletedPeriodEnd: null,
  emailChannelId: null,
};

const snapshot: ExportSnapshot = {
  scope: schedule.scope,
  period: {
    key: "2026-08-01T09:00:00.000Z/2026-08-02T09:00:00.000Z",
    start: "2026-08-01T09:00:00.000Z",
    end: "2026-08-02T09:00:00.000Z",
  },
  generatedAt: "2026-08-02T09:01:00.000Z",
  totals: {
    messageCount: 0,
    alignedMessageCount: 0,
    failedMessageCount: 0,
    reportCount: 0,
    domainsTotal: 0,
    domainsChecked: 0,
  },
  reportInclusion: {
    defaultIncludedReportCount: 0,
    operatorIncludedReportCount: 0,
  },
  complianceTrend: {
    direction: "unavailable",
    startScore: null,
    endScore: null,
    domainsCompared: 0,
  },
  previousPeriod: {
    period: {
      key: "2026-07-31T09:00:00.000Z/2026-08-01T09:00:00.000Z",
      start: "2026-07-31T09:00:00.000Z",
      end: "2026-08-01T09:00:00.000Z",
    },
    messageCount: null,
    alignedPassRate: null,
    reportCount: null,
  },
  topSources: [],
  domains: [],
  findings: [],
  changes: [],
};

function source(calls: string[]): ScheduledExportDataSource {
  return {
    loadSnapshot(_tenantId, _scope, period) {
      calls.push(`snapshot:${period.key}`);
      return Promise.resolve({ ...snapshot, period });
    },
    streamExportRows(_tenantId, query) {
      calls.push(
        `rows:${query.resource}:${query.policyDomain ?? "all"}:${query.from ?? "none"}:${query.to ?? "none"}`,
      );
      return Promise.resolve(emptyAsyncIterable<ExportRow>());
    },
  };
}

function emptyAsyncIterable<T>(): AsyncIterable<T> {
  return {
    [Symbol.asyncIterator]() {
      return (async function* () {
        await Promise.resolve();
        yield* [] as T[];
      })();
    },
  };
}

function stores(calls: string[]): {
  schedules: ExportScheduleStore;
  artifacts: ExportArtifactStore;
  stored: StoredExportArtifact[];
} {
  const stored: StoredExportArtifact[] = [];
  const schedules: ExportScheduleStore = {
    listSchedules(tenantId) {
      calls.push(`list:${tenantId}`);
      return Promise.resolve([schedule]);
    },
    claimPeriod(tenantId, scheduleId, periodKey) {
      calls.push(`claim:${tenantId}:${scheduleId}:${periodKey}`);
      return Promise.resolve({ state: "claimed" as const, claimToken: "claim-token" });
    },
    completePeriod(_tenantId, _scheduleId, periodKey, _claimToken, artifacts) {
      calls.push(`complete:${periodKey}:${String(artifacts.length)}`);
      return Promise.resolve();
    },
    failPeriod(_tenantId, _scheduleId, periodKey, _claimToken, _failedAt, detail) {
      calls.push(`fail:${periodKey}:${detail}`);
      return Promise.resolve();
    },
  };
  const artifacts: ExportArtifactStore = {
    async put(tenantId, descriptor, body) {
      const bytes = await new Response(body).arrayBuffer();
      const artifact = {
        ...descriptor,
        artifactId: `${tenantId}-${descriptor.kind}`,
        byteLength: bytes.byteLength,
      } satisfies StoredExportArtifact;
      stored.push(artifact);
      return artifact;
    },
    get() {
      return Promise.resolve(null);
    },
  };
  return { schedules, artifacts, stored };
}

describe("scheduled export runner", () => {
  it("claims one due period, stores four artifacts, and completes it", async () => {
    const calls: string[] = [];
    const { schedules, artifacts, stored } = stores(calls);

    const result = await runDueExportOccurrence(schedule, {
      tenantId: "tenant-a",
      now: new Date("2026-08-02T12:00:00Z"),
      schedules,
      artifacts,
      source: source(calls),
    });

    expect(result).toMatchObject({ inspected: 1, claimed: 1, generated: 1 });
    expect(result.failures).toEqual([]);
    expect(stored.map(({ kind }) => kind)).toEqual(["technical", "stakeholder", "csv", "json"]);
    expect(stored.find(({ kind }) => kind === "stakeholder")).toMatchObject({
      filename: "scheduled-summary-2026-08-02.html",
      contentType: "text/html; charset=utf-8",
    });
    expect(calls).toContain("rows:reports:all:2026-08-01T09:00:00.000Z:2026-08-02T08:59:59.999Z");
    expect(calls).toContain("rows:sources:all:2026-08-01T09:00:00.000Z:2026-08-02T08:59:59.999Z");
    expect(calls).toContain("rows:findings:all:2026-08-01T09:00:00.000Z:2026-08-02T08:59:59.999Z");
    expect(calls.some((call) => call.startsWith("complete:"))).toBe(true);
  });

  it("races two invocations over one occurrence and generates one artifact set", async () => {
    const calls: string[] = [];
    const { schedules, artifacts, stored } = stores(calls);
    let claimed = false;
    schedules.claimPeriod = () => {
      if (claimed) return Promise.resolve({ state: "already-running" as const });
      claimed = true;
      return Promise.resolve({ state: "claimed" as const, claimToken: "claim-token" });
    };

    const results = await Promise.all([
      runDueExportOccurrence(schedule, {
        tenantId: "tenant-a",
        now: new Date("2026-08-02T12:00:00Z"),
        schedules,
        artifacts,
        source: source(calls),
      }),
      runDueExportOccurrence(schedule, {
        tenantId: "tenant-a",
        now: new Date("2026-08-02T12:00:00Z"),
        schedules,
        artifacts,
        source: source(calls),
      }),
    ]);

    expect(results.reduce((total, result) => total + result.claimed, 0)).toBe(1);
    expect(results.reduce((total, result) => total + result.generated, 0)).toBe(1);
    expect(stored).toHaveLength(4);
    expect(calls.filter((call) => call.startsWith("complete:"))).toHaveLength(1);
  });

  it("stops after the processor's single claim even with several due occurrences", async () => {
    const calls: string[] = [];
    const { schedules, artifacts, stored } = stores(calls);
    const result = await runScheduledExports({
      now: new Date("2026-08-02T12:00:00Z"),
      schedules: {
        ...schedules,
        listDueSchedules: async () => ({
          skippedInvalid: 0,
          schedules: Array.from({ length: 5 }, (_, index) => ({
            ...schedule,
            scheduleId: `schedule-${String(index + 1)}`,
            dueAt: "2026-08-02T09:00:00.000Z",
          })),
        }),
      },
      artifacts,
      source: source(calls),
    });
    expect(result.results["tenant-a"]).toMatchObject({ inspected: 1, claimed: 1, generated: 1 });
    expect(stored).toHaveLength(4);
  });

  it("does not invoke the source when the cadence is not due", async () => {
    const calls: string[] = [];
    const { schedules, artifacts } = stores(calls);
    const notDue = {
      ...schedule,
      lastCompletedPeriodEnd: "2026-08-02T09:00:00.000Z",
    };
    const result = await runDueExportOccurrence(notDue, {
      tenantId: "tenant-a",
      now: new Date("2026-08-02T12:00:00Z"),
      schedules,
      artifacts,
      source: source(calls),
    });

    expect(result).toMatchObject({ inspected: 1, claimed: 0, generated: 0 });
    expect(calls.filter((call) => call.startsWith("rows:"))).toEqual([]);
  });

  it("does not expose a provider failure when the durable run outcome cannot be recorded", async () => {
    const calls: string[] = [];
    const { schedules, artifacts } = stores(calls);
    schedules.recordDeliveryFailure = () =>
      Promise.reject(new Error("delivery bookkeeping unavailable"));
    Object.assign(schedules, { recordDeliveryAttempt: () => Promise.resolve() });

    const result = await runDueExportOccurrence(
      { ...schedule, emailChannelId: "email-primary" },
      {
        tenantId: "tenant-a",
        now: new Date("2026-08-02T12:00:00Z"),
        schedules,
        artifacts,
        source: source(calls),
        delivery: {
          deliver: () =>
            Promise.resolve({
              outcome: "permanent-failure",
              statusCode: null,
              detail: "Recipient is not permitted.",
            }),
        },
      },
    );

    expect(result.generated).toBe(1);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]?.detail).toContain("run outcome could not be recorded");
    expect(result.failures[0]?.detail).not.toContain("Recipient is not permitted.");
    expect(result.failures[0]?.detail).not.toContain("delivery bookkeeping unavailable");
    expect(calls.some((call) => call.startsWith("complete:"))).toBe(true);
    expect(calls.some((call) => call.startsWith("fail:"))).toBe(false);
  });

  it.each([
    ["retryable-failure", null, "Scheduled export delivery failed and may be retried."],
    ["permanent-failure", null, "Scheduled export delivery failed permanently."],
  ] as const)(
    "records a %s outcome and marks the run delivery-failed",
    async (outcome, statusCode, detail) => {
      const calls: string[] = [];
      const { schedules, artifacts } = stores(calls);
      const recordDeliveryAttempt = vi.fn(() => Promise.resolve());
      const recordDeliveryFailure = vi.fn(() => Promise.resolve());
      Object.assign(schedules, { recordDeliveryAttempt, recordDeliveryFailure });

      const result = await runDueExportOccurrence(
        { ...schedule, emailChannelId: "email-primary" },
        {
          tenantId: "tenant-a",
          now: new Date("2026-08-02T12:00:00Z"),
          schedules,
          artifacts,
          source: source(calls),
          delivery: {
            deliver: () => Promise.resolve({ outcome, statusCode, detail: "raw provider target" }),
          },
        },
      );

      expect(result).toMatchObject({ generated: 1 });
      expect(recordDeliveryAttempt).toHaveBeenCalledWith(
        "tenant-a",
        "schedule-1",
        snapshot.period.key,
        "2026-08-02T12:00:00.000Z",
        expect.objectContaining({ outcome, detail: "raw provider target" }),
      );
      expect(recordDeliveryFailure).toHaveBeenCalledWith(
        "tenant-a",
        "schedule-1",
        snapshot.period.key,
        "2026-08-02T12:00:00.000Z",
        detail,
      );
      expect(result.failures[0]?.detail).toBe(`email: ${detail}`);
    },
  );

  it("records a notification-only delivery attempt against the scheduled run period", async () => {
    const calls: string[] = [];
    const { schedules, artifacts } = stores(calls);
    const recordDeliveryAttempt = vi.fn(() => Promise.resolve());
    Object.assign(schedules, { recordDeliveryAttempt });

    await expect(
      runDueExportOccurrence(
        { ...schedule, emailChannelId: "email-primary" },
        {
          tenantId: "tenant-a",
          now: new Date("2026-08-02T12:00:00Z"),
          schedules,
          artifacts,
          source: source(calls),
          delivery: {
            deliver: () =>
              Promise.resolve({
                outcome: "delivered",
                statusCode: null,
                detail: null,
              }),
          },
        },
      ),
    ).resolves.toMatchObject({ generated: 1, failures: [] });

    expect(recordDeliveryAttempt).toHaveBeenCalledWith(
      "tenant-a",
      "schedule-1",
      snapshot.period.key,
      "2026-08-02T12:00:00.000Z",
      expect.objectContaining({
        eventId: null,
        digestId: null,
        channelId: "email-primary",
        notificationId: `scheduled-export:schedule-1:${snapshot.period.key}`,
        outcome: "delivered",
      }),
    );
  });
});
