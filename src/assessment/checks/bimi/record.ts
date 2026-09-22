import { defaultFetch } from "../../../shared/fetcher";
import { narrowAssessmentContext } from "../../context";
import { defineCheck } from "../../registry";
import { lookupTxt } from "../dmarc/dns";
import { assessDmarcRecords } from "../dmarc/record";
import { fetchAndValidateLogo } from "./media";
import { parseBimiAssertion, txtRecords } from "./shared";

const CHECK_ID = "bimi-record-logo";

const plugin = defineCheck(
  {
    id: "bimi-record-logo",
    category: "bimi",
    severity: "warn",
    title: "BIMI record and logo",
    rationale: "A valid BIMI assertion can make authenticated mail visually identifiable.",
    remediation: "Publish a valid BIMI assertion only after DMARC is fully enforced.",
    async run(value) {
      const context = narrowAssessmentContext(value);
      const bimiResponse = await context.resolver.query(`default._bimi.${context.domain}`, "TXT");
      if (bimiResponse.transport !== "json") {
        throw new Error("BIMI checks require structured DNS responses.");
      }
      if (bimiResponse.message.Status !== 0 && bimiResponse.message.Status !== 3) {
        throw new Error(
          `BIMI TXT lookup returned response code ${String(bimiResponse.message.Status)}.`,
        );
      }

      const records = txtRecords(bimiResponse);
      const attemptedAssertions = records.filter((record) => /^\s*v\s*=\s*BIMI/i.test(record));
      if (attemptedAssertions.length === 0) {
        return {
          checkId: CHECK_ID,
          status: "info",
          observed: "No BIMI assertion at the default selector",
          expected: "No BIMI assertion is required",
          detail:
            "BIMI is optional. DMARC enforcement was not evaluated as a BIMI prerequisite because there is no published assertion to validate.",
        };
      }

      const assertion =
        attemptedAssertions.length === 1 ? parseBimiAssertion(attemptedAssertions[0] ?? "") : null;
      if (assertion === null) {
        return {
          checkId: CHECK_ID,
          status: "fail",
          observed: "No single valid BIMI assertion at the default selector",
          expected: "One syntactically valid v=BIMI1 assertion",
          detail: "A TXT record was published at the default BIMI selector but is not valid.",
        };
      }

      const lookup = await lookupTxt(context.resolver, `_dmarc.${context.domain}`);
      const assessment = assessDmarcRecords(lookup.records);
      const record = assessment.records[0];
      const policy = record?.effectivePolicy;
      const percentage = record?.tags.pct;

      if (
        assessment.status !== "valid" ||
        (policy !== "quarantine" && policy !== "reject") ||
        (percentage !== null && percentage !== 100) ||
        record?.tags.t === "y"
      ) {
        return {
          checkId: CHECK_ID,
          status: "fail",
          observed:
            assessment.status !== "valid"
              ? "No single valid DMARC policy record"
              : `DMARC policy p=${policy ?? "none"}; pct=${String(percentage ?? 100)}` +
                (record?.tags.t === "y" ? "; test mode y" : ""),
          expected: "DMARC policy p=quarantine or p=reject with full coverage",
          detail:
            "A BIMI assertion is published, but its DMARC enforcement prerequisite is unmet; logo retrieval was not attempted.",
        };
      }

      if (assertion.declined) {
        return {
          checkId: CHECK_ID,
          status: "pass",
          observed: "Valid explicit no-logo declaration at the default selector",
          expected: "A valid assertion or an explicit no-logo declaration",
          detail:
            "The empty l= and a= values deliberately decline logo publication; this is distinct from an invalid or missing record.",
        };
      }

      if (assertion.location === null) {
        return {
          checkId: CHECK_ID,
          status: "info",
          observed: "Valid BIMI assertion without a logo location",
          expected: "An HTTPS SVG or SVGZ logo location to request display",
          detail: "The assertion is syntactically valid but requests no logo.",
        };
      }

      const logo = await fetchAndValidateLogo(assertion.location, context.fetcher ?? defaultFetch);
      if (!logo.ok) {
        return {
          checkId: CHECK_ID,
          status: "fail",
          observed: logo.issue,
          expected: "A bounded image/svg+xml document matching the secure SVG profile",
          detail:
            "The remotely supplied logo was treated as hostile input and rejected before use.",
        };
      }

      return {
        checkId: CHECK_ID,
        status: "pass",
        observed: "Valid BIMI assertion and bounded SVG logo",
        expected: "A valid default assertion and secure SVG logo",
        detail:
          `The ${String(logo.size)}-byte logo passed the enforced structural and security subset. ` +
          "The full Relax NG schema validation was not performed, including rendered two-colour verification; linked resources are rejected conservatively. " +
          "Only the supplied domain DMARC record is inspected here; organizational-domain equivalence is not independently derived. " +
          "Provider display support: Apple Mail, Fastmail, Gmail, Yahoo and Zoho Mail are listed as supporting BIMI; Microsoft is listed as not supporting BIMI. " +
          "A supporting provider still applies its own eligibility and local display policy, so a valid assertion never guarantees that a logo will be shown.",
      };
    },
  },
  ["dmarc-policy"],
);

export default plugin;
