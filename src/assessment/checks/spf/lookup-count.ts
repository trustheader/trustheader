import type { Finding } from "../../../shared/types";
import { narrowAssessmentContext } from "../../context";
import { defineCheck } from "../../registry";
import { analyzeSpf } from "./analyzer";
import { buildSpfLookupRemediation } from "./remediation";

const checkId = "spf-lookup-count";

export default defineCheck(
  {
    id: checkId,
    category: "spf",
    severity: "warn",
    title: "SPF DNS lookup budget",
    rationale:
      "RFC 7208 applies one ten-term DNS lookup budget to the complete include and redirect evaluation tree.",
    remediation:
      "Reduce include, a, mx, ptr, exists, and reachable redirect terms across the full SPF tree.",
    async run(context): Promise<Finding> {
      let narrowed;
      try {
        narrowed = narrowAssessmentContext(context);
      } catch {
        return finding(
          "skipped",
          null,
          "At most 10 DNS lookup terms",
          "Lookup counting requires a domain and DNS resolver.",
        );
      }
      const analysis = await analyzeSpf(narrowed);
      if (analysis.recordState !== "valid") {
        return finding(
          "skipped",
          null,
          "At most 10 DNS lookup terms",
          "Lookup counting is not assessable until the SPF record is present and valid.",
        );
      }
      const remediation = buildSpfLookupRemediation(analysis);
      const { proposal, lookupCostAttribution } = remediation;
      const detail = boundedDetail([
        `DNS lookup budget: ${String(analysis.lookupCount)} / 10 terms.`,
        "Lookup-cost attribution: nested costs overlap; do not sum these rows.",
        ...(lookupCostAttribution.length === 0
          ? ["No include or redirect terms were evaluated."]
          : lookupCostAttribution.map(
              ({ term, directLookupTerms, descendantLookupTerms, totalLookupTerms }) =>
                `${term}: ${String(totalLookupTerms)} lookup term${totalLookupTerms === 1 ? "" : "s"} (${String(directLookupTerms)} direct + ${String(descendantLookupTerms)} descendants).`,
            )),
        "Review-only remediation: not safe to publish automatically.",
        ...(proposal.record === null
          ? []
          : [
              `Draft SPF record: ${proposal.record}`,
              `Draft lookup terms: ${String(proposal.lookupTerms)}.`,
            ]),
        ...proposal.changes,
        ...proposal.stoppedAuthorization,
        ...(proposal.stalenessRisk === null ? [] : [proposal.stalenessRisk]),
        ...proposal.safetyReasons,
      ]);
      return finding(
        analysis.lookupLimitExceeded || analysis.recursionLoop ? "fail" : "pass",
        `${String(analysis.lookupCount)} lookup term${analysis.lookupCount === 1 ? "" : "s"}`,
        "At most 10 DNS lookup terms",
        analysis.recursionLoop
          ? `A recursive include or redirect loop is a permanent error. ${detail}`
          : analysis.lookupLimitExceeded
            ? `The shared evaluation budget was exceeded. ${detail}`
            : detail,
      );
    },
  },
  ["spf-record"],
);

// Keep hostile DNS text from producing an unbounded finding. Truncation is explicit.
function boundedDetail(lines: readonly string[]): string {
  const maximumLength = 16_000;
  const suffix = "\nFurther SPF detail omitted because the display limit was reached.";
  const detail = lines.join("\n");
  return detail.length <= maximumLength
    ? detail
    : `${detail.slice(0, maximumLength - suffix.length)}${suffix}`;
}

function finding(
  status: Finding["status"],
  observed: string | null,
  expected: string,
  detail: string,
): Finding {
  return { checkId, status, observed, expected, detail };
}
