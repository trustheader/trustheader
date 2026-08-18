import { decodeUtf8, toUint8Array, type ByteSource } from './bytes';
import { assertNoDoctypeOrEntity } from './hardening';
import { detectFormat, type PayloadFormat } from './magic';
import { isArfMessage, type MimeParseResult } from './mime';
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

  const arf = looksLikeArfText(bytes);
  if (arf) {
    return result(
      'dmarc-failure',
      format,
      input.mime !== undefined &&
        input.mime !== null &&
        isArfMessage(input.mime)
        ? 'validated ARF MIME structure and required fields'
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
  if (
    typeof dateRange.begin !== 'number' ||
    typeof dateRange.end !== 'number' ||
    dateRange.begin > dateRange.end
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
  return (
    isRecord(value) &&
    typeof value['policy-type'] === 'string' &&
    Array.isArray(value['policy-string']) &&
    value['policy-string'].every((line) => typeof line === 'string') &&
    typeof value['policy-domain'] === 'string'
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
