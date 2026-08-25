import { describe, expect, it, vi } from "vitest";

import {
  createScheduledExportDelivery,
  type ScheduledExportAlertChannel,
} from "../../../src/features/exports/delivery";
import type {
  ExportPeriod,
  ExportSchedule,
  StoredExportArtifact,
} from "../../../src/features/exports/types";

describe("scheduled export delivery", () => {
  it("places absolute HTTPS artifact links in the existing alert channel event", async () => {
    const deliver = vi.fn<ScheduledExportAlertChannel["deliver"]>(() =>
      Promise.resolve({
        outcome: "delivered" as const,
        statusCode: null,
        detail: null,
      }),
    );
    const delivery = createScheduledExportDelivery({
      channel: { deliver },
      downloadBasePath: "https://dashboard.example.invalid/api/v1/scheduled-exports",
    });

    await delivery.deliver("tenant-a", schedule(), period(), [
      artifact({ kind: "technical", filename: "technical.md" }),
      artifact({
        kind: "stakeholder",
        filename: "summary.html",
        artifactId: "summary-1",
      }),
    ]);

    const detail = deliver.mock.calls[0]?.[1].detail ?? "";
    expect(detail).toContain("Formatted summary: summary.html");
    expect(detail.indexOf("summary.html")).toBeLessThan(detail.indexOf("technical.md"));
    expect(detail).toContain(
      "https://dashboard.example.invalid/api/v1/scheduled-exports/schedule-1/artifacts/summary-1",
    );
  });
});

function schedule(): ExportSchedule {
  return {
    scheduleId: "schedule-1",
    tenantId: "tenant-a",
    scope: { kind: "all-domains" },
    cadence: { unit: "day", interval: 1, atUtc: "09:00" },
    anchorAt: "2026-08-01T09:00:00Z",
    enabled: true,
    lastCompletedPeriodEnd: null,
    emailChannelId: "email-primary",
  };
}

function period(): ExportPeriod {
  return {
    key: "2026-08-01T09:00:00.000Z/2026-08-02T09:00:00.000Z",
    start: "2026-08-01T09:00:00.000Z",
    end: "2026-08-02T09:00:00.000Z",
  };
}

function artifact(overrides: Partial<StoredExportArtifact> = {}): StoredExportArtifact {
  return {
    artifactId: "artifact-1",
    tenantId: "tenant-a",
    scheduleId: "schedule-1",
    periodKey: period().key,
    kind: "technical",
    filename: "report.md",
    contentType: "text/markdown; charset=utf-8",
    byteLength: 12,
    createdAt: "2026-08-02T09:01:00.000Z",
    ...overrides,
  };
}
