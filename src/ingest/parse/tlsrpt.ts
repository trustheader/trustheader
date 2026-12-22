import { pushBenignParseWarning, ReceiptIngestBudget } from "../budget";
import { type ByteSource, decodeUtf8, toUint8Array } from "../decode/bytes";
import { assertJsonStructure } from "../decode/hardening";
import type { DecodeLimits } from "../decode/limits";
import { unwrapPayload } from "../decode/unwrap";

export const TLS_RPT_RESULT_TYPES = [
  "starttls-not-supported",
  "certificate-host-mismatch",
  "certificate-expired",
  "tlsa-invalid",
  "dnssec-invalid",
  "dane-required",
  "certificate-not-trusted",
  "sts-policy-invalid",
  "sts-webpki-invalid",
  "validation-failure",
  "sts-policy-fetch-error",
] as const;

export type TlsRptRegisteredResultType = (typeof TLS_RPT_RESULT_TYPES)[number];

export const TLS_RPT_RESULT_TYPE_MEANINGS: Readonly<Record<TlsRptRegisteredResultType, string>> =
  Object.freeze({
    "starttls-not-supported": "recipient MX did not support STARTTLS",
    "certificate-host-mismatch": "the certificate did not match the receiving MX host or policy",
    "certificate-expired": "the presented certificate had expired",
    "tlsa-invalid": "no TLSA record in the DANE RRset was valid",
    "dnssec-invalid": "the recursive resolver returned no valid DNSSEC records",
    "dane-required": "DANE was required but no DNSSEC-validated TLSA record was present",
    "certificate-not-trusted":
      "the certificate was not trusted because of a CA, chain, or constraint error",
    "sts-policy-invalid": "the MTA-STS policy failed overall validation",
    "sts-webpki-invalid": "the MTA-STS policy failed PKIX authentication",
    "validation-failure": "a TLS validation failure did not match another category",
    "sts-policy-fetch-error": "the MTA-STS policy could not be retrieved",
  });

export const TLS_RPT_OPERATIONAL_MEANINGS = TLS_RPT_RESULT_TYPE_MEANINGS;

export interface ParsedTlsRptDateRange {
  readonly startDatetime: string;
  readonly endDatetime: string;
}

export interface ParsedTlsRptPolicyDefinition {
  readonly policyType: string | null;
  readonly policyString: readonly string[];
  readonly policyDomain: string | null;
  readonly mxHost: string | readonly string[] | null;
}

export interface ParsedTlsRptSummary {
  readonly totalSuccessfulSessionCount: number | null;
  readonly totalFailureSessionCount: number | null;
}

export interface ParsedTlsRptFailureDetail {
  readonly resultType: string | null;
  readonly operationalMeaning: string | null;
  readonly sendingMtaIp: string | null;
  readonly receivingMxHostname: string | null;
  readonly receivingMxHelo: string | null;
  readonly receivingIp: string | null;
  readonly failedSessionCount: number | null;
  readonly additionalInformation: string | null;
  readonly failureReasonCode: string | null;
}

export interface ParsedTlsRptPolicy {
  readonly policy: ParsedTlsRptPolicyDefinition;
  readonly summary: ParsedTlsRptSummary;
  readonly failureDetails: readonly ParsedTlsRptFailureDetail[];
}

export interface ParsedTlsRptReport {
  readonly organizationName: string | null;
  readonly dateRange: ParsedTlsRptDateRange;
  readonly contactInfo: string | null;
  readonly reportId: string | null;
  readonly policies: readonly ParsedTlsRptPolicy[];
}

export interface TlsRptParseWarning {
  readonly code: string;
  readonly message: string;
  readonly path: string | null;
}

export interface TlsRptParseResult {
  readonly ok: boolean;
  readonly schemaGeneration: "rfc8460";
  readonly data: ParsedTlsRptReport | null;
  readonly warnings: readonly TlsRptParseWarning[];
  readonly error: string | null;
}

export function parseTlsRptReport(
  input: ByteSource,
  ingestBudget = new ReceiptIngestBudget(),
): TlsRptParseResult {
  const source = typeof input === "string" ? input : decodeUtf8(toUint8Array(input));
  if (source.trim() === "") {
    ingestBudget.charge("parseWarnings");
    return failure("The TLS-RPT JSON body is empty.", [
      warning("empty-document", "The TLS-RPT JSON body is empty.", null),
    ]);
  }

  let value: unknown;
  try {
    assertJsonStructure(toUint8Array(input));
    value = JSON.parse(source) as unknown;
  } catch (error: unknown) {
    ingestBudget.charge("parseWarnings");
    const message = error instanceof Error ? error.message : "invalid JSON";
    return failure("The TLS-RPT JSON body is malformed.", [
      warning("invalid-json", message.slice(0, 240), null),
    ]);
  }

  const state: ParseState = { valid: true, warnings: [], ingestBudget };
  const data = parseReport(value, state);
  if (!state.valid || data === null) {
    return {
      ok: false,
      schemaGeneration: "rfc8460",
      data: null,
      warnings: state.warnings,
      error: "The TLS-RPT JSON body does not match the required schema.",
    };
  }
  return {
    ok: true,
    schemaGeneration: "rfc8460",
    data,
    warnings: state.warnings,
    error: null,
  };
}

export async function parseTlsRptPayload(
  input: ByteSource,
  options: DecodeLimits & { readonly ingestBudget?: ReceiptIngestBudget } = {},
): Promise<TlsRptParseResult> {
  const ingestBudget = options.ingestBudget ?? new ReceiptIngestBudget();
  const payloads = await unwrapPayload(input, { ...options, ingestBudget });
  if (payloads.length !== 1) {
    ingestBudget.charge("parseWarnings");
    return failure("The TLS-RPT payload must contain exactly one report.", [
      warning("multiple-payloads", "The TLS-RPT payload must contain exactly one report.", null),
    ]);
  }
  const payload = payloads[0];
  if (payload?.format !== "json") {
    ingestBudget.charge("parseWarnings");
    return failure("The TLS-RPT payload is not JSON.", [
      warning("invalid-format", "The TLS-RPT payload is not JSON.", null),
    ]);
  }
  return parseTlsRptReport(payload.bytes, ingestBudget);
}

export const parseTlsReport = parseTlsRptReport;
export const parseTlsReportPayload = parseTlsRptPayload;
export const parseTlsRptReportPayload = parseTlsRptPayload;

interface ParseState {
  valid: boolean;
  warnings: TlsRptParseWarning[];
  ingestBudget: ReceiptIngestBudget;
}

function parseReport(value: unknown, state: ParseState): ParsedTlsRptReport | null {
  const root = requiredRecord(value, state, "report");
  if (root === null) return null;

  const organizationName = requiredString(root["organization-name"], state, "organization-name");
  const dateRangeValue = requiredRecord(root["date-range"], state, "date-range");
  const dateRange = parseDateRange(dateRangeValue, state);
  const contactInfo = requiredString(root["contact-info"], state, "contact-info");
  const reportId = requiredString(root["report-id"], state, "report-id");
  const policies = parsePolicies(root.policies, state);

  if (dateRange !== null) {
    const start = Date.parse(canonicalRfc3339(dateRange.startDatetime));
    const end = Date.parse(canonicalRfc3339(dateRange.endDatetime));
    if (Number.isFinite(start) && Number.isFinite(end) && start > end) {
      addWarning(
        state,
        "invalid-period",
        "The reporting period starts after it ends.",
        "date-range",
      );
    }
  }

  if (
    organizationName === null ||
    dateRange === null ||
    contactInfo === null ||
    reportId === null ||
    policies === null
  ) {
    return null;
  }
  return {
    organizationName,
    dateRange,
    contactInfo,
    reportId,
    policies,
  };
}

function parseDateRange(
  value: Record<string, unknown> | null,
  state: ParseState,
): ParsedTlsRptDateRange | null {
  if (value === null) return null;
  const startDatetime = requiredDateTime(
    value["start-datetime"],
    state,
    "date-range/start-datetime",
  );
  const endDatetime = requiredDateTime(value["end-datetime"], state, "date-range/end-datetime");
  if (startDatetime === null || endDatetime === null) return null;
  return { startDatetime, endDatetime };
}

function parsePolicies(value: unknown, state: ParseState): readonly ParsedTlsRptPolicy[] | null {
  if (!Array.isArray(value)) {
    addInvalidField(state, value, "policies", true);
    return null;
  }
  if (value.length === 0) {
    addWarning(state, "empty-array", "The report must contain at least one policy.", "policies");
    state.valid = false;
    return null;
  }
  const policies: ParsedTlsRptPolicy[] = [];
  for (const [index, item] of value.entries()) {
    state.ingestBudget.charge("parsedChildren");
    const parsed = parsePolicy(item, state, `policies/${String(index)}`);
    if (parsed !== null) policies.push(parsed);
  }
  return policies.length === value.length ? policies : null;
}

function parsePolicy(value: unknown, state: ParseState, path: string): ParsedTlsRptPolicy | null {
  const policyObject = requiredRecord(value, state, path);
  if (policyObject === null) return null;
  const failureDetails = parseFailureDetails(
    policyObject["failure-details"],
    state,
    `${path}/failure-details`,
  );
  const hasPolicyFetchFailure =
    failureDetails !== null &&
    failureDetails.some((detail) => detail.resultType === "sts-policy-fetch-error");
  const policy = parsePolicyDefinition(
    policyObject.policy,
    state,
    `${path}/policy`,
    hasPolicyFetchFailure,
  );
  const summary = parseSummary(policyObject.summary, state, `${path}/summary`);
  if (policy === null || summary === null || failureDetails === null) {
    return null;
  }
  return { policy, summary, failureDetails };
}

function parsePolicyDefinition(
  value: unknown,
  state: ParseState,
  path: string,
  hasPolicyFetchFailure: boolean,
): ParsedTlsRptPolicyDefinition | null {
  const policy = requiredRecord(value, state, path);
  if (policy === null) return null;
  const policyType = normalisedEnum(policy["policy-type"], state, `${path}/policy-type`, true);
  // RFC 8460 section 4.4 defines exactly three policy types: 'tlsa', 'sts'
  // and 'no-policy-found'. policy-string encodes the policy that was applied,
  // so when no policy was found or fetching the policy failed there is nothing
  // for it to encode and reporters omit it.
  const policyStringMayBeAbsent = policyType === "no-policy-found" || hasPolicyFetchFailure;
  const policyString = policyStringMayBeAbsent
    ? optionalStringArray(policy["policy-string"], state, `${path}/policy-string`)
    : requiredStringArray(policy["policy-string"], state, `${path}/policy-string`);
  const policyDomain = requiredString(policy["policy-domain"], state, `${path}/policy-domain`);
  const mxHost = optionalStringOrArray(policy["mx-host"], state, `${path}/mx-host`);
  if (policyType === null || policyString === null || policyDomain === null) {
    return null;
  }
  return { policyType, policyString, policyDomain, mxHost };
}

function parseSummary(value: unknown, state: ParseState, path: string): ParsedTlsRptSummary | null {
  const summary = requiredRecord(value, state, path);
  if (summary === null) return null;
  const totalSuccessfulSessionCount = requiredCount(
    summary["total-successful-session-count"],
    state,
    `${path}/total-successful-session-count`,
  );
  const totalFailureSessionCount = requiredCount(
    summary["total-failure-session-count"],
    state,
    `${path}/total-failure-session-count`,
  );
  if (totalSuccessfulSessionCount === null || totalFailureSessionCount === null) {
    return null;
  }
  return { totalSuccessfulSessionCount, totalFailureSessionCount };
}

function parseFailureDetails(
  value: unknown,
  state: ParseState,
  path: string,
): readonly ParsedTlsRptFailureDetail[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    addInvalidField(state, value, path, true);
    return null;
  }
  const details: ParsedTlsRptFailureDetail[] = [];
  for (const [index, item] of value.entries()) {
    state.ingestBudget.charge("parsedChildren");
    const detail = parseFailureDetail(item, state, `${path}/${String(index)}`);
    if (detail !== null) details.push(detail);
  }
  return details.length === value.length ? details : null;
}

function parseFailureDetail(
  value: unknown,
  state: ParseState,
  path: string,
): ParsedTlsRptFailureDetail | null {
  const detail = requiredRecord(value, state, path);
  if (detail === null) return null;
  const resultType = normalisedEnum(detail["result-type"], state, `${path}/result-type`, true);
  const failedSessionCount = requiredCount(
    detail["failed-session-count"],
    state,
    `${path}/failed-session-count`,
  );
  if (resultType === null || failedSessionCount === null) return null;

  const operationalMeaning = isRegisteredResultType(resultType)
    ? TLS_RPT_RESULT_TYPE_MEANINGS[resultType]
    : null;
  if (operationalMeaning === null) {
    addWarning(
      state,
      "unknown-result-type",
      "Unknown TLS-RPT result types are retained as open values.",
      `${path}/result-type`,
    );
  }

  return {
    resultType,
    operationalMeaning,
    sendingMtaIp: optionalIp(detail["sending-mta-ip"], state, `${path}/sending-mta-ip`),
    receivingMxHostname: optionalString(
      detail["receiving-mx-hostname"],
      state,
      `${path}/receiving-mx-hostname`,
    ),
    receivingMxHelo: optionalString(
      detail["receiving-mx-helo"],
      state,
      `${path}/receiving-mx-helo`,
    ),
    receivingIp: optionalIp(detail["receiving-ip"], state, `${path}/receiving-ip`),
    failedSessionCount,
    additionalInformation: optionalAliasedString(
      detail,
      "additional-information",
      "additional-info-uri",
      state,
      `${path}/additional-information`,
    ),
    failureReasonCode: optionalString(
      detail["failure-reason-code"],
      state,
      `${path}/failure-reason-code`,
    ),
  };
}

function requiredRecord(
  value: unknown,
  state: ParseState,
  path: string,
): Record<string, unknown> | null {
  if (isRecord(value)) return value;
  addInvalidField(state, value, path, true);
  return null;
}

function requiredString(value: unknown, state: ParseState, path: string): string | null {
  if (value === undefined) {
    addWarning(state, "missing-field", "A required string is missing.", path);
    state.valid = false;
    return null;
  }
  if (typeof value !== "string") {
    addInvalidField(state, value, path, true);
    return null;
  }
  const normalized = value.trim();
  if (normalized === "") {
    addWarning(state, "empty-field", "A required string is empty.", path);
    state.valid = false;
    return null;
  }
  return normalized;
}

function requiredDateTime(value: unknown, state: ParseState, path: string): string | null {
  const result = requiredString(value, state, path);
  if (result === null) return null;
  const canonical = canonicalRfc3339(result);
  if (
    !/^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})$/.test(result) ||
    !Number.isFinite(Date.parse(canonical))
  ) {
    addWarning(state, "invalid-date", "Expected an RFC 3339 date-time.", path);
    state.valid = false;
    return null;
  }
  return canonical;
}

function canonicalRfc3339(value: string): string {
  return value.replace("t", "T").replace("z", "Z");
}

function requiredCount(value: unknown, state: ParseState, path: string): number | null {
  if (value === undefined) {
    addWarning(state, "missing-field", "A required count is missing.", path);
    state.valid = false;
    return null;
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    addWarning(state, "invalid-count", "Session counts must be non-negative safe integers.", path);
    state.valid = false;
    return null;
  }
  return value;
}

function optionalStringArray(value: unknown, state: ParseState, path: string): readonly string[] {
  if (value === undefined || value === null) return [];
  return requiredStringArray(value, state, path) ?? [];
}

function requiredStringArray(
  value: unknown,
  state: ParseState,
  path: string,
): readonly string[] | null {
  if (!Array.isArray(value)) {
    addInvalidField(state, value, path, true);
    return null;
  }
  const result: string[] = [];
  for (const [index, item] of value.entries()) {
    if (typeof item !== "string") {
      addInvalidField(state, item, `${path}/${String(index)}`, true);
      continue;
    }
    result.push(item);
  }
  return result;
}

function optionalString(value: unknown, state: ParseState, path: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    addInvalidField(state, value, path, false);
    return null;
  }
  const normalized = value.trim();
  if (normalized === "") {
    addWarning(state, "empty-field", "Empty optional strings are absent.", path);
    return null;
  }
  return normalized;
}

function optionalAliasedString(
  record: Record<string, unknown>,
  primary: string,
  alias: string,
  state: ParseState,
  path: string,
): string | null {
  if (record[primary] !== undefined) {
    return optionalString(record[primary], state, path);
  }
  if (record[alias] !== undefined) {
    addWarning(
      state,
      "legacy-field-name",
      `The ${alias} field is accepted as an alias for ${primary}.`,
      path,
    );
    return optionalString(record[alias], state, path);
  }
  return null;
}

function optionalStringOrArray(
  value: unknown,
  state: ParseState,
  path: string,
): string | readonly string[] | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") return optionalString(value, state, path);
  if (!Array.isArray(value)) {
    addInvalidField(state, value, path, false);
    return null;
  }
  const result: string[] = [];
  for (const [index, item] of value.entries()) {
    if (typeof item !== "string") {
      addInvalidField(state, item, `${path}/${String(index)}`, false);
      continue;
    }
    const normalized = item.trim();
    if (normalized === "") {
      addWarning(
        state,
        "empty-field",
        "Empty optional strings are absent.",
        `${path}/${String(index)}`,
      );
      continue;
    }
    result.push(normalized);
  }
  return result;
}

function normalisedEnum(
  value: unknown,
  state: ParseState,
  path: string,
  required: boolean,
): string | null {
  const normalized = required
    ? requiredString(value, state, path)
    : optionalString(value, state, path);
  if (normalized === null) return null;
  const lower = normalized.toLowerCase();
  if (lower !== normalized) {
    addWarning(state, "mixed-case-enum", "Enum values are normalised to lowercase.", path);
  }
  return lower;
}

function optionalIp(value: unknown, state: ParseState, path: string): string | null {
  const parsed = optionalString(value, state, path);
  if (parsed === null) return null;
  const normalized = canonicaliseIpv6(parsed);
  if (normalized !== parsed && parsed.includes(":")) {
    addWarning(state, "ipv6-normalized", "IPv6 addresses are stored in canonical form.", path);
  }
  return normalized;
}

function isRegisteredResultType(value: string): value is TlsRptRegisteredResultType {
  return (TLS_RPT_RESULT_TYPES as readonly string[]).includes(value);
}

function canonicaliseIpv6(value: string): string {
  const input = value.trim().toLowerCase();
  if (!input.includes(":")) return input;
  const [withoutZone] = input.split("%", 1);
  const address = withoutZone ?? input;
  const doubleColon = address.indexOf("::");
  const hasCompression = doubleColon >= 0;
  const leftText = hasCompression ? address.slice(0, doubleColon) : address;
  const rightText = hasCompression ? address.slice(doubleColon + 2) : "";
  const left = leftText.length > 0 ? leftText.split(":") : [];
  const right = rightText.length > 0 ? rightText.split(":") : [];
  const groups = [...left, ...right];
  if (groups.some((group) => group.length === 0)) return input;
  const last = groups.at(-1);
  if (last?.includes(".")) {
    const octets = last.split(".");
    if (
      octets.length !== 4 ||
      octets.some((octet) => !/^\d+$/.test(octet) || Number(octet) < 0 || Number(octet) > 255)
    )
      return input;
    groups.splice(
      groups.length - 1,
      1,
      ((Number(octets[0]) << 8) | Number(octets[1])).toString(16),
      ((Number(octets[2]) << 8) | Number(octets[3])).toString(16),
    );
  }
  if (groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return input;
  const numericGroups = groups.map((group) => Number.parseInt(group, 16));
  if (hasCompression) {
    const missing = 8 - numericGroups.length;
    if (missing < 1) return input;
    numericGroups.splice(left.length, 0, ...Array.from({ length: missing }, () => 0));
  }
  if (numericGroups.length !== 8) return input;
  if (numericGroups.slice(0, 5).every((group) => group === 0) && numericGroups[5] === 0xffff) {
    const high = numericGroups[6];
    const low = numericGroups[7];
    if (high === undefined || low === undefined) return input;
    return `::ffff:${[(high >> 8) & 0xff, high & 0xff, (low >> 8) & 0xff, low & 0xff].join(".")}`;
  }
  const normalisedGroups = numericGroups.map((group) => group.toString(16));
  let bestStart = -1;
  let bestLength = 1;
  let runStart = -1;
  for (let index = 0; index <= normalisedGroups.length; index += 1) {
    if (index < normalisedGroups.length && numericGroups[index] === 0) {
      if (runStart < 0) runStart = index;
    } else if (runStart >= 0) {
      const length = index - runStart;
      if (length > bestLength) {
        bestStart = runStart;
        bestLength = length;
      }
      runStart = -1;
    }
  }
  if (bestStart < 0) return normalisedGroups.join(":");
  const before = normalisedGroups.slice(0, bestStart).join(":");
  const after = normalisedGroups.slice(bestStart + bestLength).join(":");
  if (before.length === 0 && after.length === 0) return "::";
  if (before.length === 0) return `::${after}`;
  if (after.length === 0) return `${before}::`;
  return `${before}::${after}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function addInvalidField(state: ParseState, value: unknown, path: string, fatal: boolean): void {
  addWarning(
    state,
    value === undefined ? "missing-field" : "invalid-field",
    value === undefined ? "A required field is missing." : "The field has an invalid JSON type.",
    path,
  );
  if (fatal) state.valid = false;
}

function addWarning(state: ParseState, code: string, message: string, path: string | null): void {
  pushBenignParseWarning(state.ingestBudget, state.warnings, warning(code, message, path));
}

function warning(code: string, message: string, path: string | null): TlsRptParseWarning {
  return { code, message, path };
}

function failure(error: string, warnings: readonly TlsRptParseWarning[]): TlsRptParseResult {
  return {
    ok: false,
    schemaGeneration: "rfc8460",
    data: null,
    warnings,
    error,
  };
}
