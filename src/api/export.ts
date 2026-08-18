import type {
  AssessmentFindingRow,
  FindingStatus,
  ReportRow,
  SourceRow,
} from '../shared/types';
import {
  authenticateAccessRequest,
  type AccessEnvironment,
  type AccessVerificationOptions,
} from '../security/access';
import { apiError } from './http';
import { apiAccessErrorResponse } from './routes';

export const EXPORT_RESOURCES = ['reports', 'sources', 'findings'] as const;
export const EXPORT_FORMATS = ['csv', 'json'] as const;
export const DEFAULT_EXPORT_LIMIT = 10_000;
export const MAX_EXPORT_LIMIT = 100_000;

export type ExportResource = (typeof EXPORT_RESOURCES)[number];
export type ExportFormat = (typeof EXPORT_FORMATS)[number];
export type ReportExportRow = Readonly<Omit<ReportRow, 'tenant_id'>>;
export type SourceExportRow = Readonly<Omit<SourceRow, 'tenant_id'>>;
export type FindingExportRow = Readonly<
  Omit<AssessmentFindingRow, 'tenant_id'>
>;
export type ExportRow = ReportExportRow | SourceExportRow | FindingExportRow;

interface ExportQueryBase<R extends ExportResource> {
  readonly resource: R;
  readonly format: ExportFormat;
  readonly policyDomain?: string;
  readonly from?: string;
  readonly to?: string;
  readonly limit: number;
}

export type ReportExportQuery = ExportQueryBase<'reports'>;
export type SourceExportQuery = ExportQueryBase<'sources'>;
export interface FindingExportQuery extends ExportQueryBase<'findings'> {
  readonly status?: FindingStatus;
  readonly severity?: FindingExportRow['severity'];
}
export type ExportQuery =
  ReportExportQuery | SourceExportQuery | FindingExportQuery;

export interface ExportRepository {
  streamExportRows(
    tenantId: string,
    query: ExportQuery,
  ): Promise<AsyncIterable<ExportRow>>;
}

export interface ExportHandlerDependencies {
  readonly accessEnvironment: AccessEnvironment;
  readonly accessVerification: AccessVerificationOptions;
  readonly tenantId: string;
  readonly exports?: ExportRepository;
}

const allowedQueryKeys = new Set([
  'resource',
  'format',
  'policyDomain',
  'from',
  'to',
  'status',
  'severity',
  'limit',
]);
const domainLabelPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const datePattern = /^\d{4}-\d{2}-\d{2}$/u;
const instantPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u;
const formulaPrefixPattern = /^[=+\-@\t\r\n]/u;
const textEncoder = new TextEncoder();

const csvHeaders: Readonly<Record<ExportResource, string>> = {
  reports:
    'id,report_type,reporter_org,reporter_email,external_report_id,policy_domain,period_start,period_end,r2_key,schema_generation,received_at,record_count\n',
  sources:
    'ip,ptr,fcrdns_ok,asn,as_org,provider_key,classification,first_seen,last_seen\n',
  findings:
    'assessment_run_id,check_id,status,severity,observed,expected,detail\n',
};

export async function handleDataExport(
  request: Request,
  dependencies: ExportHandlerDependencies,
): Promise<Response> {
  try {
    await authenticateAccessRequest(
      request,
      dependencies.accessEnvironment,
      dependencies.accessVerification,
    );
  } catch (error) {
    return apiAccessErrorResponse(error);
  }

  if (request.method !== 'GET') {
    return apiError(405, 'method-not-allowed', 'Method not allowed', {
      allow: 'GET',
    });
  }
  if (request.body !== null) return invalidRequest();

  const query = exportQueryFromUrl(new URL(request.url));
  if (query === null) return invalidRequest();
  if (dependencies.exports === undefined) {
    return apiError(500, 'configuration-error', 'Internal configuration error');
  }

  try {
    const rows = await dependencies.exports.streamExportRows(
      requiredTenantId(dependencies.tenantId),
      query,
    );
    return exportResponse(query, rows);
  } catch {
    return apiError(500, 'internal-error', 'Internal server error');
  }
}

function exportQueryFromUrl(url: URL): ExportQuery | null {
  for (const key of url.searchParams.keys()) {
    if (!allowedQueryKeys.has(key)) return null;
  }

  const resourceValue = singleValue(url.searchParams, 'resource', true);
  const formatValue = singleValue(url.searchParams, 'format', true);
  const policyDomainValue = singleValue(url.searchParams, 'policyDomain');
  const fromValue = singleValue(url.searchParams, 'from');
  const toValue = singleValue(url.searchParams, 'to');
  const statusValue = singleValue(url.searchParams, 'status');
  const severityValue = singleValue(url.searchParams, 'severity');
  const limitValue = singleValue(url.searchParams, 'limit');
  if (
    resourceValue === null ||
    formatValue === null ||
    policyDomainValue === null ||
    fromValue === null ||
    toValue === null ||
    statusValue === null ||
    severityValue === null ||
    limitValue === null ||
    !isExportResource(resourceValue) ||
    !isExportFormat(formatValue)
  ) {
    return null;
  }

  const policyDomain =
    policyDomainValue === undefined
      ? undefined
      : normalizedDomain(policyDomainValue);
  const from =
    fromValue === undefined ? undefined : validatedInstant(fromValue);
  const to = toValue === undefined ? undefined : validatedInstant(toValue);
  const limit =
    limitValue === undefined ? DEFAULT_EXPORT_LIMIT : exportLimit(limitValue);
  if (
    policyDomain === null ||
    from === null ||
    to === null ||
    limit === null ||
    (from !== undefined && to !== undefined && !boundsAreOrdered(from, to))
  ) {
    return null;
  }

  const common = {
    format: formatValue,
    ...(policyDomain === undefined ? {} : { policyDomain }),
    ...(from === undefined ? {} : { from }),
    ...(to === undefined ? {} : { to }),
    limit,
  };
  if (resourceValue === 'findings') {
    if (
      (statusValue !== undefined && !isFindingStatus(statusValue)) ||
      (severityValue !== undefined && !isFindingSeverity(severityValue))
    ) {
      return null;
    }
    return {
      resource: resourceValue,
      ...common,
      ...(statusValue === undefined ? {} : { status: statusValue }),
      ...(severityValue === undefined ? {} : { severity: severityValue }),
    };
  }
  if (statusValue !== undefined || severityValue !== undefined) return null;
  return resourceValue === 'reports'
    ? { resource: 'reports', ...common }
    : { resource: 'sources', ...common };
}

function boundsAreOrdered(from: string, to: string): boolean {
  const fromMilliseconds = Date.parse(from);
  const toMilliseconds = Date.parse(to);
  return datePattern.test(to)
    ? fromMilliseconds < toMilliseconds + 86_400_000
    : fromMilliseconds <= toMilliseconds;
}

function singleValue(
  searchParams: URLSearchParams,
  key: string,
  required = false,
): string | undefined | null {
  const values = searchParams.getAll(key);
  if (values.length === 0) return required ? null : undefined;
  return values.length === 1 ? values[0] : null;
}

function normalizedDomain(value: string): string | null {
  const normalized = value.toLowerCase();
  if (normalized.length === 0 || normalized.length > 253) return null;
  return normalized.split('.').every((label) => domainLabelPattern.test(label))
    ? normalized
    : null;
}

function validatedInstant(value: string): string | null {
  if (!datePattern.test(value) && !instantPattern.test(value)) return null;
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) return null;
  const canonical = new Date(milliseconds).toISOString();
  if (datePattern.test(value)) {
    return canonical.slice(0, 10) === value ? value : null;
  }
  const withoutMilliseconds = canonical.replace('.000Z', 'Z');
  if (value === canonical || value === withoutMilliseconds) return value;
  const fractionalMatch = /^(.*\.)(\d{1,3})Z$/u.exec(value);
  if (fractionalMatch === null) return null;
  const prefix = fractionalMatch[1];
  const fraction = fractionalMatch[2];
  if (prefix === undefined || fraction === undefined) return null;
  return canonical === `${prefix}${fraction.padEnd(3, '0')}Z` ? value : null;
}

function exportLimit(value: string): number | null {
  if (!/^[1-9][0-9]{0,5}$/u.test(value)) return null;
  const parsed = Number(value);
  return parsed <= MAX_EXPORT_LIMIT ? parsed : null;
}

function isExportResource(value: string | undefined): value is ExportResource {
  return value === 'reports' || value === 'sources' || value === 'findings';
}

function isExportFormat(value: string | undefined): value is ExportFormat {
  return value === 'csv' || value === 'json';
}

function isFindingStatus(value: string): value is FindingStatus {
  return (
    value === 'pass' ||
    value === 'fail' ||
    value === 'warn' ||
    value === 'info' ||
    value === 'skipped' ||
    value === 'error'
  );
}

function isFindingSeverity(
  value: string,
): value is FindingExportRow['severity'] {
  return value === 'critical' || value === 'warn' || value === 'info';
}

function exportResponse(
  query: ExportQuery,
  rows: AsyncIterable<ExportRow>,
): Response {
  return new Response(exportStream(query, rows), {
    headers: {
      'cache-control': 'no-store',
      'content-disposition': `attachment; filename="${query.resource}.${query.format}"`,
      'content-type':
        query.format === 'csv'
          ? 'text/csv; charset=utf-8'
          : 'application/json; charset=utf-8',
      'x-content-type-options': 'nosniff',
    },
  });
}

function exportStream(
  query: ExportQuery,
  rows: AsyncIterable<ExportRow>,
): ReadableStream<Uint8Array> {
  const iterator = rows[Symbol.asyncIterator]();
  let firstJsonRow = true;
  let finished = false;

  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        textEncoder.encode(
          query.format === 'csv' ? csvHeaders[query.resource] : '[',
        ),
      );
    },
    async pull(controller) {
      try {
        const next = await iterator.next();
        if (next.done) {
          finished = true;
          if (query.format === 'json')
            controller.enqueue(textEncoder.encode(']'));
          controller.close();
          return;
        }

        const projected = projectedRow(query.resource, next.value);
        if (query.format === 'json') {
          const prefix = firstJsonRow ? '' : ',';
          firstJsonRow = false;
          controller.enqueue(
            textEncoder.encode(`${prefix}${JSON.stringify(projected)}`),
          );
        } else {
          controller.enqueue(
            textEncoder.encode(`${csvRow(query.resource, next.value)}\n`),
          );
        }
      } catch {
        await closeIterator(iterator);
        finished = true;
        controller.error(new Error('Export stream failed'));
      }
    },
    async cancel() {
      if (!finished) await closeIterator(iterator);
      finished = true;
    },
  });
}

async function closeIterator(
  iterator: AsyncIterator<ExportRow>,
): Promise<void> {
  try {
    await iterator.return?.();
  } catch {
    // The response is already ending; iterator cleanup cannot change its status.
  }
}

type ExportCell = string | number | null;

function projectedRow(
  resource: ExportResource,
  row: ExportRow,
): ReportExportRow | SourceExportRow | FindingExportRow {
  switch (resource) {
    case 'reports':
      if (!('report_type' in row)) throw new Error('Unexpected export row');
      return {
        id: row.id,
        report_type: row.report_type,
        reporter_org: row.reporter_org,
        reporter_email: row.reporter_email,
        external_report_id: row.external_report_id,
        policy_domain: row.policy_domain,
        period_start: row.period_start,
        period_end: row.period_end,
        r2_key: row.r2_key,
        schema_generation: row.schema_generation,
        received_at: row.received_at,
        record_count: row.record_count,
      };
    case 'sources':
      if (!('ip' in row)) throw new Error('Unexpected export row');
      return {
        ip: row.ip,
        ptr: row.ptr,
        fcrdns_ok: row.fcrdns_ok,
        asn: row.asn,
        as_org: row.as_org,
        provider_key: row.provider_key,
        classification: row.classification,
        first_seen: row.first_seen,
        last_seen: row.last_seen,
      };
    case 'findings':
      if (!('assessment_run_id' in row)) {
        throw new Error('Unexpected export row');
      }
      return {
        assessment_run_id: row.assessment_run_id,
        check_id: row.check_id,
        status: row.status,
        severity: row.severity,
        observed: row.observed,
        expected: row.expected,
        detail: row.detail,
      };
  }
}

function csvRow(resource: ExportResource, row: ExportRow): string {
  const projected = projectedRow(resource, row);
  let cells: readonly ExportCell[];
  if ('report_type' in projected) {
    cells = [
      projected.id,
      projected.report_type,
      projected.reporter_org,
      projected.reporter_email,
      projected.external_report_id,
      projected.policy_domain,
      projected.period_start,
      projected.period_end,
      projected.r2_key,
      projected.schema_generation,
      projected.received_at,
      projected.record_count,
    ];
  } else if ('ip' in projected) {
    cells = [
      projected.ip,
      projected.ptr,
      projected.fcrdns_ok,
      projected.asn,
      projected.as_org,
      projected.provider_key,
      projected.classification,
      projected.first_seen,
      projected.last_seen,
    ];
  } else {
    cells = [
      projected.assessment_run_id,
      projected.check_id,
      projected.status,
      projected.severity,
      projected.observed,
      projected.expected,
      projected.detail,
    ];
  }
  return cells.map(csvCell).join(',');
}

function csvCell(value: ExportCell): string {
  if (value === null) return '';
  if (typeof value === 'number') return String(value);
  const safeValue = formulaPrefixPattern.test(value) ? `'${value}` : value;
  return /[",\r\n]/u.test(safeValue)
    ? `"${safeValue.replaceAll('"', '""')}"`
    : safeValue;
}

function requiredTenantId(value: string): string {
  const tenantId = value.trim();
  if (tenantId.length === 0) throw new Error('API tenantId is not configured');
  return tenantId;
}

function invalidRequest(): Response {
  return apiError(400, 'invalid-request', 'Request input is invalid');
}
