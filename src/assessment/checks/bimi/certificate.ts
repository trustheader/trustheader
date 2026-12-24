import { defaultFetch } from "../../../shared/fetcher";
import { guardedPublicHttpsFetch } from "../../../shared/outbound-url";
import { narrowAssessmentContext } from "../../context";
import { defineCheck } from "../../registry";
import { markIssue, parseMarkCertificateChain } from "./certificate-parser";
import { fetchAndValidateLogo, readBoundedBody } from "./media";
import { parseBimiAssertion, txtRecords } from "./shared";

const CHECK_ID = "bimi-certificate";
const MAX_CERTIFICATE_BYTES = 256 * 1024;
const DEFAULT_EXPIRY_WARNING_MS = 30 * 24 * 60 * 60 * 1_000;

const plugin = defineCheck(
  {
    id: "bimi-certificate",
    category: "bimi",
    severity: "warn",
    title: "BIMI mark certificate",
    rationale: "Some receivers require a current mark certificate before displaying a logo.",
    remediation:
      "Publish a current mark certificate whose mark and domains match the BIMI assertion.",
    async run(value) {
      const context = narrowAssessmentContext(value);
      const response = await context.resolver.query(`default._bimi.${context.domain}`, "TXT");
      const records = txtRecords(response).filter((record) =>
        /^\s*v\s*=\s*BIMI1(?:\s*;|\s*$)/.test(record),
      );
      const assertion = records.length === 1 ? parseBimiAssertion(records[0] ?? "") : null;
      if (assertion === null) {
        return {
          checkId: CHECK_ID,
          status: "skipped",
          observed: "No valid BIMI assertion is available",
          expected: "A valid BIMI assertion before certificate inspection",
          detail: "Certificate inspection cannot run without an evidence location.",
        };
      }
      if (assertion.declined) {
        return {
          checkId: CHECK_ID,
          status: "skipped",
          observed: "The BIMI assertion explicitly declines logo publication",
          expected: null,
          detail: "No certificate is applicable to an explicit no-logo declaration.",
        };
      }
      if (assertion.evidence === null) {
        return {
          checkId: CHECK_ID,
          status: "warn",
          observed: "No mark certificate is published",
          expected: "An HTTPS PEM certificate chain where receiver display requires one",
          detail:
            "Certificate requirements and type support vary by receiver; some display profiles require a certificate.",
        };
      }

      const fetchedCertificate = await guardedPublicHttpsFetch(assertion.evidence, {
        fetcher: context.fetcher ?? defaultFetch,
        resolver: context.resolver,
        timeoutMs: 10_000,
      });
      if (!fetchedCertificate.ok) {
        return certificateFailure(
          fetchedCertificate.reason === "disallowed-destination"
            ? "Certificate destination is not an allowed public HTTPS address."
            : "Certificate retrieval failed.",
        );
      }
      const certificateResponse = fetchedCertificate.response;
      if (
        (certificateResponse.status >= 300 && certificateResponse.status < 400) ||
        !certificateResponse.ok
      ) {
        return certificateFailure("Certificate retrieval returned a non-success status.");
      }

      let body: Uint8Array | null;
      try {
        body = await readBoundedBody(certificateResponse, MAX_CERTIFICATE_BYTES);
      } catch {
        return certificateFailure("Certificate response body could not be read.");
      }
      if (body === null) {
        return certificateFailure("Certificate chain exceeds 256 KiB.");
      }
      if (!body.every((byte) => byte <= 0x7f)) {
        return certificateFailure("Certificate chain is not ASCII PEM.");
      }
      let pem: string;
      try {
        pem = new TextDecoder("ascii", {
          fatal: true,
          ignoreBOM: true,
        }).decode(body);
      } catch {
        return certificateFailure("Certificate chain is not ASCII PEM.");
      }
      const certificate = parseMarkCertificateChain(pem);
      if (certificate === null) {
        return certificateFailure(
          "Certificate chain is not bounded, unambiguous PEM with a parseable leaf certificate.",
        );
      }

      const now = context.now ?? Date.now();
      const warningWindow = context.certificateExpiryWarningMs ?? DEFAULT_EXPIRY_WARNING_MS;
      const expired = certificate.notAfter <= now;
      const notYetValid = certificate.notBefore > now;
      const expiring = !expired && certificate.notAfter - now <= warningWindow;

      let issue = markIssue(certificate, context.domain);
      if (!issue && !expired && !notYetValid) {
        const logo =
          assertion.location &&
          (await fetchAndValidateLogo(
            assertion.location,
            context.fetcher ?? defaultFetch,
            context.resolver,
          ));
        if (!logo?.ok || logo.sha256 !== certificate.logoSha256)
          issue = "Served SVG does not match the certificate Logotype SHA-256 hash.";
      }
      const status = expired || notYetValid || issue ? "fail" : expiring ? "warn" : "pass";
      const support =
        certificate.type === "VMC"
          ? "VMC has the broadest certificate-profile support."
          : certificate.type === "CMC"
            ? "CMC support is narrower and receiver-specific."
            : "The certificate mark type is not recognized as VMC or CMC.";

      return {
        checkId: CHECK_ID,
        status,
        observed:
          `subject=${certificate.subject}; issuer=${certificate.issuer}; ` +
          `notBefore=${new Date(certificate.notBefore).toISOString()}; ` +
          `notAfter=${new Date(certificate.notAfter).toISOString()}; ` +
          `type=${certificate.type}`,
        expected: "A currently valid VMC or CMC appropriate for the target receiver",
        detail:
          (issue ? issue + " " : "") +
          (expired ? "The certificate has expired. " : "") +
          (notYetValid ? "The certificate is not yet valid. " : "") +
          (expiring ? "The certificate is within the configured expiry warning window. " : "") +
          `${support} ` +
          "Certificate type is inferred from the subject markType claim and is not issuer-authenticated. " +
          "Certificate chain validation was not performed because this runtime has no configured receiver trust store.",
      };
    },
  },
  ["bimi-record-logo"],
);

export default plugin;

function certificateFailure(observed: string) {
  return {
    checkId: CHECK_ID,
    status: "fail" as const,
    observed,
    expected: "A bounded PEM certificate chain with a parseable leaf certificate",
    detail:
      "The remotely supplied certificate was treated as hostile input. Certificate chain validation was not performed because this runtime has no configured receiver trust store.",
  };
}
