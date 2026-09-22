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
      const detail = [
        `Global lookup tree: ${JSON.stringify(analysis.root)}`,
        `Lookup-cost attribution: ${JSON.stringify(remediation.lookupCostAttribution)}.`,
        `Review-only remediation: ${JSON.stringify(remediation.proposal)}.`,
      ].join(" ");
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

function finding(
  status: Finding["status"],
  observed: string | null,
  expected: string,
  detail: string,
): Finding {
  return { checkId, status, observed, expected, detail };
}
