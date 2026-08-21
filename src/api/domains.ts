import {
  apiAccessErrorResponse,
  apiError,
  apiSuccess,
  hasRequestBody,
} from './http';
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
  requiresExternalAuthorization,
  type DomainVerification,
  type RequiredDnsRecord,
} from '../domains/records';
import {
  captureDomainDnsSnapshot,
  type DomainDnsSnapshot,
} from '../domains/snapshot';
import {
  domainHealthFromSnapshot,
  verificationFromSnapshot,
  type DomainHealth,
} from '../domains/verification';
import type { MonitoredDomainStore } from '../data/domains';
import type { DomainDnsSnapshotStore } from '../data/domain-snapshots';
import {
  cleanupCandidate,
  processCleanupCandidate,
  type DomainCleanupStore,
} from '../data/domain-cleanup';
import type { AuthorizationPublisher } from '../dns/authorization-publisher';
import { createExternalAuthorizationRecord } from '../ingest/addressing';
import type { Resolver } from '../shared/resolver';
import type { MonitoredDomainRow } from '../shared/types';
import { buildDomainPolicyRecommendation } from '../features/recommendations';
import type { DelegationExitBundle } from '../onboarding/delegation-exit';

export interface DelegationExitRecordInput {
  readonly dmarcRecord: string;
  readonly tlsRptRecord: string;
}

export interface DomainHandlerDependencies {
  readonly accessEnvironment: AccessEnvironment;
  readonly accessVerification: AccessVerificationOptions;
  readonly tenantId: string;
  readonly reportingDomain?: string;
  readonly domains?: MonitoredDomainStore;
  readonly snapshots?: DomainDnsSnapshotStore;
  readonly cleanup?: DomainCleanupStore;
  readonly authorizationPublisher?: AuthorizationPublisher;
  readonly createVerificationResolver?: () => Resolver;
  readonly loadDelegationExitBundle?: (
    tenantId: string,
    domain: string,
    records: DelegationExitRecordInput,
  ) => Promise<DelegationExitBundle | null>;
  readonly now?: () => Date;
  readonly createReportToken?: () => string;
}

export const DOMAINS_PATH = '/api/v1/domains';
const DOMAIN_DETAIL_PREFIX = `${DOMAINS_PATH}/`;
const VERIFY_SUFFIX = '/verify';
const EXIT_SUFFIX = '/exit';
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
  const snapshots = dependencies.snapshots;
  const reportingDomain = dependencies.reportingDomain?.trim().toLowerCase();
  if (store === undefined || snapshots === undefined || !reportingDomain) {
    return apiError(500, 'configuration-error', 'Internal configuration error');
  }
  if ([...url.searchParams.keys()].length > 0) return invalidRequest();

  if (url.pathname === DOMAINS_PATH) {
    if (request.method === 'GET') {
      return listDomains(dependencies, store, reportingDomain);
    }
    if (request.method === 'POST') {
      return addDomain(
        request,
        dependencies,
        store,
        snapshots,
        reportingDomain,
      );
    }
    return methodNotAllowed('GET, POST');
  }

  const remainder = url.pathname.slice(DOMAIN_DETAIL_PREFIX.length);
  const isVerify = remainder.endsWith(VERIFY_SUFFIX);
  const isExit = remainder.endsWith(EXIT_SUFFIX);
  const encoded = isVerify
    ? remainder.slice(0, -VERIFY_SUFFIX.length)
    : isExit
      ? remainder.slice(0, -EXIT_SUFFIX.length)
      : remainder;
  let decoded: string;
  try {
    decoded = decodeURIComponent(encoded);
  } catch {
    return invalidRequest();
  }
  const domain = normalizeMonitoredDomain(decoded);
  if (domain === null) return invalidRequest();

  if (!isVerify && !isExit && request.method === 'PATCH') {
    return mutateDomain(
      request,
      dependencies,
      store,
      snapshots,
      domain,
      reportingDomain,
    );
  }

  const row = await store.find(dependencies.tenantId, domain);
  if (row?.tenant_id !== dependencies.tenantId) {
    return apiError(404, 'resource-not-found', 'Monitored domain not found');
  }

  if (isVerify) {
    if (request.method !== 'POST') return methodNotAllowed('POST');
    return verifyDomain(dependencies, snapshots, row, reportingDomain);
  }
  if (isExit) {
    if (request.method !== 'GET') return methodNotAllowed('GET');
    if (hasRequestBody(request)) return invalidRequest();
    if (dependencies.loadDelegationExitBundle === undefined) {
      return apiError(
        500,
        'configuration-error',
        'Internal configuration error',
      );
    }
    const reportAddress = reportAddressFor(
      row.domain,
      row.ingest_mode as IngestMode,
      row.report_token,
      reportingDomain,
    );
    const dmarcRecord = requiredRecordsFor(
      row.domain,
      row.ingest_mode as IngestMode,
      row.report_token,
      reportingDomain,
    ).find((record) => record.kind === 'dmarc-policy')?.value;
    if (dmarcRecord === undefined) {
      return apiError(500, 'internal-error', 'Internal server error');
    }
    try {
      const bundle = await dependencies.loadDelegationExitBundle(
        dependencies.tenantId,
        row.domain,
        {
          dmarcRecord,
          tlsRptRecord: `v=TLSRPTv1; rua=mailto:${reportAddress}`,
        },
      );
      return bundle === null
        ? apiError(
            404,
            'resource-not-found',
            'Delegation exit bundle not found',
          )
        : apiSuccess({ bundle });
    } catch {
      return apiError(500, 'internal-error', 'Internal server error');
    }
  }
  if (request.method === 'GET') {
    if (request.body !== null) return invalidRequest();
    return apiSuccess({
      domain: await detailFor(
        dependencies,
        store,
        snapshots,
        row,
        reportingDomain,
      ),
    });
  }
  if (request.method === 'DELETE') {
    if (await hasRequestPayload(request)) return invalidRequest();
    return removeDomain(dependencies, store, row, reportingDomain);
  }
  return methodNotAllowed('GET, PATCH, DELETE');
}

interface DomainMutationRequest {
  readonly ingestMode?: IngestMode;
  readonly isActive?: boolean;
  readonly preview?: boolean;
  readonly acknowledgeAddressChange?: boolean;
  readonly intentionallyNonSending?: boolean | null;
}

async function mutateDomain(
  request: Request,
  dependencies: DomainHandlerDependencies,
  store: MonitoredDomainStore,
  snapshots: DomainDnsSnapshotStore,
  domain: string,
  reportingDomain: string,
): Promise<Response> {
  const body = await parseMutationBody(request);
  if (body === null) return invalidRequest();

  const row = await store.find(dependencies.tenantId, domain);
  if (row?.tenant_id !== dependencies.tenantId) {
    return apiError(404, 'resource-not-found', 'Monitored domain not found');
  }

  const currentIngestMode = row.ingest_mode as IngestMode;
  const requestedIngestMode = body.ingestMode ?? currentIngestMode;
  const currentIsActive = row.is_active === 1;
  const requestedIsActive = body.isActive ?? currentIsActive;
  const currentIntentionallyNonSending = intentionallyNonSendingFor(row);
  const requestedIntentionallyNonSending = Object.hasOwn(
    body,
    'intentionallyNonSending',
  )
    ? (body.intentionallyNonSending ?? null)
    : currentIntentionallyNonSending;
  const currentRecords = requiredRecordsFor(
    row.domain,
    currentIngestMode,
    row.report_token,
    reportingDomain,
  );
  const requestedRecords = requiredRecordsFor(
    row.domain,
    requestedIngestMode,
    row.report_token,
    reportingDomain,
  );
  const currentReportAddress = reportAddressFor(
    row.domain,
    currentIngestMode,
    row.report_token,
    reportingDomain,
  );
  const resultingReportAddress = reportAddressFor(
    row.domain,
    requestedIngestMode,
    row.report_token,
    reportingDomain,
  );
  const modeChanged = requestedIngestMode !== currentIngestMode;
  const change = {
    currentIngestMode,
    requestedIngestMode,
    currentIsActive,
    requestedIsActive,
    currentIntentionallyNonSending,
    requestedIntentionallyNonSending,
    currentReportAddress,
    resultingReportAddress,
    effect: modeChanged
      ? ('report-address-changed' as const)
      : ('report-address-unchanged' as const),
    reportTokenPreserved: true as const,
    requiredRecordChanges: requiredRecordChanges(
      currentRecords,
      requestedRecords,
    ),
    consequence: mutationConsequence({
      modeChanged,
      currentReportAddress,
      resultingReportAddress,
      currentIsActive,
      requestedIsActive,
      currentIntentionallyNonSending,
      requestedIntentionallyNonSending,
    }),
  };

  if (body.preview === true) {
    return apiSuccess({
      domain: await detailFor(
        dependencies,
        store,
        snapshots,
        row,
        reportingDomain,
      ),
      change,
    });
  }
  if (modeChanged && body.acknowledgeAddressChange !== true) {
    return invalidRequest();
  }
  if (dependencies.createVerificationResolver === undefined) {
    return apiError(500, 'configuration-error', 'Internal configuration error');
  }

  try {
    const updated = await store.update(
      dependencies.tenantId,
      row.domain,
      requestedIngestMode,
      requestedIsActive ? 1 : 0,
      requestedIntentionallyNonSending === null
        ? null
        : requestedIntentionallyNonSending
          ? 1
          : 0,
    );
    if (!updated) {
      return apiError(404, 'resource-not-found', 'Monitored domain not found');
    }
  } catch {
    return apiError(500, 'internal-error', 'Internal server error');
  }

  if (modeChanged) {
    await reconcilePlatformRecords(
      dependencies.authorizationPublisher,
      currentRecords,
      requestedRecords,
    );
  }
  const updatedRow: MonitoredDomainRow = {
    ...row,
    ingest_mode: requestedIngestMode,
    is_active: requestedIsActive ? 1 : 0,
    intentionally_non_sending:
      requestedIntentionallyNonSending === null
        ? null
        : requestedIntentionallyNonSending
          ? 1
          : 0,
  };
  try {
    await captureAndPersist(
      dependencies,
      snapshots,
      updatedRow,
      reportingDomain,
      'on-demand',
    );
  } catch {
    // The domain mutation is already committed. Snapshot refresh is best-effort
    // here so a transient follow-up failure cannot invite a duplicate mutation.
  }
  return apiSuccess({
    domain: await detailFor(
      dependencies,
      store,
      snapshots,
      updatedRow,
      reportingDomain,
    ),
    change,
  });
}

async function parseMutationBody(
  request: Request,
): Promise<DomainMutationRequest | null> {
  let value: unknown;
  try {
    value = await request.json();
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const allowed = new Set([
    'ingestMode',
    'isActive',
    'preview',
    'acknowledgeAddressChange',
    'intentionallyNonSending',
  ]);
  if (
    Object.keys(record).some((key) => !allowed.has(key)) ||
    (!Object.hasOwn(record, 'ingestMode') &&
      !Object.hasOwn(record, 'isActive') &&
      !Object.hasOwn(record, 'intentionallyNonSending'))
  ) {
    return null;
  }
  if (
    (record.ingestMode !== undefined &&
      (typeof record.ingestMode !== 'string' ||
        !INGEST_MODES.has(record.ingestMode as IngestMode))) ||
    (record.isActive !== undefined && typeof record.isActive !== 'boolean') ||
    (record.intentionallyNonSending !== undefined &&
      record.intentionallyNonSending !== null &&
      typeof record.intentionallyNonSending !== 'boolean') ||
    (record.preview !== undefined && typeof record.preview !== 'boolean') ||
    (record.acknowledgeAddressChange !== undefined &&
      typeof record.acknowledgeAddressChange !== 'boolean')
  ) {
    return null;
  }
  return record;
}

function requiredRecordChanges(
  current: readonly RequiredDnsRecord[],
  requested: readonly RequiredDnsRecord[],
) {
  const key = (record: RequiredDnsRecord) =>
    `${record.kind}\u0000${record.name}`;
  const currentByKey = new Map(current.map((record) => [key(record), record]));
  const requestedByKey = new Map(
    requested.map((record) => [key(record), record]),
  );
  const changes = [];
  for (const record of requested) {
    const previous = currentByKey.get(key(record));
    changes.push({
      action:
        previous === undefined
          ? ('publish' as const)
          : previous.value === record.value
            ? ('unchanged' as const)
            : ('update' as const),
      record,
      previousValue: previous?.value ?? null,
    });
  }
  for (const record of current) {
    if (requestedByKey.has(key(record))) continue;
    changes.push({
      action: 'withdraw' as const,
      record,
      previousValue: record.value,
    });
  }
  return Object.freeze(changes);
}

async function reconcilePlatformRecords(
  publisher: AuthorizationPublisher | undefined,
  current: readonly RequiredDnsRecord[],
  requested: readonly RequiredDnsRecord[],
): Promise<void> {
  if (publisher === undefined) return;
  const platformRecords = (records: readonly RequiredDnsRecord[]) =>
    records.filter((record) => record.publishedBy === 'platform');
  const next = platformRecords(requested);
  for (const record of platformRecords(current)) {
    if (
      next.some(
        (candidate) =>
          candidate.name === record.name && candidate.value === record.value,
      )
    ) {
      continue;
    }
    try {
      await publisher.remove(record.name, record.value);
    } catch {
      continue;
    }
  }
  const previous = platformRecords(current);
  for (const record of next) {
    if (
      previous.some(
        (candidate) =>
          candidate.name === record.name && candidate.value === record.value,
      )
    ) {
      continue;
    }
    try {
      await publisher.publish(record.name, record.value);
    } catch {
      continue;
    }
  }
}

function mutationConsequence(input: {
  readonly modeChanged: boolean;
  readonly currentReportAddress: string;
  readonly resultingReportAddress: string;
  readonly currentIsActive: boolean;
  readonly requestedIsActive: boolean;
  readonly currentIntentionallyNonSending: boolean | null;
  readonly requestedIntentionallyNonSending: boolean | null;
}): string {
  if (input.modeChanged) {
    return `The report address changes from ${input.currentReportAddress} to ${input.resultingReportAddress}. Receivers keep sending to the published address until its DNS record is updated, so reports sent to the old address will no longer be attributed after that change.`;
  }
  if (input.currentIsActive && !input.requestedIsActive) {
    return 'Deactivation retains the domain, report token, stored reports, assessment history and raw archive. It changes no DNS, so receivers keep sending while new arrivals are archived as unknown rather than attributed.';
  }
  if (!input.currentIsActive && input.requestedIsActive) {
    return 'Reactivation changes no DNS and restores attribution for reports arriving from this point onward. Reports received while inactive remain archived as unknown.';
  }
  if (
    input.currentIntentionallyNonSending !==
    input.requestedIntentionallyNonSending
  ) {
    if (input.requestedIntentionallyNonSending === true) {
      return 'This marks the domain as intentionally non-sending. It changes no DNS by itself; the recommendation remains withheld if stored reports show observed mail.';
    }
    if (input.requestedIntentionallyNonSending === false) {
      return 'This marks the domain as sending. It changes no DNS by itself; publishable recommendations still require assessment and sender evidence.';
    }
    return 'This clears the operator assertion about sending intent. It changes no DNS by itself, and recommendations are withheld until intent is established again.';
  }
  return 'The requested values already match this domain, so its report address, attribution and DNS records stay unchanged.';
}

async function listDomains(
  dependencies: DomainHandlerDependencies,
  store: MonitoredDomainStore,
  reportingDomain: string,
): Promise<Response> {
  try {
    const rows = await store.list(dependencies.tenantId);
    const domains = [];
    for (const row of rows) {
      const required = requiredRecordsFor(
        row.domain,
        row.ingest_mode as IngestMode,
        row.report_token,
        reportingDomain,
      );
      const snapshot = await dependencies.snapshots?.latest(
        dependencies.tenantId,
        row.domain,
      );
      domains.push(
        summaryFor(
          row,
          reportingDomain,
          domainHealthFromSnapshot(
            required,
            snapshot ?? null,
            dependencies.now?.() ?? new Date(),
          ),
        ),
      );
    }
    return apiSuccess({
      domains,
    });
  } catch {
    return apiError(500, 'internal-error', 'Internal server error');
  }
}

async function addDomain(
  request: Request,
  dependencies: DomainHandlerDependencies,
  store: MonitoredDomainStore,
  snapshots: DomainDnsSnapshotStore,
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
    intentionally_non_sending: null,
  };

  // Section 9.1 fixes the existing ordering: the row exists before the
  // idempotent platform DNS write, and capture precedes response guidance.
  const records = requiredRecordsFor(
    domain,
    ingestMode,
    reportToken,
    reportingDomain,
  );
  await publishPlatformRecords(dependencies, records);
  try {
    await captureAndPersist(
      dependencies,
      snapshots,
      row,
      reportingDomain,
      'onboarding',
    );
  } catch {
    return apiError(500, 'internal-error', 'Internal server error');
  }

  return apiSuccess(
    {
      domain: await detailFor(
        dependencies,
        store,
        snapshots,
        row,
        reportingDomain,
      ),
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

async function verifyDomain(
  dependencies: DomainHandlerDependencies,
  snapshots: DomainDnsSnapshotStore,
  row: MonitoredDomainRow,
  reportingDomain: string,
): Promise<Response> {
  if (dependencies.createVerificationResolver === undefined) {
    return apiError(500, 'configuration-error', 'Internal configuration error');
  }
  let snapshot: DomainDnsSnapshot;
  try {
    snapshot = await captureAndPersist(
      dependencies,
      snapshots,
      row,
      reportingDomain,
      'on-demand',
    );
  } catch {
    return apiError(500, 'internal-error', 'Internal server error');
  }
  const verification = verificationFromSnapshot(
    requiredRecordsFor(
      row.domain,
      row.ingest_mode as IngestMode,
      row.report_token,
      reportingDomain,
    ),
    snapshot,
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
  reportingDomain: string,
): Promise<Response> {
  try {
    const retained = await store.retainedCounts(
      dependencies.tenantId,
      row.domain,
    );
    const cleanupRequired =
      row.ingest_mode === 'central' &&
      requiresExternalAuthorization(row.domain, reportingDomain);
    const cleanup = dependencies.cleanup;
    if (cleanupRequired && cleanup === undefined) {
      return apiError(
        500,
        'configuration-error',
        'Internal configuration error',
      );
    }
    const now = (dependencies.now?.() ?? new Date()).toISOString();
    const authorization = cleanupRequired
      ? createExternalAuthorizationRecord(row.domain, reportingDomain)
      : null;
    const candidate =
      authorization === null
        ? null
        : cleanupCandidate({
            recordName: authorization.name,
            recordValue: authorization.value,
            policyDomain: row.domain,
            reportingDomain,
            now,
          });
    const removed =
      candidate === null
        ? await store.remove(dependencies.tenantId, row.domain)
        : await cleanup?.removeAndEnqueue(dependencies.tenantId, row.domain, {
            recordName: candidate.recordName,
            recordValue: candidate.recordValue,
            policyDomain: candidate.policyDomain,
            reportingDomain: candidate.reportingDomain,
            now,
          });
    if (!removed) {
      return apiError(404, 'resource-not-found', 'Monitored domain not found');
    }
    const publisher = dependencies.authorizationPublisher;
    if (
      candidate !== null &&
      cleanup !== undefined &&
      publisher !== undefined
    ) {
      try {
        await processCleanupCandidate(cleanup, publisher, candidate, now);
      } catch {
        // The candidate exists durably. Provider or follow-up storage failure
        // must never reverse an already-successful domain removal.
      }
    }
    return apiSuccess({
      domain: row.domain,
      removal: removalOutcome(retained.reports, retained.assessmentRuns),
    });
  } catch {
    return apiError(500, 'internal-error', 'Internal server error');
  }
}

function summaryFor(
  row: MonitoredDomainRow,
  reportingDomain: string,
  health: DomainHealth | null = null,
) {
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
    intentionallyNonSending: intentionallyNonSendingFor(row),
    health,
  };
}

async function detailFor(
  dependencies: DomainHandlerDependencies,
  store: MonitoredDomainStore,
  snapshots: DomainDnsSnapshotStore,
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
  const snapshot = await snapshots.latest(dependencies.tenantId, row.domain);
  const verification = verificationFromSnapshot(required, snapshot);
  const observedMessageCount =
    (await store.observedMessageCount?.(dependencies.tenantId, row.domain)) ??
    null;
  const recommendation = buildDomainPolicyRecommendation({
    policyDomain: row.domain,
    intentionallyNonSending: intentionallyNonSendingFor(row),
    observedMessageCount,
    currentSnapshot:
      snapshot === null
        ? null
        : { domain: row.domain, records: snapshot.records },
    dmarc: {
      state: 'unavailable',
      policy: null,
      existingSubdomainPolicy: null,
      nonExistentSubdomainPolicy: null,
      detail:
        'Assessment-backed DMARC policy evidence is not available on this domain detail read.',
    },
    spf: {
      state: 'unavailable',
      recommendedRecord: null,
      detail:
        'Stored sending-platform evidence does not determine an exact SPF record on this domain detail read.',
    },
  });
  return {
    ...summaryFor(
      row,
      reportingDomain,
      domainHealthFromSnapshot(
        required,
        snapshot,
        dependencies.now?.() ?? new Date(),
      ),
    ),
    requiredRecords: withSuggestions(required, verification),
    verification,
    recommendation,
    removal: removalOutcome(retained.reports, retained.assessmentRuns),
  };
}

function intentionallyNonSendingFor(row: MonitoredDomainRow): boolean | null {
  if (row.intentionally_non_sending === 1) return true;
  if (row.intentionally_non_sending === 0) return false;
  return null;
}

async function captureAndPersist(
  dependencies: DomainHandlerDependencies,
  snapshots: DomainDnsSnapshotStore,
  row: MonitoredDomainRow,
  reportingDomain: string,
  trigger: 'onboarding' | 'on-demand',
): Promise<DomainDnsSnapshot> {
  const createResolver = dependencies.createVerificationResolver;
  if (createResolver === undefined)
    throw new Error('Snapshot resolver is unavailable.');
  const required = requiredRecordsFor(
    row.domain,
    row.ingest_mode as IngestMode,
    row.report_token,
    reportingDomain,
  );
  const snapshot = await captureDomainDnsSnapshot({
    tenantId: dependencies.tenantId,
    domain: row.domain,
    trigger,
    observedAt: (dependencies.now?.() ?? new Date()).toISOString(),
    resolver: createResolver(),
    reportingDomain,
    externalAuthorizationNames: required
      .filter((record) => record.kind === 'external-authorization')
      .map((record) => record.name),
  });
  await snapshots.persist(snapshot);
  return snapshot;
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

async function hasRequestPayload(request: Request): Promise<boolean> {
  if (request.body === null) return false;

  const contentLength = request.headers.get('content-length');
  if (contentLength !== null) {
    if (!/^\d+$/.test(contentLength.trim())) return true;
    return Number(contentLength) > 0;
  }

  const reader = request.body.getReader();
  try {
    // An Access-authenticated request can reach workerd with an empty stream
    // instead of a null body. Probe without buffering attacker-controlled data.
    for (let reads = 0; reads < 8; reads += 1) {
      const { done, value } =
        (await reader.read()) as ReadableStreamReadResult<Uint8Array>;
      if (done) return false;
      if (value.byteLength > 0) return true;
    }
    return true;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

function methodNotAllowed(allow: string): Response {
  return apiError(405, 'method-not-allowed', 'Method not allowed', { allow });
}
