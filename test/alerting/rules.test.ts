import { describe, expect, it } from "vitest";

import {
  detectComplianceOrPostureRegression,
  detectFailureSpikeOrTlsIssue,
} from "../../src/alerting/rules";

describe("compliance and posture regression detection", () => {
  it("does not treat a quiet reporter as a compliance regression", () => {
    const result = detectComplianceOrPostureRegression({
      baseline: period([
        ["steady", 900, 1_000],
        ["quiet", 100, 1_000],
      ]),
      comparison: period([["steady", 900, 1_000]]),
      previousAssessmentScore: null,
      currentAssessmentScore: null,
      responsibleSources: [],
      responsibleFindings: [],
      minimumDropPercentagePoints: 10,
      minimumComparedMessages: 100,
    });

    expect(result).toBeNull();
  });

  it("requires a volume-significant aligned-rate drop and names its sources", () => {
    const result = detectComplianceOrPostureRegression({
      baseline: period([["steady", 950, 1_000]]),
      comparison: period([["steady", 700, 1_000]]),
      previousAssessmentScore: null,
      currentAssessmentScore: null,
      responsibleSources: ["192.0.2.1"],
      responsibleFindings: [],
      minimumDropPercentagePoints: 10,
      minimumComparedMessages: 100,
    });

    expect(result).toMatchObject({
      value: 25,
      eventType: "aligned-pass-rate-regression",
      severity: "critical",
    });
    expect(JSON.parse(result?.detail ?? "{}")).toMatchObject({
      responsibleSources: ["192.0.2.1"],
      reporterCoverageChanged: false,
    });
  });

  it("detects an assessment-score regression and names findings", () => {
    const result = detectComplianceOrPostureRegression({
      baseline: null,
      comparison: null,
      previousAssessmentScore: 91,
      currentAssessmentScore: 76,
      responsibleSources: [],
      responsibleFindings: ["dmarc-policy"],
      minimumDropPercentagePoints: 10,
      minimumComparedMessages: 100,
    });

    expect(result).toMatchObject({
      value: 15,
      eventType: "assessment-score-regression",
      severity: "critical",
    });
  });

  it("preserves both assessment-score and aligned-pass-rate regressions when simultaneous", () => {
    const result = detectComplianceOrPostureRegression({
      baseline: period([["steady", 950, 1_000]]),
      comparison: period([["steady", 700, 1_000]]),
      previousAssessmentScore: 91,
      currentAssessmentScore: 76,
      responsibleSources: ["192.0.2.1"],
      responsibleFindings: ["dmarc-policy"],
      minimumDropPercentagePoints: 10,
      minimumComparedMessages: 100,
    });

    expect(result).toMatchObject({
      value: 25,
      eventType: "aligned-pass-rate-regression",
      severity: "critical",
      additionalSignal: {
        value: 15,
        eventType: "assessment-score-regression",
        severity: "critical",
      },
    });
  });

  it("does not divide by zero when comparable reporters have no messages", () => {
    expect(
      detectComplianceOrPostureRegression({
        baseline: period([["steady", 0, 0]]),
        comparison: period([["steady", 0, 0]]),
        previousAssessmentScore: null,
        currentAssessmentScore: null,
        responsibleSources: [],
        responsibleFindings: [],
        minimumDropPercentagePoints: 0,
        minimumComparedMessages: 0,
      }),
    ).toBeNull();
  });
});

describe("failure spike and TLS delivery detection", () => {
  it("does not fire during the first week without a complete baseline", () => {
    expect(
      detectFailureSpikeOrTlsIssue({
        baseline: Array.from({ length: 6 }, () => ({
          failedMessages: 10,
          evaluatedMessages: 1_000,
        })),
        comparison: { failedMessages: 300, evaluatedMessages: 1_000 },
        tlsFailures: [],
        responsibleSources: ["192.0.2.1"],
        minimumBaselineDays: 7,
        minimumSpikePercentagePoints: 5,
        minimumComparedMessages: 100,
      }),
    ).toBeNull();
  });

  it("detects a failure-rate spike against the count-weighted baseline", () => {
    const result = detectFailureSpikeOrTlsIssue({
      baseline: Array.from({ length: 14 }, () => ({
        failedMessages: 10,
        evaluatedMessages: 1_000,
      })),
      comparison: { failedMessages: 200, evaluatedMessages: 1_000 },
      tlsFailures: [],
      responsibleSources: ["192.0.2.1"],
      minimumBaselineDays: 7,
      minimumSpikePercentagePoints: 5,
      minimumComparedMessages: 100,
    });

    expect(result).toMatchObject({
      value: 19,
      eventType: "authentication-failure-spike",
      severity: "warn",
    });
    expect(JSON.parse(result?.detail ?? "{}")).toMatchObject({
      baselineDays: 14,
    });
  });

  it("treats reported certificate expiry as critical and names the MX host", () => {
    const result = detectFailureSpikeOrTlsIssue({
      baseline: [],
      comparison: null,
      tlsFailures: [
        {
          resultType: "certificate-expired",
          failedSessions: 12,
          mxHost: "mx.example.invalid",
        },
      ],
      responsibleSources: [],
      minimumBaselineDays: 7,
      minimumSpikePercentagePoints: 5,
      minimumComparedMessages: 100,
    });

    expect(result).toMatchObject({
      value: 12,
      eventType: "tls-certificate-expired",
      severity: "critical",
    });
    expect(JSON.parse(result?.detail ?? "{}")).toMatchObject({
      mxHosts: ["mx.example.invalid"],
    });
  });

  it("preserves both tls-certificate-expired and authentication-failure-spike when simultaneous", () => {
    const result = detectFailureSpikeOrTlsIssue({
      baseline: Array.from({ length: 14 }, () => ({
        failedMessages: 10,
        evaluatedMessages: 1_000,
      })),
      comparison: { failedMessages: 200, evaluatedMessages: 1_000 },
      tlsFailures: [
        {
          resultType: "certificate-expired",
          failedSessions: 12,
          mxHost: "mx.example.invalid",
        },
      ],
      responsibleSources: ["192.0.2.1"],
      minimumBaselineDays: 7,
      minimumSpikePercentagePoints: 5,
      minimumComparedMessages: 100,
    });

    expect(result).toMatchObject({
      value: 12,
      eventType: "tls-certificate-expired",
      severity: "critical",
      additionalSignal: {
        value: 19,
        eventType: "authentication-failure-spike",
        severity: "warn",
      },
    });
  });

  it("does not divide by zero for an empty authentication baseline", () => {
    expect(
      detectFailureSpikeOrTlsIssue({
        baseline: [{ failedMessages: 0, evaluatedMessages: 0 }],
        comparison: { failedMessages: 0, evaluatedMessages: 0 },
        tlsFailures: [],
        responsibleSources: [],
        minimumBaselineDays: 1,
        minimumSpikePercentagePoints: 0,
        minimumComparedMessages: 0,
      }),
    ).toBeNull();
  });
});

function period(reporters: readonly (readonly [string, number, number])[]) {
  return {
    reporters: reporters.map(([reporterKey, alignedMessages, evaluatedMessages]) => ({
      reporterKey,
      alignedMessages,
      evaluatedMessages,
    })),
  };
}
