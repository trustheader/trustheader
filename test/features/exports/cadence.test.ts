import { describe, expect, it } from "vitest";

import {
  calculateDueExportPeriod,
  previousExportPeriod,
  validateExportCadence,
  validateExportSchedule,
  validateExportScope,
} from "../../../src/features/exports/cadence";
import type { ExportSchedule } from "../../../src/features/exports/types";

const dailySchedule: ExportSchedule = {
  scheduleId: "schedule-1",
  tenantId: "tenant-a",
  scope: { kind: "policy-domain", policyDomain: "Example.Invalid" },
  cadence: { unit: "day", interval: 1, atUtc: "09:00" },
  anchorAt: "2026-08-01T09:00:00Z",
  enabled: true,
  lastCompletedPeriodEnd: null,
  emailChannelId: null,
};

describe("scheduled export cadence", () => {
  it("normalises a domain scope and validates the tenant-bound schedule", () => {
    expect(validateExportScope(dailySchedule.scope)).toEqual({
      kind: "policy-domain",
      policyDomain: "example.invalid",
    });
    expect(validateExportSchedule(dailySchedule)).toMatchObject({
      tenantId: "tenant-a",
      anchorAt: "2026-08-01T09:00:00.000Z",
      lastCompletedPeriodEnd: null,
    });
  });

  it("returns the earliest uncompleted period and never skips missed periods", () => {
    const due = calculateDueExportPeriod(dailySchedule, new Date("2026-08-04T12:00:00Z"));

    expect(due).toEqual({
      nextDueAt: "2026-08-02T09:00:00.000Z",
      period: {
        key: "2026-08-01T09:00:00.000Z/2026-08-02T09:00:00.000Z",
        start: "2026-08-01T09:00:00.000Z",
        end: "2026-08-02T09:00:00.000Z",
      },
    });
  });

  it("is idempotent after a period is durably recorded", () => {
    const completed: ExportSchedule = {
      ...dailySchedule,
      lastCompletedPeriodEnd: "2026-08-02T09:00:00.000Z",
    };
    const first = calculateDueExportPeriod(completed, new Date("2026-08-02T12:00:00Z"));
    const second = calculateDueExportPeriod(completed, new Date("2026-08-02T12:00:00Z"));

    expect(first).toBeNull();
    expect(second).toBeNull();
  });

  it("supports weekly and monthly calendar cadences", () => {
    expect(
      validateExportCadence({
        unit: "week",
        interval: 2,
        weekday: 1,
        atUtc: "09:30",
      }),
    ).toEqual({
      unit: "week",
      interval: 2,
      weekday: 1,
      atUtc: "09:30",
    });
    expect(
      validateExportCadence({
        unit: "month",
        interval: 1,
        dayOfMonth: 15,
        atUtc: "00:00",
      }),
    ).toEqual({
      unit: "month",
      interval: 1,
      dayOfMonth: 15,
      atUtc: "00:00",
    });
  });

  it("derives the contiguous previous calendar period across unequal month lengths", () => {
    const schedule: ExportSchedule = {
      ...dailySchedule,
      cadence: { unit: "month", interval: 1, dayOfMonth: 1, atUtc: "09:00" },
      anchorAt: "2026-01-01T09:00:00.000Z",
    };
    expect(
      previousExportPeriod(schedule, {
        key: "2026-03-01T09:00:00.000Z/2026-04-01T09:00:00.000Z",
        start: "2026-03-01T09:00:00.000Z",
        end: "2026-04-01T09:00:00.000Z",
      }),
    ).toEqual({
      key: "2026-02-01T09:00:00.000Z/2026-03-01T09:00:00.000Z",
      start: "2026-02-01T09:00:00.000Z",
      end: "2026-03-01T09:00:00.000Z",
    });
  });

  it("rejects an unaligned anchor, malformed scope, and impossible cadence", () => {
    expect(() =>
      validateExportSchedule({
        ...dailySchedule,
        cadence: { unit: "week", interval: 1, weekday: 1, atUtc: "09:00" },
      }),
    ).toThrow("anchorAt weekday");
    expect(() =>
      validateExportScope({
        kind: "policy-domain",
        policyDomain: "not a domain",
      }),
    ).toThrow("policy domain");
    expect(() =>
      validateExportCadence({
        unit: "month",
        interval: 1,
        dayOfMonth: 31,
        atUtc: "09:00",
      }),
    ).toThrow("dayOfMonth");
  });

  it("rejects anchors that are not aligned to a whole minute", () => {
    expect(() =>
      validateExportSchedule({
        ...dailySchedule,
        anchorAt: "2026-08-01T09:00:01Z",
      }),
    ).toThrow("whole minute");
    expect(() =>
      validateExportSchedule({
        ...dailySchedule,
        anchorAt: "2026-08-01T09:00:00.001Z",
      }),
    ).toThrow("whole minute");
  });
});
