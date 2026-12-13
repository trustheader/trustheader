import { narrowAssessmentContext } from "../../context";
import { defineCheck } from "../../registry";
import type { Finding } from "../../../shared/types";
import { analyzeSpf } from "./analyzer";

const checkId = "spf-record";

export default defineCheck({
  id: checkId,
  category: "spf",
  severity: "warn",
  title: "SPF record validity",
  rationale:
    "A single syntactically valid TXT policy is required before SPF authorization can be assessed reliably.",
  remediation:
    "Publish exactly one v=spf1 TXT record, remove legacy type-99 records, and correct any grammar errors.",
  async run(context): Promise<Finding> {
    let narrowed;
    try {
      narrowed = narrowAssessmentContext(context);
    } catch {
      return finding(
        "skipped",
        null,
        "A domain and DNS resolver are required.",
        "SPF record assessment was not run because its required context was unavailable.",
      );
    }

    const analysis = await analyzeSpf(narrowed);
    if (analysis.recordState === "dns-error") {
      return finding(
        "error",
        "DNS lookup failed",
        "One valid SPF TXT record",
        "The SPF TXT lookup could not be completed.",
      );
    }
    if (analysis.recordState === "absent") {
      return finding(
        "fail",
        analysis.legacySpfRr ? "Legacy SPF type-99 record only" : "No SPF TXT record",
        "One valid SPF TXT record",
        analysis.legacySpfRr
          ? "A deprecated SPF RR type 99 was found, but RFC 7208 requires publication in TXT."
          : "No SPF policy was selected; this is distinct from a malformed policy.",
      );
    }
    if (analysis.recordState === "multiple") {
      return finding(
        "fail",
        "Multiple SPF TXT records",
        "Exactly one SPF TXT record",
        "RFC 7208 section 4.5 defines selection of more than one SPF record as a permanent error.",
      );
    }
    if (analysis.recordState === "malformed") {
      return finding(
        "fail",
        "Malformed SPF TXT record",
        "One syntactically valid SPF TXT record",
        analysis.recordError ?? "The SPF grammar is invalid.",
      );
    }
    if (analysis.brokenIndirections.length > 0) {
      const targets = analysis.brokenIndirections
        .map(({ via, domain, state }) => `${via}:${domain} (${state})`)
        .join(", ");
      return finding(
        "fail",
        `Broken SPF indirection: ${targets}`,
        "One valid SPF TXT record with valid include and redirect targets",
        `RFC 7208 sections 5.2 and 6.1 treat missing, malformed, or duplicate SPF records at include or redirect targets as permerror: ${targets}.`,
      );
    }
    if (analysis.legacySpfRr) {
      return finding(
        "warn",
        "Valid TXT policy plus deprecated SPF type-99 record",
        "TXT policy only",
        "The TXT policy is valid, but the legacy SPF RR type should be removed.",
      );
    }
    return finding(
      "pass",
      "One valid SPF TXT record",
      "One valid SPF TXT record",
      "The selected record parsed successfully, including mechanisms and modifiers.",
    );
  },
});

function finding(
  status: Finding["status"],
  observed: string | null,
  expected: string | null,
  detail: string,
): Finding {
  return { checkId, status, observed, expected, detail };
}
