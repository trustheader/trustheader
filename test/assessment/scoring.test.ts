import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { scoreFindings, type WeightedFinding } from "../../src/assessment/scoring";
import type { Check, Finding } from "../../src/shared/types";

function finding(checkId: string, status: Finding["status"]): Finding {
  return {
    checkId,
    status,
    observed: null,
    expected: null,
    detail: null,
  };
}

describe("assessment scoring", () => {
  it("weights outcomes by severity and exposes the full derivation", () => {
    const result = scoreFindings([
      { finding: finding("dkim-key", "warn"), severity: "warn" },
      { finding: finding("dmarc-policy", "pass"), severity: "critical" },
      { finding: finding("spf-record", "fail"), severity: "info" },
      { finding: finding("mx-note", "info"), severity: "info" },
      { finding: finding("dnssec-chain", "error"), severity: "critical" },
    ]);

    expect(result).toEqual({
      score: 50,
      grade: "F",
      earnedWeight: 13.5,
      availableWeight: 27,
      components: [
        {
          checkId: "dkim-key",
          status: "warn",
          severity: "warn",
          weight: 5,
          credit: 0.5,
          earnedWeight: 2.5,
          included: true,
        },
        {
          checkId: "dmarc-policy",
          status: "pass",
          severity: "critical",
          weight: 10,
          credit: 1,
          earnedWeight: 10,
          included: true,
        },
        {
          checkId: "dnssec-chain",
          status: "error",
          severity: "critical",
          weight: 10,
          credit: 0,
          earnedWeight: 0,
          included: true,
        },
        {
          checkId: "mx-note",
          status: "info",
          severity: "info",
          weight: 1,
          credit: 1,
          earnedWeight: 1,
          included: true,
        },
        {
          checkId: "spf-record",
          status: "fail",
          severity: "info",
          weight: 1,
          credit: 0,
          earnedWeight: 0,
          included: true,
        },
      ],
    });
  });

  it("excludes skipped checks from both the numerator and denominator", () => {
    const withoutSkipped: WeightedFinding[] = [
      { finding: finding("dmarc-policy", "pass"), severity: "critical" },
      { finding: finding("spf-record", "warn"), severity: "warn" },
    ];
    const withSkipped: WeightedFinding[] = [
      ...withoutSkipped,
      { finding: finding("dnssec-chain", "skipped"), severity: "critical" },
    ];

    expect(scoreFindings(withSkipped)).toMatchObject({
      score: scoreFindings(withoutSkipped).score,
      earnedWeight: scoreFindings(withoutSkipped).earnedWeight,
      availableWeight: scoreFindings(withoutSkipped).availableWeight,
    });
    expect(scoreFindings(withSkipped).components).toContainEqual({
      checkId: "dnssec-chain",
      status: "skipped",
      severity: "critical",
      weight: 10,
      credit: 0,
      earnedWeight: 0,
      included: false,
    });
  });

  it("returns no score or grade when every check is skipped", () => {
    expect(
      scoreFindings([{ finding: finding("dnssec-chain", "skipped"), severity: "critical" }]),
    ).toMatchObject({
      score: null,
      grade: null,
      earnedWeight: 0,
      availableWeight: 0,
    });
  });
});

const SEVERITY_WEIGHT: Record<Check["severity"], number> = {
  critical: 10,
  warn: 5,
  info: 1,
};

const statusArb = fc.constantFrom<Finding["status"]>(
  "pass",
  "info",
  "warn",
  "fail",
  "error",
  "skipped",
);
const severityArb = fc.constantFrom<Check["severity"]>("critical", "warn", "info");
const uniqueFindingsArb = fc
  .uniqueArray(fc.stringMatching(/^[a-z]{2,6}-[a-z]{2,6}$/), { minLength: 0, maxLength: 15 })
  .chain((ids) =>
    fc.tuple(
      ...ids.map((id) =>
        fc.record({
          finding: fc.record({
            checkId: fc.constant(id),
            status: statusArb,
            observed: fc.constant(null),
            expected: fc.constant(null),
            detail: fc.constant(null),
          }),
          severity: severityArb,
        }),
      ),
    ),
  );

describe("assessment scoring properties", () => {
  it("preserves exact weight accounting, bounded scores, and grade-band boundaries", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            finding: fc.record({
              checkId: fc.stringMatching(/^[a-z]{2,6}-[a-z]{2,6}$/),
              status: statusArb,
              observed: fc.constant(null),
              expected: fc.constant(null),
              detail: fc.constant(null),
            }),
            severity: severityArb,
          }),
          { maxLength: 20 },
        ),
        (items) => {
          const result = scoreFindings(items);
          let expectedAvailable = 0;
          let expectedEarned = 0;
          for (const { finding: item, severity } of items) {
            if (item.status === "skipped") continue;
            const weight = SEVERITY_WEIGHT[severity];
            expectedAvailable += weight;
            if (item.status === "pass" || item.status === "info") expectedEarned += weight;
            else if (item.status === "warn") expectedEarned += weight * 0.5;
          }

          expect(result.availableWeight).toBe(expectedAvailable);
          expect(result.earnedWeight).toBe(expectedEarned);
          if (expectedAvailable === 0) {
            expect(result.score).toBeNull();
            expect(result.grade).toBeNull();
          } else {
            const expectedScore = Math.round((expectedEarned / expectedAvailable) * 10_000) / 100;
            expect(result.score).toBe(expectedScore);
            expect(result.score).toBeGreaterThanOrEqual(0);
            expect(result.score).toBeLessThanOrEqual(100);
            const expectedGrade =
              expectedScore >= 90
                ? "A"
                : expectedScore >= 80
                  ? "B"
                  : expectedScore >= 70
                    ? "C"
                    : expectedScore >= 60
                      ? "D"
                      : "F";
            expect(result.grade).toBe(expectedGrade);
          }
        },
      ),
      { numRuns: 150 },
    );

    // Pin exact boundary thresholds for all grade bands (90, 80, 70, 60, 0).
    for (const [passes, expectedGrade] of [
      [9, "A"],
      [8, "B"],
      [7, "C"],
      [6, "D"],
      [0, "F"],
    ] as const) {
      const cohort: WeightedFinding[] = Array.from({ length: 10 }, (_, index) => ({
        finding: finding(`c-${String(index)}`, index < passes ? "pass" : "fail"),
        severity: "critical",
      }));
      const scored = scoreFindings(cohort);
      expect(scored.score).toBe(passes * 10);
      expect(scored.grade).toBe(expectedGrade);
    }
  });

  it("is permutation-invariant and unaffected by arbitrary skipped checks", () => {
    fc.assert(
      fc.property(
        uniqueFindingsArb,
        fc.array(
          fc.record({
            finding: fc.record({
              checkId: fc.stringMatching(/^skip-[a-z]{2,6}$/),
              status: fc.constant<Finding["status"]>("skipped"),
              observed: fc.constant(null),
              expected: fc.constant(null),
              detail: fc.constant(null),
            }),
            severity: severityArb,
          }),
          { maxLength: 5 },
        ),
        (items, skipped) => {
          const baseline = scoreFindings(items);
          const reversed = scoreFindings([...items].reverse());
          expect(reversed).toEqual(baseline);

          const withSkipped = scoreFindings([...items, ...skipped]);
          expect(withSkipped.score).toBe(baseline.score);
          expect(withSkipped.grade).toBe(baseline.grade);
          expect(withSkipped.earnedWeight).toBe(baseline.earnedWeight);
          expect(withSkipped.availableWeight).toBe(baseline.availableWeight);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("is monotonic when an active finding status improves", () => {
    fc.assert(
      fc.property(
        uniqueFindingsArb.filter((items) =>
          items.some(
            ({ finding: item }) =>
              item.status === "fail" || item.status === "error" || item.status === "warn",
          ),
        ),
        (items) => {
          const before = scoreFindings(items);
          const upgraded = items.map((entry) => {
            if (entry.finding.status === "fail" || entry.finding.status === "error") {
              return { ...entry, finding: { ...entry.finding, status: "warn" as const } };
            }
            if (entry.finding.status === "warn") {
              return { ...entry, finding: { ...entry.finding, status: "pass" as const } };
            }
            return entry;
          });
          const after = scoreFindings(upgraded);
          expect(after.score).not.toBeNull();
          expect(before.score).not.toBeNull();
          expect(after.score!).toBeGreaterThanOrEqual(before.score!);
        },
      ),
      { numRuns: 80 },
    );
  });
});
