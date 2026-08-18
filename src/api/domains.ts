import { apiAccessErrorResponse, apiError, apiSuccess } from './http';
import { createLogger, createOperationContext } from '../shared/logging';
import {
  authenticateAccessRequest,
  type AccessEnvironment,
  type AccessVerificationOptions,
} from '../security/access';
import { generateReportToken, type IngestMode } from '../ingest/addressing';
import {
  normalizeMonitoredDomain,
  reportAddressFor,
  requiredRecordsFor,
  summarizeVerification,
  verifyRecord,
  type DomainVerification,
  type RequiredDnsRecord,
} from '../domains/records';
import { lookupTxt } from '../assessment/checks/dmarc/dns';
import type { MonitoredDomainStore } from '../data/domains';
import type { AuthorizationPublisher } from '../dns/authorization-publisher';
import type { Resolver } from '../shared/resolver';
import type { MonitoredDomainRow } from '../shared/types';

export interface DomainHandlerDependencies {
  readonly accessEnvironment: AccessEnvironment;
  readonly accessVerification: AccessVerificationOptions;
  readonly tenantId: string;
  readonly reportingDomain?: string;
  readonly domains?: MonitoredDomainStore;
  readonly authorizationPublisher?: AuthorizationPublisher;
  readonly createVerificationResolver?: () => Resolver;
  readonly now?: () => Date;
  readonly createReportToken?: () => string;
}

const logger = createLogger('app');

export const DOMAINS_PATH = '/api/v1/domains';
const DOMAIN_DETAIL_PREFIX = `${DOMAINS_PATH}/`;
const VERIFY_SUFFIX = '/verify';
const INGEST_MODES = new Set<IngestMode>(['central', 'per-zone']);

export function isDomainsPath(pathname: string): boolean {
  return pathname === DOMAINS_PATH || pathname.startsWith(DOMAIN_DETAIL_PREFIX);
}

export async function handleDomainsRequest(
  request: Request,
  dependencies: DomainHandlerDependencies,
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

  const url = new URL(request.url);
  const store = dependencies.domains;
  const reportingDomain = dependencies.reportingDomain?.trim().toLowerCase();
  if (store === undefined || !reportingDomain) {
    return apiError(500, 'configuration-error', 'Internal configuration error');
  }
  if ([...url.searchParams.keys()].length > 0) return invalidRequest();

  if (url.pathname === DOMAINS_PATH) {
    if (request.method === 'GET') {
      return listDomains(dependencies, store, reportingDomain);
    }
    if (request.method === 'POST') {
      return addDomain(request, dependencies, store, reportingDomain);
    }
    return methodNotAllowed('GET, POST');
  }

  const remainder = url.pathname.slice(DOMAIN_DETAIL_PREFIX.length);
  const isVerify = remainder.endsWith(VERIFY_SUFFIX);
  const encoded = isVerify
    ? remainder.slice(0, -VERIFY_SUFFIX.length)
    : remainder;
  let decoded: string;
  try {
    decoded = decodeURIComponent(encoded);
  } catch {
    return invalidRequest();
  }
  const domain = normalizeMonitoredDomain(decoded);
  if (domain === null) return invalidRequest();

  const row = await store.find(dependencies.tenantId, domain);
  if (row?.tenant_id !== dependencies.tenantId) {
    return apiError(404, 'resource-not-found', 'Monitored domain not found');
  }

  if (isVerify) {
    if (request.method !== 'POST') return methodNotAllowed('POST');
    return verifyDomain(dependencies, row, reportingDomain);
  }
  if (request.method === 'GET') {
    if (request.body !== null) return invalidRequest();
    return apiSuccess({
      domain: await detailFor(dependencies, store, row, reportingDomain),
    });
  }
  if (request.method === 'DELETE') {
    if (request.body !== null) return invalidRequest();
    return removeDomain(dependencies, store, row);
  }
  return methodNotAllowed('GET, DELETE');
}

async function listDomains(
  dependencies: DomainHandlerDependencies,
  store: MonitoredDomainStore,
  reportingDomain: string,
): Promise<Response> {
  try {
    const rows = await store.list(dependencies.tenantId);
    return apiSuccess({
      domains: rows.map((row) => summaryFor(row, reportingDomain)),
    });
  } catch {
    return apiError(500, 'internal-error', 'Internal server error');
  }
}

async function addDomain(
  request: Request,
  dependencies: DomainHandlerDependencies,
  store: MonitoredDomainStore,
  reportingDomain: string,
): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return invalidRequest();
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return invalidRequest();
  }
  const keys = Object.keys(body);
  if (
    keys.length !== 2 ||
    !keys.includes('domain') ||
    !keys.includes('ingestMode')
  ) {
    return invalidRequest();
  }
  const record = body as { domain: unknown; ingestMode: unknown };
  if (
    typeof record.domain !== 'string' ||
    typeof record.ingestMode !== 'string'
  ) {
    return invalidRequest();
  }
  const domain = normalizeMonitoredDomain(record.domain);
  const ingestMode = record.ingestMode as IngestMode;
  if (domain === null || !INGEST_MODES.has(ingestMode)) return invalidRequest();
  // Monitoring the reporting namespace itself would make ingest ambiguous.
  if (domain === reportingDomain) return invalidRequest();

  const existing = await store.find(dependencies.tenantId, domain);
  if (existing !== null) {
    return apiError(400, 'invalid-request', 'That domain is already monitored');
  }

  const createToken = dependencies.createReportToken ?? generateReportToken;
  const reportToken = createToken();
  const addedAt = (dependencies.now?.() ?? new Date()).toISOString();

  try {
    await store.insert(
      dependencies.tenantId,
      domain,
      ingestMode,
      reportToken,
      addedAt,
    );
  } catch {
    return apiError(500, 'internal-error', 'Internal server error');
  }

  const row: MonitoredDomainRow = {
    tenant_id: dependencies.tenantId,
    domain,
    added_at: addedAt,
    ingest_mode: ingestMode,
    report_token: reportToken,
    is_active: 1,
  };

  // Ordering is fixed: the row exists before any DNS write, so a failed write
  // leaves a tracked domain whose verification names the absent record.
  const records = requiredRecordsFor(
    domain,
    ingestMode,
    reportToken,
    reportingDomain,
  );
  await publishPlatformRecords(dependencies, records);

  return apiSuccess(
    {
      domain: await detailFor(dependencies, store, row, reportingDomain),
    },
    201,
  );
}

async function publishPlatformRecords(
  dependencies: DomainHandlerDependencies,
  records: readonly RequiredDnsRecord[],
): Promise<void> {
  const publisher = dependencies.authorizationPublisher;
  if (publisher === undefined) return;
  for (const record of records) {
    if (record.publishedBy !== 'platform') continue;
    try {
      // A DNS write failure must never fail the add. Verification is the
      // feedback path: it reports the record as absent and can be retried.
      await publisher.publish(record.name, record.value);
    } catch {
      continue;
    }
  }
}

async function runVerification(
  dependencies: DomainHandlerDependencies,
  required: readonly RequiredDnsRecord[],
): Promise<DomainVerification | null> {
  const createResolver = dependencies.createVerificationResolver;
  if (createResolver === undefined) return null;
  // Deliberately uncached: a user verifies seconds after publishing, and the
  // cached resolver's TTL floor would report a live record as missing.
  const resolver = createResolver();
  const results = [];
  for (const record of required) {
    let observed: { records: readonly string[]; unresolved: boolean };
    try {
      const lookup = await lookupTxt(resolver, record.name);
      observed = { records: lookup.records, unresolved: false };
    } catch (error) {
      // The response deliberately stays generic, but swallowing the cause
      // makes an unverifiable result undiagnosable. Log it.
      logger.error('operation-failed', createOperationContext(), error, {
        outcome: 'unavailable',
        dependency: 'dns',
      });
      observed = { records: [], unresolved: true };
    }
    results.push(verifyRecord(record, { name: record.name, ...observed }));
  }
  const checkedAt = (dependencies.now?.() ?? new Date()).toISOString();
  return summarizeVerification(required, results, checkedAt);
}

async function verifyDomain(
  dependencies: DomainHandlerDependencies,
  row: MonitoredDomainRow,
  reportingDomain: string,
): Promise<Response> {
  if (dependencies.createVerificationResolver === undefined) {
    return apiError(500, 'configuration-error', 'Internal configuration error');
  }
  const verification = await runVerification(
    dependencies,
    requiredRecordsFor(
      row.domain,
      row.ingest_mode as IngestMode,
      row.report_token,
      reportingDomain,
    ),
  );
  if (verification === null) {
    return apiError(500, 'configuration-error', 'Internal configuration error');
  }
  return apiSuccess({ domain: row.domain, verification });
}

async function removeDomain(
  dependencies: DomainHandlerDependencies,
  store: MonitoredDomainStore,
  row: MonitoredDomainRow,
): Promise<Response> {
  try {
    const retained = await store.retainedCounts(
      dependencies.tenantId,
      row.domain,
    );
    const removed = await store.remove(dependencies.tenantId, row.domain);
    if (!removed) {
      return apiError(404, 'resource-not-found', 'Monitored domain not found');
    }
    return apiSuccess({
      domain: row.domain,
      removal: removalOutcome(retained.reports, retained.assessmentRuns),
    });
  } catch {
    return apiError(500, 'internal-error', 'Internal server error');
  }
}

function summaryFor(row: MonitoredDomainRow, reportingDomain: string) {
  const ingestMode = row.ingest_mode as IngestMode;
  return {
    domain: row.domain,
    ingestMode,
    reportingDomain,
    reportAddress: reportAddressFor(
      row.domain,
      ingestMode,
      row.report_token,
      reportingDomain,
    ),
    addedAt: row.added_at,
    isActive: row.is_active === 1,
  };
}

async function detailFor(
  dependencies: DomainHandlerDependencies,
  store: MonitoredDomainStore,
  row: MonitoredDomainRow,
  reportingDomain: string,
) {
  const retained = await store.retainedCounts(
    dependencies.tenantId,
    row.domain,
  );
  const required = requiredRecordsFor(
    row.domain,
    row.ingest_mode as IngestMode,
    row.report_token,
    reportingDomain,
  );
  // Detail always verifies. Without the observed record there is no way to
  // know that a policy already exists, and the baseline record carries
  // p=none, so showing it unverified would invite the operator to publish a
  // policy downgrade. The merged value only exists once DNS has been read.
  const verification = await runVerification(dependencies, required);
  return {
    ...summaryFor(row, reportingDomain),
    requiredRecords: withSuggestions(required, verification),
    verification,
    removal: removalOutcome(retained.reports, retained.assessmentRuns),
  };
}

/**
 * Replaces a record's value with the merged suggestion where verification
 * produced one, so the value displayed and copied is the one that is actually
 * safe to publish rather than a replacement that would drop existing tags.
 */
function withSuggestions(
  required: readonly RequiredDnsRecord[],
  verification: DomainVerification | null,
): readonly RequiredDnsRecord[] {
  if (verification === null) return required;
  const suggested = new Map<string, string>();
  for (const result of verification.records) {
    if (result.suggestedValue !== null) {
      suggested.set(result.name, result.suggestedValue);
    }
  }
  if (suggested.size === 0) return required;
  return required.map((record) => {
    const value = suggested.get(record.name);
    return value === undefined
      ? record
      : {
          ...record,
          value,
          // The baseline rationale explains p=none, which is untrue of a
          // merged value that retains a stronger published policy. Replace it
          // rather than appending to it.
          rationale:
            "Preserves the DMARC record already published for this domain, including its policy and every other tag, and adds this platform's report address to the existing rua list. Publishing this changes where reports are sent and nothing else.",
        };
  });
}

function removalOutcome(reports: number, assessmentRuns: number) {
  return {
    reportsRetained: reports,
    assessmentRunsRetained: assessmentRuns,
    archiveRetained: true as const,
    ingestDisposition: 'rejected-as-unknown' as const,
    summary: `Removing this domain stops attributing new mail to it. ${String(reports)} stored report${reports === 1 ? '' : 's'} and ${String(assessmentRuns)} assessment run${assessmentRuns === 1 ? '' : 's'} are retained, and the raw archive is never deleted. Reports arriving afterwards are recorded as unknown rather than attributed.`,
  };
}

function invalidRequest(): Response {
  return apiError(400, 'invalid-request', 'Request input is invalid');
}

function methodNotAllowed(allow: string): Response {
  return apiError(405, 'method-not-allowed', 'Method not allowed', { allow });
}
