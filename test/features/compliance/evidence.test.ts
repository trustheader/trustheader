import { describe, expect, it } from "vitest";

import {
  buildComplianceEvidencePack,
  type ComplianceEvidenceSnapshot,
} from "../../../src/features/compliance/evidence";

const chosenAt = new Date("2026-08-24T19:30:00.000Z");

const snapshot: ComplianceEvidenceSnapshot = {
  domains: [
    {
      policyDomain: "example.invalid",
      assessment: {
        runId: 41,
        startedAt: "2026-08-24T18:00:00.000Z",
        finishedAt: "2026-08-24T18:01:00.000Z",
        score: 72,
        grade: "C",
        outcome: "complete",
        findings: [
          finding("spf-record", "pass"),
          finding("dkim-observed-selector-records", "skipped"),
          finding("dmarc-policy", "pass"),
          finding("hygiene-bulk-sender", "skipped"),
        ],
      },
    },
  ],
};

describe("compliance evidence pack", () => {
  it("labels each mapping as a mandate or supporting evidence without claiming applicability", () => {
    const pack = buildComplianceEvidencePack(snapshot, chosenAt);

    expect(pack.schemaVersion).toBe("compliance-evidence.v1");
    expect(pack.chosenAt).toBe(chosenAt.toISOString());
    expect(pack.mappings.length).toBeGreaterThanOrEqual(6);
    expect(
      pack.mappings.every((mapping) => ["mandated", "supported"].includes(mapping.basis)),
    ).toBe(true);

    expect(pack.mappings.find((mapping) => mapping.id === "pci-dss-5.4.1")).toMatchObject({
      framework: "PCI DSS v4.0.1",
      requirement: "5.4.1",
      basis: "supported",
    });
    expect(pack.mappings.find((mapping) => mapping.id === "google-bulk-sender-auth")).toMatchObject(
      {
        framework: "Google email sender guidelines",
        basis: "mandated",
        applicability: "not-assessable",
      },
    );
    expect(pack.mappings.find((mapping) => mapping.id === "yahoo-bulk-sender-auth")).toMatchObject({
      framework: "Yahoo Sender Requirements & Recommendations",
      basis: "mandated",
      applicability: "not-assessable",
    });
    expect(
      pack.mappings.find((mapping) => mapping.id === "microsoft-bulk-sender-auth"),
    ).toMatchObject({
      framework: "Outlook high-volume sender requirements",
      basis: "mandated",
      applicability: "not-assessable",
    });
  });

  it("keeps skipped evidence skipped in every mapping and summary", () => {
    const pack = buildComplianceEvidencePack(snapshot, chosenAt);
    const google = pack.mappings.find((mapping) => mapping.id === "google-bulk-sender-auth");

    expect(google?.domains).toEqual([
      expect.objectContaining({
        policyDomain: "example.invalid",
        evidenceStatus: "skipped",
        findings: expect.arrayContaining([
          expect.objectContaining({
            checkId: "dkim-observed-selector-records",
            status: "skipped",
          }),
          expect.objectContaining({
            checkId: "hygiene-bulk-sender",
            status: "skipped",
          }),
        ]),
      }),
    ]);
    expect(pack.summary.mappingsWithSkippedEvidence).toBeGreaterThan(0);
    expect(pack.summary.mappingsWithPassingEvidence).toBe(0);
  });

  it("is byte-for-byte reproducible for the same snapshot and chosen point", () => {
    const first = buildComplianceEvidencePack(snapshot, chosenAt);
    const second = buildComplianceEvidencePack(snapshot, new Date(chosenAt));

    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(first.generatedAt).toBe(first.chosenAt);
    expect(first.sources.every((source) => source.checkedAt === "2026-08-24")).toBe(true);
  });

  it("reports passing mappings when assessable SPF, DKIM, and DMARC checks pass even while hygiene-bulk-sender is skipped", () => {
    const passingSnapshot: ComplianceEvidenceSnapshot = {
      domains: [
        {
          policyDomain: "passing.invalid",
          assessment: {
            runId: 42,
            startedAt: "2026-08-24T18:00:00.000Z",
            finishedAt: "2026-08-24T18:01:00.000Z",
            score: 95,
            grade: "A",
            outcome: "complete",
            findings: [
              finding("spf-record", "pass"),
              finding("dkim-observed-selector-records", "pass"),
              finding("dmarc-policy", "pass"),
              finding("hygiene-bulk-sender", "skipped"),
            ],
          },
        },
      ],
    };

    const pack = buildComplianceEvidencePack(passingSnapshot, chosenAt);

    expect(pack.summary.mappingsWithPassingEvidence).toBe(pack.mappings.length);
    expect(pack.summary.mappingsWithSkippedEvidence).toBe(0);
    expect(pack.mappings.every((mapping) => mapping.evidenceStatus === "pass")).toBe(true);
  });
});

function finding(checkId: string, status: "pass" | "skipped") {
  return {
    checkId,
    status,
    severity: "warn" as const,
    observed: status === "pass" ? "Synthetic evidence present." : null,
    expected: "Synthetic expected state.",
    detail: status === "skipped" ? "Synthetic prerequisite unavailable." : null,
  };
}
