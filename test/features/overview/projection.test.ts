import { describe, expect, it } from "vitest";
import type { OverviewInput } from "../../../src/features/overview/model";
import { projectOverview } from "../../../src/features/overview/projection";

const input: OverviewInput = {
  domains: [
    {
      domain: "healthy.example",
      isActive: true,
      health: {
        status: "verified",
        observedAt: "2026-08-19T12:00:00.000Z",
        isStale: false,
        staleAfterHours: 36,
        actionNeededCount: 0,
        uncheckedCount: 0,
      },
    },
    {
      domain: "unknown.example",
      isActive: true,
      health: {
        status: "unverifiable",
        observedAt: "2026-08-19T11:00:00.000Z",
        isStale: false,
        staleAfterHours: 36,
        actionNeededCount: 0,
        uncheckedCount: 2,
      },
    },
    {
      domain: "stale.example",
      isActive: true,
      health: {
        status: "verified",
        observedAt: "2026-08-16T00:00:00.000Z",
        isStale: true,
        staleAfterHours: 36,
        actionNeededCount: 0,
        uncheckedCount: 0,
      },
    },
    { domain: "unchecked.example", isActive: true, health: null },
  ],
  rollups: [
    {
      _sample_interval: 4,
      messageCount: 10,
      sourceIp: "192.0.2.1",
      dkimEvaluated: "pass",
      spfEvaluated: "fail",
      inclusionOrigin: "authentically-included",
    },
    {
      _sample_interval: 2,
      messageCount: 5,
      sourceIp: "192.0.2.2",
      dkimEvaluated: "fail",
      spfEvaluated: "fail",
      inclusionOrigin: "authentically-included",
    },
    {
      _sample_interval: 3,
      messageCount: 8,
      sourceIp: "192.0.2.2",
      dkimEvaluated: "unknown",
      spfEvaluated: "fail",
      inclusionOrigin: "operator-included",
    },
  ],
  alerts: [
    {
      eventId: 7,
      eventType: "new-sender-detected",
      policyDomain: "unknown.example",
      severity: "info",
      detail: null,
      createdAt: "2026-08-19T10:00:00.000Z",
    },
  ],
  assessments: [
    {
      runId: 9,
      policyDomain: "healthy.example",
      score: null,
      grade: null,
      outcome: "partial",
      finishedAt: "2026-08-19T11:00:00.000Z",
    },
  ],
};

describe("overview projection", () => {
  it("weights rollups and excludes unresolved alignment from the rate", () => {
    const overview = projectOverview(input);

    expect(overview.messageVolume).toBe(74);
    expect(overview.alignedPassRate).toBe(80);
    expect(overview.sendingSources).toBe(2);
    expect(overview.authenticityOrigins).toEqual({
      authenticallyIncluded: {
        messageVolume: 50,
        alignedPassRate: 80,
        sendingSources: 2,
      },
      operatorIncluded: {
        messageVolume: 24,
        alignedPassRate: null,
        sendingSources: 1,
      },
      unassessed: {
        messageVolume: 0,
        alignedPassRate: null,
        sendingSources: 0,
      },
    });
  });

  it("counts pass plus unknown as pass and excludes only indeterminate combinations", () => {
    const overview = projectOverview({
      ...input,
      rollups: [
        {
          _sample_interval: 2,
          messageCount: 10,
          sourceIp: "192.0.2.20",
          dkimEvaluated: "pass",
          spfEvaluated: "unknown",
          inclusionOrigin: "authentically-included",
        },
        {
          _sample_interval: 1,
          messageCount: 10,
          sourceIp: "192.0.2.21",
          dkimEvaluated: "unknown",
          spfEvaluated: "pass",
          inclusionOrigin: "authentically-included",
        },
        {
          _sample_interval: 1,
          messageCount: 10,
          sourceIp: "192.0.2.22",
          dkimEvaluated: "fail",
          spfEvaluated: "fail",
          inclusionOrigin: "authentically-included",
        },
        {
          _sample_interval: 5,
          messageCount: 10,
          sourceIp: "192.0.2.23",
          dkimEvaluated: "fail",
          spfEvaluated: "unknown",
          inclusionOrigin: "authentically-included",
        },
      ],
    });

    expect(overview.messageVolume).toBe(90);
    expect(overview.alignedPassRate).toBe(75);
  });

  it("projects more than 5,000 rollup rows without crashing", () => {
    const row = input.rollups[0];
    if (row === undefined) throw new Error("rollup fixture missing");

    const overview = projectOverview({
      ...input,
      rollups: Array.from({ length: 5_001 }, (_, index) => ({
        ...row,
        sourceIp: `192.0.2.${String(index)}`,
        messageCount: 1,
        _sample_interval: 1,
      })),
    });

    expect(overview.sendingSources).toBe(5_001);
    expect(overview.messageVolume).toBe(5_001);
  });

  it("keeps stale, could-not-check and never-checked distinct from healthy", () => {
    const overview = projectOverview(input);

    expect(overview.attention.map(({ policyDomain, state }) => [policyDomain, state])).toEqual([
      ["unknown.example", "could-not-check"],
      ["stale.example", "stale"],
      ["unchecked.example", "unchecked"],
    ]);
    expect(overview.attention).not.toContainEqual(
      expect.objectContaining({ policyDomain: "healthy.example" }),
    );
  });

  it("projects only persisted activity and gives every item an explaining link", () => {
    const overview = projectOverview(input);

    expect(overview.recentActivity).toHaveLength(2);
    expect(overview.recentActivity[0]).toEqual(
      expect.objectContaining({
        kind: "assessment",
        detail: "healthy.example · Score unavailable",
        href: "/assessments?policyDomain=healthy.example&runId=9",
      }),
    );
    expect(overview.recentActivity.every((item) => item.href.length > 0)).toBe(true);
  });

  it("prioritises report and alert events over one complete daily assessment summary", () => {
    const additionalEvidence = {
      ...input,
      reports: [
        {
          reportId: 17,
          reportType: "dmarc-aggregate",
          policyDomain: "healthy.example",
          receivedAt: "2026-08-18T07:30:00Z",
        },
      ],
      assessmentDays: [
        { day: "2026-08-19", total: 13, partial: 2, failed: 1, unknown: 1 },
        { day: "2026-08-18", total: 2, partial: 0, failed: 0, unknown: 0 },
      ],
    };
    expect(projectOverview(additionalEvidence)).toMatchObject({
      activityFeed: [
        { id: "alert-7", kind: "alert" },
        { id: "report-17", kind: "report", href: "/reports?policyDomain=healthy.example" },
        {
          id: "assessments-2026-08-19",
          kind: "assessment",
          title: "13 assessments finished",
          detail: "9 complete · 2 partial · 1 failed · 1 outcome unknown",
          href: "/assessments",
        },
        { id: "assessments-2026-08-18", kind: "assessment", title: "2 assessments finished" },
      ],
    });
  });

  it("sorts activity by timestamp rather than timestamp string representation", () => {
    const alert = input.alerts[0];
    if (alert === undefined) throw new Error("alert fixture missing");
    const overview = projectOverview({
      ...input,
      alerts: [
        {
          ...alert,
          eventId: 8,
          createdAt: "2026-08-19T12:30:00+01:00",
        },
        {
          ...alert,
          eventId: 9,
          createdAt: "2026-08-19T11:45:00.000Z",
        },
      ],
      assessments: [],
    });

    expect(overview.recentActivity.map((item) => item.id)).toEqual(["alert-9", "alert-8"]);
  });

  it("rejects invalid persisted timestamps instead of presenting stale evidence as current", () => {
    const domain = input.domains[0];
    const alert = input.alerts[0];
    if (domain?.health == null || alert === undefined) {
      throw new Error("timestamp fixture missing");
    }
    const invalidDomain = {
      ...domain,
      health: { ...domain.health, observedAt: "not-a-date" },
    };
    expect(() => projectOverview({ ...input, domains: [invalidDomain] })).toThrow(
      "overview domain health timestamp is invalid",
    );

    expect(() =>
      projectOverview({
        ...input,
        alerts: [{ ...alert, createdAt: "not-a-date" }],
      }),
    ).toThrow("overview activity timestamp is invalid");
  });

  it("projects the current undeliverable count and rejects invalid counts", () => {
    expect(projectOverview({ ...input, undeliverableAlertRules: 2 }).undeliverableAlertRules).toBe(
      2,
    );
    expect(projectOverview({ ...input, undeliverableAlertRules: 0 }).undeliverableAlertRules).toBe(
      0,
    );
    expect(() => projectOverview({ ...input, undeliverableAlertRules: -1 })).toThrow(
      "overview undeliverable alert rule count is invalid",
    );
  });

  it("does not expose any resolver or assessment callback", () => {
    expect(Object.keys(projectOverview(input)).sort()).toEqual([
      "activityFeed",
      "alignedPassRate",
      "alignmentTrend",
      "attention",
      "authenticityOrigins",
      "messageVolume",
      "monitoredDomains",
      "recentActivity",
      "sendingSources",
      "undeliverableAlertRules",
    ]);
  });
});
