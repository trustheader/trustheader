import { describe, expect, it } from "vitest";

import { runDueExportSchedules } from "../../../src/features/exports/runner";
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
  complianceTrend: {
    direction: "unavailable",
    startScore: null,
    endScore: null,
    domainsCompared: 0,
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
      return Promise.resolve({ state: "claimed" as const });
    },
    completePeriod(_tenantId, _scheduleId, periodKey, artifacts) {
      calls.push(`complete:${periodKey}:${String(artifacts.length)}`);
      return Promise.resolve();
    },
    failPeriod(_tenantId, _scheduleId, periodKey, detail) {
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

    const result = await runDueExportSchedules({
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

  it("does not invoke the source when the cadence is not due", async () => {
    const calls: string[] = [];
    const { schedules, artifacts } = stores(calls);
    const notDue = {
      ...schedule,
      lastCompletedPeriodEnd: "2026-08-02T09:00:00.000Z",
    };
    schedules.listSchedules = (tenantId) => {
      calls.push(`list:${tenantId}`);
      return Promise.resolve([notDue]);
    };

    const result = await runDueExportSchedules({
      tenantId: "tenant-a",
      now: new Date("2026-08-02T12:00:00Z"),
      schedules,
      artifacts,
      source: source(calls),
    });

    expect(result).toMatchObject({ inspected: 1, claimed: 0, generated: 0 });
    expect(calls.filter((call) => call.startsWith("rows:"))).toEqual([]);
  });

  it("keeps a completed run completed when delivery bookkeeping fails", async () => {
    const calls: string[] = [];
    const { schedules, artifacts } = stores(calls);
    schedules.listSchedules = () =>
      Promise.resolve([{ ...schedule, emailChannelId: "email-primary" }]);
    schedules.recordDeliveryFailure = () =>
      Promise.reject(new Error("delivery bookkeeping unavailable"));

    const result = await runDueExportSchedules({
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
    });

    expect(result.generated).toBe(1);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]?.detail).toContain("Recipient is not permitted.");
    expect(result.failures[0]?.detail).toContain("delivery bookkeeping unavailable");
    expect(calls.some((call) => call.startsWith("complete:"))).toBe(true);
    expect(calls.some((call) => call.startsWith("fail:"))).toBe(false);
  });
});
