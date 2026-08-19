import { decodeUtf8, toUint8Array, type ByteSource } from './bytes';
import { assertNoDoctypeOrEntity } from './hardening';
import { detectFormat, type PayloadFormat } from './magic';
import {
  isArfMessage,
  isArfReportPart,
  type MimeParseResult,
} from './mime';
import { parseXmlRoot } from './xml';

export type ReportType =
  'dmarc-aggregate' | 'dmarc-failure' | 'tlsrpt' | 'unknown';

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

export function disambiguateReport(
  input: DisambiguationInput,
): DisambiguationResult {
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
      'dmarc-failure',
      format,
      mimeArf
        ? 'validated ARF MIME structure'
        : 'validated ARF fields',
      diagnostics,
    );
  }
  if (format === 'xml') {
    assertNoDoctypeOrEntity(bytes);
    const root = parseXmlRoot(bytes);
    if (
      root.name === 'feedback' &&
      (root.namespaceUri === '' ||
        root.namespaceUri === 'urn:ietf:params:xml:ns:dmarc-2.0') &&
      root.immediateChildren.has('report_metadata') &&
      root.immediateChildren.has('policy_published')
    ) {
      return result(
        'dmarc-aggregate',
        format,
        'validated DMARC feedback root structure',
        diagnostics,
      );
    }
    return result(
      'unknown',
      format,
      'XML root is not a known report type',
      diagnostics,
    );
  }
  if (format === 'json' && isTlsReportJson(bytes)) {
    return result(
      'tlsrpt',
      format,
      'validated TLS report root structure',
      diagnostics,
    );
  }
  return result(
    'unknown',
    format,
    'payload did not match a known report root',
    diagnostics,
  );
}

function isTlsReportJson(bytes: Uint8Array): boolean {
  let value: unknown;
  try {
    value = JSON.parse(decodeUtf8(bytes)) as unknown;
  } catch {
    return false;
  }
  if (!isRecord(value)) return false;
  if (
    typeof value['organization-name'] !== 'string' ||
    typeof value['contact-info'] !== 'string' ||
    typeof value['report-id'] !== 'string' ||
    value['report-id'].length === 0 ||
    !isRecord(value['date-range']) ||
    !Array.isArray(value.policies) ||
    value.policies.length === 0
  ) {
    return false;
  }
  const dateRange = value['date-range'];
  const startDatetime = dateRange['start-datetime'];
  const endDatetime = dateRange['end-datetime'];
  const startTimestamp = parseRfc3339(startDatetime);
  const endTimestamp = parseRfc3339(endDatetime);
  if (
    startTimestamp === null ||
    endTimestamp === null ||
    startTimestamp > endTimestamp
  ) {
    return false;
  }
  return value.policies.every(
    (policy) =>
      isRecord(policy) &&
      isTlsPolicy(policy.policy) &&
      isTlsSummary(policy.summary),
  );
}

function isTlsPolicy(value: unknown): boolean {
  if (
    !isRecord(value) ||
    typeof value['policy-type'] !== 'string' ||
    typeof value['policy-domain'] !== 'string'
  ) {
    return false;
  }
  const policyString = value['policy-string'];
  const policyStringMayBeAbsent =
    value['policy-type'].trim().toLowerCase() === 'no-policy-found';
  return (
    (policyStringMayBeAbsent &&
      (policyString === undefined || policyString === null)) ||
    (Array.isArray(policyString) &&
      policyString.every((line) => typeof line === 'string'))
  );
}

function isTlsSummary(value: unknown): boolean {
  return (
    isRecord(value) &&
    isNonNegativeInteger(value['total-successful-session-count']) &&
    isNonNegativeInteger(value['total-failure-session-count'])
  );
}

function isNonNegativeInteger(value: unknown): boolean {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

function parseRfc3339(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const match =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|([+-])(\d{2}):(\d{2}))$/u.exec(
      value,
    );
  if (match === null) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const offsetHour = match[8] === undefined ? 0 : Number(match[8]);
  const offsetMinute = match[9] === undefined ? 0 : Number(match[9]);
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth(year, month) ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    offsetHour > 23 ||
    offsetMinute > 59
  ) {
    return null;
  }
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : null;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    return leap ? 29 : 28;
  }
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

function looksLikeArfText(bytes: Uint8Array): boolean {
  const text = decodeUtf8(bytes);
  return (
    /^Feedback-Type\s*:/imu.test(text) &&
    /^Reporting-MTA\s*:/imu.test(text) &&
    /^Original-Mail-From\s*:/imu.test(text)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function result(
  reportType: ReportType,
  format: PayloadFormat,
  reason: string,
  diagnostics: DisambiguationResult['diagnostics'],
): DisambiguationResult {
  return { reportType, format, reason, diagnostics };
}
