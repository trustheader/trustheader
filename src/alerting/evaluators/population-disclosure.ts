import type { ReportInclusionMessageCounts } from "../../shared/types";
import type { AlertEvaluationSignal, AlertRuleEvaluation } from "../evaluation";

/** Describe the observed population without treating review decisions as authentic receipts. */
export function reportInclusionDetail(counts: ReportInclusionMessageCounts | undefined) {
  return {
    authenticallyIncluded: counts?.authenticallyIncluded ?? 0,
    operatorIncluded: counts?.operatorIncluded ?? 0,
    unassessed: counts?.unassessed ?? 0,
    operatorIncludedNotAuthentic:
      "Operator-included reports are review decisions, not authentic receipt verdicts.",
  };
}

/** Disclose the same report population on both signals of a paired detector result. */
export function addPopulationDisclosure(
  signal: AlertRuleEvaluation | null,
  counts: ReportInclusionMessageCounts | undefined,
): AlertRuleEvaluation | null {
  if (signal === null) return null;
  const disclose = (event: AlertEvaluationSignal): AlertEvaluationSignal => ({
    ...event,
    detail: JSON.stringify({
      ...(event.detail === null ? {} : JSON.parse(event.detail)),
      reportInclusion: reportInclusionDetail(counts),
    }),
  });
  return {
    ...disclose(signal),
    ...(signal.additionalSignal === undefined
      ? {}
      : { additionalSignal: disclose(signal.additionalSignal) }),
  };
}
