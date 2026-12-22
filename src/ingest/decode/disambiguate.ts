import { type ByteSource, decodeUtf8, toUint8Array } from "./bytes";
import { assertJsonStructure, assertNoDoctypeOrEntity } from "./hardening";
import { detectFormat, type PayloadFormat } from "./magic";
import { isArfMessage, isArfReportPart, type MimeParseResult } from "./mime";
import { parseXmlRoot } from "./xml";

export type ReportType = "dmarc-aggregate" | "dmarc-failure" | "tlsrpt" | "unknown";

export interface DisambiguationInput {
  readonly bytes: ByteSource;
  readonly mime?: MimeParseResult | null;
  readonly subject?: string | null;
  readonly filename?: string | null;
  readonly declaredContentType?: string | null;
}

export interface DisambiguationResult {
  readonly reportType: ReportType;
  readonly format: PayloadFormat;
  readonly reason: string;
  readonly diagnostics: {
    readonly subject: string | null;
    readonly filename: string | null;
    readonly declaredContentType: string | null;
  };
}

export function disambiguateReport(input: DisambiguationInput): DisambiguationResult {
  const bytes = toUint8Array(input.bytes);
  const format = detectFormat(bytes);
  const diagnostics = {
    subject: input.subject ?? null,
    filename: input.filename ?? null,
    declaredContentType: input.declaredContentType ?? null,
  };

  const mimeArf =
    input.mime !== undefined &&
    input.mime !== null &&
    isArfMessage(input.mime) &&
    isArfReportPart(input.declaredContentType);
  const arf = looksLikeArfText(bytes) || mimeArf;
  if (arf) {
    return result(
      "dmarc-failure",
      format,
      mimeArf ? "validated ARF MIME structure" : "validated ARF fields",
      diagnostics,
    );
  }
  if (format === "xml") {
    assertNoDoctypeOrEntity(bytes);
    const root = parseXmlRoot(bytes);
    if (
      root.name === "feedback" &&
      (root.namespaceUri === "" || root.namespaceUri === "urn:ietf:params:xml:ns:dmarc-2.0") &&
      root.immediateChildren.has("report_metadata") &&
      root.immediateChildren.has("policy_published")
    ) {
      return result(
        "dmarc-aggregate",
        format,
        "validated DMARC feedback root structure",
        diagnostics,
      );
    }
    return result("unknown", format, "XML root is not a known report type", diagnostics);
  }
  if (format === "json" && isTlsReportJson(bytes)) {
    return result("tlsrpt", format, "validated TLS report root structure", diagnostics);
  }
  return result("unknown", format, "payload did not match a known report root", diagnostics);
}

function isTlsReportJson(bytes: Uint8Array): boolean {
  assertJsonStructure(bytes);
  let value: unknown;
  try {
    value = JSON.parse(decodeUtf8(bytes)) as unknown;
  } catch {
    return false;
  }
  if (!isRecord(value)) return false;
  const dateRange = value["date-range"];
  return (
    isRecord(dateRange) &&
    ("start-datetime" in dateRange || "end-datetime" in dateRange) &&
    Array.isArray(value.policies) &&
    value.policies.length > 0 &&
    value.policies.every((policy) => isRecord(policy))
  );
}

function looksLikeArfText(bytes: Uint8Array): boolean {
  const text = decodeUtf8(bytes);
  if (!/^Feedback-Type\s*:/imu.test(text)) return false;
  const hasClassicArfFields =
    /^Reporting-MTA\s*:/imu.test(text) && /^Original-Mail-From\s*:/imu.test(text);
  const hasAuthFailureFields =
    /^Feedback-Type\s*:\s*auth-failure\b/imu.test(text) &&
    (/^Auth-Failure\s*:/imu.test(text) || /^Reported-Domain\s*:/imu.test(text));
  return hasClassicArfFields || hasAuthFailureFields;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function result(
  reportType: ReportType,
  format: PayloadFormat,
  reason: string,
  diagnostics: DisambiguationResult["diagnostics"],
): DisambiguationResult {
  return { reportType, format, reason, diagnostics };
}
