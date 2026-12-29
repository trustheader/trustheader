import { describe, expect, it } from "vitest";

import {
  assessForwarding,
  presentOverrideReason,
  type SourceHistoryPoint,
} from "../../../src/features/sources/model";

describe("source forwarding heuristic", () => {
  it("weights messages, shows corroborating signals, and never claims certainty", () => {
    const history = [
      historyPoint(1, 1, 80, "pass", "fail", "forwarded"),
      historyPoint(2, 2, 20, "pass", "fail", null),
      historyPoint(3, 3, 10, "fail", "fail", null),
    ];

    expect(assessForwarding(history)).toEqual({
      label: "likely-forwarded",
      confidence: "high",
      signals: [
        "90.9% of evaluated failure traffic passed aligned DKIM while aligned SPF failed.",
        "The pattern recurred across 3 reporting periods.",
        "Receiver override reasons corroborated 80 messages in the forwarding pattern.",
        "Aggregate reports do not include message headers, so this classification is a heuristic rather than proof.",
      ],
      likelyForwardedMessages: 100,
      likelyUnauthorisedMessages: 10,
      evaluatedFailureMessages: 110,
      periodsObserved: 3,
    });
  });

  it("separates both-fail traffic and leaves mixed evidence inconclusive", () => {
    expect(
      assessForwarding([
        historyPoint(1, 1, 80, "fail", "fail", null),
        historyPoint(2, 2, 20, "pass", "fail", null),
      ]),
    ).toMatchObject({
      label: "likely-unauthorised",
      confidence: "medium",
      likelyForwardedMessages: 20,
      likelyUnauthorisedMessages: 80,
    });

    expect(
      assessForwarding([
        historyPoint(1, 1, 5, "fail", "fail", null),
        historyPoint(2, 2, 5, "pass", "fail", null),
      ]),
    ).toMatchObject({ label: "inconclusive", confidence: "low" });
  });

  it("renders unrecognised receiver override values verbatim", () => {
    expect(presentOverrideReason("arc", "receiver-specific")).toEqual({
      value: "arc",
      name: "Unrecognised override: arc",
      meaning:
        "The receiver supplied this value. It is shown verbatim because unknown override values must not be hidden.",
      recognised: false,
      comment: "receiver-specific",
    });
  });
});

function historyPoint(
  rowId: number,
  period: number,
  messageCount: number,
  dkimEvaluated: string,
  spfEvaluated: string,
  override: string | null,
): SourceHistoryPoint {
  return {
    rowId,
    reportId: rowId,
    policyDomain: "example.invalid",
    periodStart: period,
    periodEnd: period + 1,
    messageCount,
    disposition: "none",
    dkimEvaluated,
    spfEvaluated,
    dkimAuthResults: [],
    spfAuthResults: [],
    overrideReasons: override === null ? [] : [presentOverrideReason(override, null)],
  };
}
