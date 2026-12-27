import { defineCheck } from "../../registry";
import { narrowAssessmentContext } from "../../context";
import type { Finding } from "../../../shared/types";
import { assessDmarcRecords, policyStrength } from "./codec";
import { lookupTxt } from "./dns";

export {
  assessDmarcRecords,
  isBasicDmarcRecord,
  normalizeDomain,
  parseDmarcRecord,
  policyStrength,
  writeDmarcRecord,
  type DmarcFailureOption,
  type DmarcPolicy,
  type DmarcReportingUri,
  type ParsedDmarcRecord,
} from "./codec";

const recordCheck = defineCheck({
  id: "dmarc-policy",
  category: "dmarc",
  severity: "critical",
  title: "DMARC policy record",
  rationale:
    "A single valid current or legacy DMARC record establishes policy and reporting behavior.",
  remediation: "Publish exactly one valid DMARC TXT record whose first tag is v=DMARC1.",
  async run(context): Promise<Finding> {
    let narrowed;
    try {
      narrowed = narrowAssessmentContext(context);
    } catch {
      return {
        checkId: "dmarc-policy",
        status: "skipped",
        observed: null,
        expected: "A domain and DNS resolver",
        detail: "DMARC policy assessment requires a valid domain and resolver.",
      };
    }
    let lookup;
    try {
      lookup = await lookupTxt(narrowed.resolver, `_dmarc.${narrowed.domain}`);
    } catch {
      return {
        checkId: "dmarc-policy",
        status: "error",
        observed: "DNS lookup failed",
        expected: "A conclusive DMARC TXT response",
        detail: "The DMARC record lookup could not be completed.",
      };
    }
    const assessment = assessDmarcRecords(lookup.records);
    const record = assessment.records[0];
    const weakPolicy =
      assessment.status === "valid" && policyStrength(record?.effectivePolicy ?? null) < 2;
    const noRua =
      assessment.status === "valid" && (record?.tags.rua === null || record?.tags.rua.length === 0);
    const actionableWarning = record?.warnings.some(
      (warning) => warning !== "The record uses only tags common to both DMARC generations.",
    );
    return {
      checkId: "dmarc-policy",
      status:
        assessment.status === "valid"
          ? weakPolicy || noRua || actionableWarning === true
            ? "warn"
            : "pass"
          : "fail",
      observed:
        record === undefined
          ? `${String(assessment.records.length)} DMARC records`
          : `${record.generation} generation; policy ${record.effectivePolicy ?? "unavailable"}; test mode ${record.tags.t ?? "n"}; existing subdomains ${record.existingSubdomainPolicy ?? "uncovered"}; non-existent subdomains ${record.nonExistentSubdomainPolicy ?? "uncovered"}`,
      expected:
        "One valid record, reject policy, explicit subdomain coverage, and aggregate reporting",
      detail: assessment.findings.join(" "),
    };
  },
});

export default recordCheck;
