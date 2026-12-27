import { describe, expect, it } from "vitest";

import type { ApiAssessmentRun } from "../../../src/api/repository";
import type { CheckCatalogueEntry } from "../../../src/assessment/catalogue";
import type { DkimSelectorSweepHit } from "../../../src/assessment/checks/dkim/selector-sweep";
import {
  projectAssessmentDetail,
  projectAssessmentHistory,
  projectComplianceTrend,
  projectSelectorHealth,
} from "../../../src/features/assessments/projection";
import type { SelectorPassRateBucketRow } from "../../../src/features/assessments/repository";
import type { SelectorAssessmentInput } from "../../../src/features/assessments/types";

describe("assessment view projections", () => {
  it("groups by category, orders by severity, and excludes skipped checks from score", () => {
    const detail = projectAssessmentDetail(assessmentRun(), catalogue());

    expect(detail.groups.map(({ category }) => category)).toEqual(["dkim", "spf", "dmarc"]);
    expect(detail.groups[0]?.findings.map(({ checkId }) => checkId)).toEqual([
      "dkim-history",
      "dkim-record",
    ]);
    expect(detail.groups[0]?.findings[0]).toMatchObject({
      status: "skipped",
      skipReason: "No report history was available.",
      remediation: "Keep a valid DKIM record published.",
      catalogueAnchor: "check-catalogue-dkim-history",
    });
    expect(detail.score).toMatchObject({
      derivedScore: 80,
      earnedWeight: 20,
      availableWeight: 25,
      skippedCount: 1,
    });
  });

  it("shows score change against the previous run", () => {
    const history = projectAssessmentHistory([summary(2, 90), summary(1, 75)]);

    expect(history.map(({ runId, scoreChange }) => ({ runId, scoreChange }))).toEqual([
      { runId: 2, scoreChange: 15 },
      { runId: 1, scoreChange: null },
    ]);
  });

  it("collapses consecutive equivalent runs and compares against the next distinct posture", () => {
    const history = projectAssessmentHistory([
      summary(4, 90),
      summary(3, 90),
      summary(2, 90),
      summary(1, 75),
    ]);

    expect(
      history.map(({ runId, repeatCount, scoreChange }) => ({ runId, repeatCount, scoreChange })),
    ).toEqual([
      { runId: 4, repeatCount: 3, scoreChange: 15 },
      { runId: 1, repeatCount: 1, scoreChange: null },
    ]);
  });

  it("compares against the last scored run when a failed run sits between them", () => {
    const failed = {
      ...summary(2, 0),
      score: null,
      grade: null,
      outcome: "failed" as const,
      errorCode: "handler-threw",
    };
    const history = projectAssessmentHistory([summary(3, 90), failed, summary(1, 75)]);

    expect(history.map(({ runId, scoreChange }) => ({ runId, scoreChange }))).toEqual([
      { runId: 3, scoreChange: 15 },
      { runId: 2, scoreChange: null },
      { runId: 1, scoreChange: null },
    ]);
  });
});

describe("selector health projection", () => {
  it("count-weights pass-rate history and exposes incomplete catalogue metadata", () => {
    const response = projectSelectorHealth(
      "example.invalid",
      selectorRows(),
      [missingSelectorAssessment()],
      [catalogueHit()],
    );

    expect(response.catalogueCoverage).toMatchObject({
      method: "selector-catalogue",
      bestEffort: true,
      complete: false,
    });
    expect(response.catalogueCoverage.limitation).not.toHaveLength(0);
    expect(response.selectors).toHaveLength(2);
    expect(response.selectors[0]).toMatchObject({
      selector: "active",
      discoverySources: ["report-observed"],
      sourceIps: ["192.0.2.1", "192.0.2.2"],
      firstSeen: 1_786_579_200,
      lastSeen: 1_787_184_000,
      passMessages: 9,
      totalMessages: 20,
      passRate: 45,
      dnsState: "missing",
      dnsRecordMissing: true,
      rotationStale: true,
    });
    expect(response.selectors[0]?.passRateHistory).toEqual([
      {
        date: "2026-08-12",
        passMessages: 1,
        totalMessages: 10,
        passRate: 10,
      },
      {
        date: "2026-08-18",
        passMessages: 8,
        totalMessages: 10,
        passRate: 80,
      },
    ]);
    expect(response.selectors[1]).toMatchObject({
      selector: "catalogue-only",
      discoverySources: ["catalogue-probe"],
      catalogueOperator: "Example mail operator",
      firstSeen: null,
      lastSeen: null,
      passRate: null,
      dnsState: "present",
      keyStrength: { label: "Not available" },
    });
  });

  it("keeps zero-volume selectors unknown and names future key types honestly", () => {
    const response = projectSelectorHealth(
      "example.invalid",
      [
        {
          tenantId: "tenant-a",
          selector: "future-key",
          sourceIp: "192.0.2.5",
          bucketDate: "2026-08-18",
          firstSeen: 1_787_097_600,
          lastSeen: 1_787_097_600,
          passMessages: 0,
          totalMessages: 0,
        },
      ],
      [
        {
          domain: "example.invalid",
          selector: "future-key",
          sourceIps: ["192.0.2.5"],
          firstSeen: 1_787_097_600,
          lastSeen: 1_787_097_600,
          posture: "pass",
          key: { status: "valid", keyType: "future", bits: 256 },
          stale: false,
          detail: "A future key type was observed.",
          remediation: null,
        },
      ],
    );

    expect(response.selectors[0]).toMatchObject({
      passRate: null,
      keyStrength: { keyType: "future", bits: 256, label: "FUTURE 256-bit" },
    });
  });

  it("keeps an assessment posture over a present snapshot and falls back to its complete key data", () => {
    const response = projectSelectorHealth(
      "example.invalid",
      [],
      [
        {
          ...missingSelectorAssessment(),
          key: { status: "valid", keyType: "rsa", bits: 2048 },
        },
      ],
      [],
      [
        {
          selector: "active",
          state: "present",
          answerCount: 1,
          observedAt: "2026-08-18T00:00:00.000Z",
          keyType: null,
          keyBits: null,
          isRevoked: false,
          isTestMode: false,
          flags: [],
          firstObservedAt: "2026-08-18T00:00:00.000Z",
          lastChangedAt: null,
          discoveredBy: "observed-in-report",
        },
      ],
    );

    expect(response.selectors[0]).toMatchObject({
      dnsState: "missing",
      keyStrength: { keyType: "rsa", bits: 2048, label: "RSA 2048-bit" },
    });
  });

  it("does not invent a catalogue probe for snapshot evidence with no provenance", () => {
    const response = projectSelectorHealth(
      "example.invalid",
      [],
      [],
      [],
      [
        {
          selector: "unattributed",
          state: "absent",
          answerCount: 0,
          observedAt: "2026-08-18T00:00:00.000Z",
          keyType: null,
          keyBits: null,
          isRevoked: false,
          isTestMode: false,
          flags: [],
          firstObservedAt: null,
          lastChangedAt: null,
          discoveredBy: undefined as never,
        },
      ],
    );

    expect(response.selectors[0]?.discoverySources).toEqual([]);
  });

  it("preserves pass-rate proportions across buckets whose combined total exceeds MAX_SAFE_INTEGER", () => {
    const response = projectSelectorHealth("example.invalid", [
      {
        tenantId: "tenant-a",
        selector: "split-large",
        sourceIp: "192.0.2.10",
        bucketDate: "2026-08-18",
        firstSeen: 1_787_011_200,
        lastSeen: 1_787_097_600,
        passMessages: Number.MAX_SAFE_INTEGER,
        totalMessages: Number.MAX_SAFE_INTEGER,
      },
      {
        tenantId: "tenant-a",
        selector: "split-large",
        sourceIp: "192.0.2.11",
        bucketDate: "2026-08-18",
        firstSeen: 1_787_011_200,
        lastSeen: 1_787_097_600,
        passMessages: 0,
        totalMessages: Number.MAX_SAFE_INTEGER,
      },
    ]);

    expect(response.selectors[0]).toMatchObject({
      selector: "split-large",
      passMessages: Math.round(Number.MAX_SAFE_INTEGER / 2),
      totalMessages: Number.MAX_SAFE_INTEGER,
      passRate: 50,
      reportInclusionMessageCounts: {
        authenticallyIncluded: 0,
        operatorIncluded: 0,
        unassessed: Number.MAX_SAFE_INTEGER,
      },
    });
  });
});

describe("compliance trend projection", () => {
  it("honours the selected range and weights messages and sample intervals", () => {
    const trend = projectComplianceTrend(
      "example.invalid",
      [
        trendRow("pass", "fail", 1, 1),
        trendRow("fail", "fail", 9, 1),
        trendRow("fail", "pass", 2, 4),
      ],
      { rangeDays: 7, endDate: "2026-08-18" },
    );

    expect(trend.points).toHaveLength(7);
    expect(trend.points.at(-1)).toEqual({
      date: "2026-08-18",
      gap: false,
      alignedPassMessages: 9,
      totalMessages: 18,
      alignedPassRate: 50,
    });
    expect(trend.coverage).toMatchObject({ bestEffort: true });
  });
});

function assessmentRun(): ApiAssessmentRun {
  return {
    ...summary(2, 66.67),
    findings: [
      finding("spf-record", "pass", "critical", "v=spf1 -all"),
      finding("dkim-history", "skipped", "critical", null, "No report history was available."),
      finding("dmarc-policy", "fail", "warn", "p=none"),
      finding("dkim-record", "pass", "critical", "v=DKIM1; p=..."),
    ],
  };
}

function summary(id: number, score: number) {
  return {
    id,
    policyDomain: "example.invalid",
    startedAt: `2026-08-${String(16 + id).padStart(2, "0")}T00:00:00Z`,
    finishedAt: `2026-08-${String(16 + id).padStart(2, "0")}T00:00:01Z`,
    score,
    grade: score >= 90 ? "A" : "D",
    outcome: "complete" as const,
    errorCode: null,
  };
}

function finding(
  checkId: string,
  status: "pass" | "fail" | "skipped",
  severity: "critical" | "warn",
  expected: string | null,
  detail: string | null = null,
) {
  return {
    checkId,
    status,
    severity,
    observed: null,
    expected,
    detail,
  };
}

function catalogue(): readonly CheckCatalogueEntry[] {
  return [
    entry("spf-record", "spf", "critical", "Publish a strict SPF record."),
    entry("dkim-history", "dkim", "critical", "Keep a valid DKIM record published."),
    entry("dmarc-policy", "dmarc", "warn", "Move to an enforcing DMARC policy."),
    entry("dkim-record", "dkim", "critical", "Publish the expected DKIM record."),
  ];
}

function entry(
  id: string,
  category: CheckCatalogueEntry["category"],
  severity: CheckCatalogueEntry["severity"],
  remediation: string,
): CheckCatalogueEntry {
  return {
    id,
    category,
    title: id,
    severity,
    whatItInspects: id,
    rationale: `${id} matters.`,
    severityJustification: `${id} matters.`,
    remediation,
    prerequisites: [],
  };
}

function selectorRows(): readonly SelectorPassRateBucketRow[] {
  return [
    {
      tenantId: "tenant-a",
      selector: "active",
      sourceIp: "192.0.2.1",
      bucketDate: "2026-08-12",
      firstSeen: 1_786_579_200,
      lastSeen: 1_786_665_600,
      passMessages: 1,
      totalMessages: 10,
    },
    {
      tenantId: "tenant-a",
      selector: "active",
      sourceIp: "192.0.2.2",
      bucketDate: "2026-08-18",
      firstSeen: 1_787_097_600,
      lastSeen: 1_787_184_000,
      passMessages: 8,
      totalMessages: 10,
    },
  ];
}

function missingSelectorAssessment(): SelectorAssessmentInput {
  return {
    domain: "example.invalid",
    selector: "active",
    sourceIps: ["192.0.2.1", "192.0.2.2"],
    firstSeen: 1_786_579_200,
    lastSeen: 1_787_184_000,
    posture: "missing",
    key: null,
    stale: true,
    detail: "No DNS record is published.",
    remediation: "Publish a replacement selector before signing with it.",
  };
}

function catalogueHit(): DkimSelectorSweepHit {
  return {
    selector: "catalogue-only",
    operator: "Example mail operator",
    sourceUrl: "docs/data-sources/dkim-selectors.md",
    origin: "curated",
    dnsName: "catalogue-only._domainkey.example.invalid",
    dkimRecordCount: 1,
  };
}

function trendRow(
  policyEvaluatedDkim: "pass" | "fail",
  policyEvaluatedSpf: "pass" | "fail",
  messageCount: number,
  sampleInterval: number,
) {
  return {
    bucketDate: "2026-08-18",
    policyEvaluatedDkim,
    policyEvaluatedSpf,
    messageCount,
    sampleInterval,
  };
}
