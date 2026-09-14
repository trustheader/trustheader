import { describe, expect, it, vi } from "vitest";

import {
  createScheduledExportDelivery,
  type ScheduledExportAlertChannel,
} from "../../../src/features/exports/delivery";
import type {
  ExportPeriod,
  ExportSchedule,
  ExportSnapshot,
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

    await delivery.deliver(
      "tenant-a",
      schedule(),
      period(),
      [
        artifact({ kind: "technical", filename: "technical.md" }),
        artifact({
          kind: "stakeholder",
          filename: "summary.html",
          artifactId: "summary-1",
        }),
      ],
      snapshot(),
    );

    const detail = deliver.mock.calls[0]?.[1].detail ?? "";
    const structured = JSON.parse(detail);
    expect(structured).toMatchObject({
      schema: "scheduled-export-summary-v1",
      periodStart: period().start,
      periodEnd: period().end,
      summary: {
        posture: "Action needed",
        messageCount: 100,
        alignedPassRate: 90,
        previousMessageCount: 80,
        previousAlignedPassRate: 95,
      },
    });
    expect(structured.summary.attentionItems).toEqual([
      { title: "Review DMARC policy", policyDomain: "example.invalid", detail: "Policy is none." },
    ]);
    expect(structured.downloads[0]).toMatchObject({
      label: "Formatted summary",
      filename: "summary.html",
      href: "https://dashboard.example.invalid/api/v1/scheduled-exports/schedule-1/artifacts/summary-1",
    });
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

function snapshot(): ExportSnapshot {
  return {
    scope: { kind: "all-domains" },
    period: period(),
    generatedAt: "2026-08-02T09:01:00.000Z",
    totals: {
      messageCount: 100,
      alignedMessageCount: 90,
      failedMessageCount: 10,
      reportCount: 4,
      domainsTotal: 1,
      domainsChecked: 1,
    },
    reportInclusion: { defaultIncludedReportCount: 4, operatorIncludedReportCount: 0 },
    complianceTrend: {
      direction: "declined",
      startScore: 90,
      endScore: 80,
      domainsCompared: 1,
    },
    previousPeriod: {
      period: {
        key: "2026-07-31T09:00:00.000Z/2026-08-01T09:00:00.000Z",
        start: "2026-07-31T09:00:00.000Z",
        end: "2026-08-01T09:00:00.000Z",
      },
      messageCount: 80,
      alignedPassRate: 0.95,
      reportCount: 3,
    },
    topSources: [],
    domains: [
      {
        policyDomain: "example.invalid",
        posture: "action-needed",
        messageCount: 100,
        alignedPassRate: 0.9,
        reportCount: 4,
        assessmentScore: 80,
        assessmentGrade: "B",
        criticalFindings: 1,
        warningFindings: 0,
        detail: null,
      },
    ],
    findings: [
      {
        policyDomain: "example.invalid",
        title: "Review DMARC policy",
        status: "fail",
        severity: "critical",
        detail: "Policy is none.",
      },
    ],
    changes: [],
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
