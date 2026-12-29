import { accessAuthorizationFromPayload } from "../security/roles";
import { permitsAccess } from "./authorization";
import { assessDmarcRecords, type DmarcPolicy } from "../assessment/checks/dmarc/codec";
import { readTxtAnswer } from "../assessment/checks/txt";
import { publishCustomerDnsRecords, type ProviderDnsClient } from "../onboarding/provider-dns";
import {
  createHostedMtaStsOnboarding,
  type HostedMtaStsProvisioning,
} from "../onboarding/hosted-mta-sts";
import { cleanupCandidate, type DomainCleanupStore } from "../data/domain-cleanup";
import type { DomainDnsSnapshotStore } from "../data/domain-snapshots";
import type { MonitoredDomainStore } from "../data/domains";
import type {
  ReportAuthorizationDnsResult,
  ReportAuthorizationDnsService,
} from "../dns/report-authorization-service";
import {
  type DomainVerification,
  normalizeMonitoredDomain,
  type RequiredDnsRecord,
  reportAddressFor,
  requiredRecordsFor,
  requiresExternalAuthorization,
} from "../domains/records";
import { captureDomainDnsSnapshot, type DomainDnsSnapshot } from "../domains/snapshot";
import {
  type DomainHealth,
  domainHealthFromSnapshot,
  verificationFromSnapshot,
} from "../domains/verification";
import type { HostedBimiObjectBucket, HostedBimiRepository } from "../features/hosted-bimi";
import { buildDomainPolicyRecommendation } from "../features/recommendations";
import {
  createExternalAuthorizationRecord,
  generateReportToken,
  type IngestMode,
} from "../ingest/addressing";
import type { DelegationExitBundle } from "../onboarding/delegation-exit";
import {
  type AccessEnvironment,
  type AccessVerificationOptions,
  authenticateAccessRequest,
} from "../security/access";
import type { Resolver } from "../shared/resolver";
import type { MonitoredDomainRow } from "../shared/types";
import type { MonitoredDkimSelectorStore } from "../storage/dkim-selectors";
import { apiInvalidRequest, apiMethodNotAllowed } from "./contract";
import {
  apiAccessErrorResponse,
  apiError,
  apiSuccess,
  apiValidationError,
  hasRequestBody,
} from "./http";
import { readJsonBody } from "./request-body";

export interface DelegationExitRecordInput {
  readonly dmarcRecord: string;
  readonly tlsRptRecord: string;
}

export interface DomainHandlerDependencies {
  readonly accessEnvironment: AccessEnvironment;
  readonly accessVerification: AccessVerificationOptions;
  readonly tenantId: string;
  readonly reportingDomain?: string;
  readonly providerDns?: ProviderDnsClient;
  readonly hostedDelegationDomain?: string;
  readonly hostedProvisioning?: (domain: string) => Promise<HostedMtaStsProvisioning>;
  readonly domains?: MonitoredDomainStore;
  readonly snapshots?: DomainDnsSnapshotStore;
  readonly cleanup?: DomainCleanupStore;
  readonly authorizationDns?: Pick<ReportAuthorizationDnsService, "reconcile">;
  readonly createVerificationResolver?: () => Resolver;
  readonly monitoredDkimSelectors?: MonitoredDkimSelectorStore;
  readonly persistDkimKeyObservations?: (snapshot: DomainDnsSnapshot) => Promise<void>;
  readonly loadDelegationExitBundle?: (
    tenantId: string,
    domain: string,
    records: DelegationExitRecordInput,
  ) => Promise<DelegationExitBundle | null>;
  readonly now?: () => Date;
  readonly createReportToken?: () => string;
  readonly hostedBimiRepository?: HostedBimiRepository;
  readonly hostedBimiAssets?: HostedBimiObjectBucket & { delete?(key: string): Promise<void> };
  readonly hostedBimiPublicBaseUrl?: string;
}

export const DOMAINS_PATH = "/api/v1/domains";
const DOMAIN_DETAIL_PREFIX = `${DOMAINS_PATH}/`;
const VERIFY_SUFFIX = "/verify";
const EXIT_SUFFIX = "/exit";
/** One domain name and an ingest mode: under 1.7 KB with every character sent as a JSON escape. */
const ADD_BODY_LIMIT_BYTES = 2 * 1024;
/** An ingest mode and four flags. */
const CHANGE_BODY_LIMIT_BYTES = 1024;
const INGEST_MODES = new Set<IngestMode>(["central", "per-zone"]);

export const domainPublicationAccess = "non-bootstrap-operator";

export function isDomainsPath(pathname: string): boolean {
  return pathname === DOMAINS_PATH || pathname.startsWith(DOMAIN_DETAIL_PREFIX);
}

export async function handleDomainsRequest(
  request: Request,
  dependencies: DomainHandlerDependencies,
): Promise<Response> {
  let identity;
  try {
    identity = await authenticateAccessRequest(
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
    return apiError(500, "configuration-error", "Internal configuration error");
  }
  if ([...url.searchParams.keys()].length > 0) return apiInvalidRequest();

  if (url.pathname === DOMAINS_PATH) {
    if (request.method === "GET") {
      return listDomains(dependencies, store, snapshots, reportingDomain);
    }
    if (request.method === "POST") {
      return addDomain(request, dependencies, store, snapshots, reportingDomain);
    }
    return apiMethodNotAllowed("GET, POST");
  }

  const remainder = url.pathname.slice(DOMAIN_DETAIL_PREFIX.length);
  const action = ["/provider-dns", "/hosted-mta-sts"].find((suffix) => remainder.endsWith(suffix));
  if (action) {
    if (request.method !== "POST") return apiMethodNotAllowed("POST");
    const auth = accessAuthorizationFromPayload(identity);
    if (!permitsAccess(auth, domainPublicationAccess))
      return apiError(403, "access-denied", "Access denied");
    if (hasRequestBody(request)) return apiInvalidRequest();
  }
  const isVerify = remainder.endsWith(VERIFY_SUFFIX);
  const isExit = remainder.endsWith(EXIT_SUFFIX);
  const encoded = action
    ? remainder.slice(0, -action.length)
    : isVerify
      ? remainder.slice(0, -VERIFY_SUFFIX.length)
      : isExit
        ? remainder.slice(0, -EXIT_SUFFIX.length)
        : remainder;
  let decoded: string;
  try {
    decoded = decodeURIComponent(encoded);
  } catch {
    return apiInvalidRequest();
  }
  const domain = normalizeMonitoredDomain(decoded);
  if (domain === null) return apiInvalidRequest();

  if (!isVerify && !isExit && request.method === "PATCH") {
    return mutateDomain(request, dependencies, store, snapshots, domain, reportingDomain);
  }

  const row = await store.find(dependencies.tenantId, domain);
  if (row?.tenant_id !== dependencies.tenantId) {
    return apiError(404, "resource-not-found", "Monitored domain not found");
  }

  if (action) {
    if (row.is_active !== 1)
      return apiError(404, "resource-not-found", "Monitored domain not found");
    const resolver = dependencies.createVerificationResolver?.();
    if (!resolver) return apiError(500, "configuration-error", "Internal configuration error");
    try {
      if (action === "/provider-dns") {
        const publication = await publishCustomerDnsRecords({
          domain,
          records: requiredRecordsFor(
            domain,
            row.ingest_mode as IngestMode,
            row.report_token,
            reportingDomain,
          ),
          ...(dependencies.providerDns ? { client: dependencies.providerDns } : {}),
          resolver: {
            async query(name, type) {
              const { records } = readTxtAnswer(await resolver.query(name, type));
              return { status: records.length ? "present" : "absent", values: records };
            },
          },
        });
        return apiSuccess({ publication });
      }
      const onboarding = await createHostedMtaStsOnboarding({
        domain,
        delegationDomain: dependencies.hostedDelegationDomain ?? reportingDomain,
        provisioning: (await dependencies.hostedProvisioning?.(domain)) ?? {
          ownership: { status: "pending" },
          certificate: { status: "pending" },
        },
        resolver: {
          async query(name) {
            const response = await resolver.query(name, "CNAME");
            if (response.transport !== "json" || response.message.TC)
              return { status: "unresolved" };
            if (response.message.Status === 3) return { status: "absent" };
            if (response.message.Status !== 0) return { status: "unresolved" };
            const answers =
              response.message.Answer?.filter(
                (a) => a.type === 5 && a.name.toLowerCase().replace(/\.$/u, "") === name,
              ) ?? [];
            if (answers.length > 1) return { status: "unresolved" };
            return answers[0]
              ? { status: "present", target: answers[0].data }
              : { status: "absent" };
          },
        },
      });
      return apiSuccess({ onboarding });
    } catch {
      return apiError(500, "internal-error", "Internal server error");
    }
  }
  if (isVerify) {
    if (request.method !== "POST") return apiMethodNotAllowed("POST");
    return verifyDomain(dependencies, snapshots, row, reportingDomain);
  }
  if (isExit) {
    if (request.method !== "GET") return apiMethodNotAllowed("GET");
    if (hasRequestBody(request)) return apiInvalidRequest();
    if (dependencies.loadDelegationExitBundle === undefined) {
      return apiError(500, "configuration-error", "Internal configuration error");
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
    ).find((record) => record.kind === "dmarc-policy")?.value;
    if (dmarcRecord === undefined) {
      return apiError(500, "internal-error", "Internal server error");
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
        ? apiError(404, "resource-not-found", "Delegation exit bundle not found")
        : apiSuccess({ bundle });
    } catch {
      return apiError(500, "internal-error", "Internal server error");
    }
  }
  if (request.method === "GET") {
    if (request.body !== null) return apiInvalidRequest();
    return apiSuccess({
      domain: await detailFor(dependencies, store, snapshots, row, reportingDomain),
    });
  }
  if (request.method === "DELETE") {
    if (await hasRequestPayload(request)) return apiInvalidRequest();
    return removeDomain(dependencies, store, row, reportingDomain);
  }
  return apiMethodNotAllowed("GET, PATCH, DELETE");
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
  if (body instanceof Response) return body;
  if (body === null) return apiInvalidRequest();

  const row = await store.find(dependencies.tenantId, domain);
  if (row?.tenant_id !== dependencies.tenantId) {
    return apiError(404, "resource-not-found", "Monitored domain not found");
  }

  const currentIngestMode = row.ingest_mode as IngestMode;
  const requestedIngestMode = body.ingestMode ?? currentIngestMode;
  const currentIsActive = row.is_active === 1;
  const requestedIsActive = body.isActive ?? currentIsActive;
  const currentIntentionallyNonSending = intentionallyNonSendingFor(row);
  const requestedIntentionallyNonSending = Object.hasOwn(body, "intentionallyNonSending")
    ? (body.intentionallyNonSending ?? null)
    : currentIntentionallyNonSending;
  const updatedAt = (dependencies.now?.() ?? new Date()).toISOString();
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
      ? ("report-address-changed" as const)
      : ("report-address-unchanged" as const),
    reportTokenPreserved: true as const,
    requiredRecordChanges: requiredRecordChanges(currentRecords, requestedRecords),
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
      domain: await detailFor(dependencies, store, snapshots, row, reportingDomain),
      change,
    });
  }
  if (modeChanged && body.acknowledgeAddressChange !== true) {
    return apiInvalidRequest();
  }
  if (dependencies.createVerificationResolver === undefined) {
    return apiError(500, "configuration-error", "Internal configuration error");
  }

  try {
    const updated = await store.update(
      dependencies.tenantId,
      row.domain,
      requestedIngestMode,
      requestedIsActive ? 1 : 0,
      requestedIntentionallyNonSending === null ? null : requestedIntentionallyNonSending ? 1 : 0,
      updatedAt,
    );
    if (!updated) {
      return apiError(404, "resource-not-found", "Monitored domain not found");
    }
  } catch {
    return apiError(500, "internal-error", "Internal server error");
  }

  const authorizationPublication = modeChanged
    ? await reconcileReportAuthorization(dependencies, row.domain)
    : null;
  const updatedRow: MonitoredDomainRow = {
    ...row,
    ingest_mode: requestedIngestMode,
    is_active: requestedIsActive ? 1 : 0,
    report_expectation_started_at:
      !currentIsActive && requestedIsActive
        ? updatedAt
        : (row.report_expectation_started_at ?? row.added_at),
    intentionally_non_sending:
      requestedIntentionallyNonSending === null ? null : requestedIntentionallyNonSending ? 1 : 0,
  };
  try {
    await captureAndPersist(dependencies, snapshots, updatedRow, reportingDomain, "on-demand");
  } catch {
    // The domain mutation is already committed. Snapshot refresh is best-effort
    // here so a transient follow-up failure cannot invite a duplicate mutation.
  }
  return apiSuccess({
    domain: await detailFor(dependencies, store, snapshots, updatedRow, reportingDomain),
    authorizationPublication,
    change,
  });
}

async function parseMutationBody(
  request: Request,
): Promise<DomainMutationRequest | Response | null> {
  const record = await readJsonBody(request, CHANGE_BODY_LIMIT_BYTES);
  if (record === null || record instanceof Response) return record;
  const allowed = new Set([
    "ingestMode",
    "isActive",
    "preview",
    "acknowledgeAddressChange",
    "intentionallyNonSending",
  ]);
  if (
    Object.keys(record).some((key) => !allowed.has(key)) ||
    (!Object.hasOwn(record, "ingestMode") &&
      !Object.hasOwn(record, "isActive") &&
      !Object.hasOwn(record, "intentionallyNonSending"))
  ) {
    return null;
  }
  if (
    (record.ingestMode !== undefined &&
      (typeof record.ingestMode !== "string" ||
        !INGEST_MODES.has(record.ingestMode as IngestMode))) ||
    (record.isActive !== undefined && typeof record.isActive !== "boolean") ||
    (record.intentionallyNonSending !== undefined &&
      record.intentionallyNonSending !== null &&
      typeof record.intentionallyNonSending !== "boolean") ||
    (record.preview !== undefined && typeof record.preview !== "boolean") ||
    (record.acknowledgeAddressChange !== undefined &&
      typeof record.acknowledgeAddressChange !== "boolean")
  ) {
    return null;
  }
  return record;
}

function requiredRecordChanges(
  current: readonly RequiredDnsRecord[],
  requested: readonly RequiredDnsRecord[],
) {
  const key = (record: RequiredDnsRecord) => `${record.kind}\u0000${record.name}`;
  const currentByKey = new Map(current.map((record) => [key(record), record]));
  const requestedByKey = new Map(requested.map((record) => [key(record), record]));
  const changes = [];
  for (const record of requested) {
    const previous = currentByKey.get(key(record));
    changes.push({
      action:
        previous === undefined
          ? ("publish" as const)
          : previous.value === record.value
            ? ("unchanged" as const)
            : ("update" as const),
      record,
      previousValue: previous?.value ?? null,
    });
  }
  for (const record of current) {
    if (requestedByKey.has(key(record))) continue;
    changes.push({
      action: "withdraw" as const,
      record,
      previousValue: record.value,
    });
  }
  return Object.freeze(changes);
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
    return "Deactivation retains the domain, report token, stored reports, assessment history and raw archive. It changes no DNS, so receivers keep sending while new arrivals are archived as unknown rather than attributed.";
  }
  if (!input.currentIsActive && input.requestedIsActive) {
    return "Reactivation changes no DNS and restores attribution for reports arriving from this point onward. Reports received while inactive remain archived as unknown.";
  }
  if (input.currentIntentionallyNonSending !== input.requestedIntentionallyNonSending) {
    if (input.requestedIntentionallyNonSending === true) {
      return "This marks the domain as intentionally non-sending. It changes no DNS by itself; the recommendation remains withheld if stored reports show observed mail.";
    }
    if (input.requestedIntentionallyNonSending === false) {
      return "This marks the domain as sending. It changes no DNS by itself; publishable recommendations still require assessment and sender evidence.";
    }
    return "This clears the operator assertion about sending intent. It changes no DNS by itself, and recommendations are withheld until intent is established again.";
  }
  return "The requested values already match this domain, so its report address, attribution and DNS records stay unchanged.";
}

async function listDomains(
  dependencies: DomainHandlerDependencies,
  store: MonitoredDomainStore,
  snapshots: DomainDnsSnapshotStore,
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
      const snapshot = await snapshots.latest(dependencies.tenantId, row.domain);
      domains.push({
        ...summaryFor(
          row,
          reportingDomain,
          domainHealthFromSnapshot(required, snapshot, dependencies.now?.() ?? new Date()),
        ),
        observedDmarcPolicy: observedDmarcPolicyFor(snapshot),
      });
    }
    return apiSuccess({
      domains,
    });
  } catch {
    return apiError(500, "internal-error", "Internal server error");
  }
}

function observedDmarcPolicyFor(snapshot: DomainDnsSnapshot | null): DmarcPolicy | null {
  if (snapshot === null) return null;
  const lookupName = `_dmarc.${snapshot.domain}`;
  const answers: string[] = [];
  for (const record of snapshot.records) {
    if (
      record.recordKind !== "dmarc" ||
      record.recordType !== "TXT" ||
      record.lookupName !== lookupName
    ) {
      continue;
    }
    if (record.state !== "present" || record.value === null) return null;
    answers.push(record.value);
  }
  const assessment = assessDmarcRecords(answers);
  return assessment.status === "valid" ? (assessment.records[0]?.effectivePolicy ?? null) : null;
}

async function addDomain(
  request: Request,
  dependencies: DomainHandlerDependencies,
  store: MonitoredDomainStore,
  snapshots: DomainDnsSnapshotStore,
  reportingDomain: string,
): Promise<Response> {
  const body = await readJsonBody(request, ADD_BODY_LIMIT_BYTES);
  if (body instanceof Response) return body;
  if (body === null) return apiInvalidRequest();
  const keys = Object.keys(body);
  if (keys.length !== 2 || !keys.includes("domain") || !keys.includes("ingestMode")) {
    return apiInvalidRequest();
  }
  const domain = typeof body.domain === "string" ? normalizeMonitoredDomain(body.domain) : null;
  const ingestMode = body.ingestMode as IngestMode;
  if (domain === null || !INGEST_MODES.has(ingestMode)) {
    return apiValidationError({
      ...(domain === null ? { domain: "Enter a domain such as example.invalid." } : {}),
      ...(!INGEST_MODES.has(ingestMode) ? { ingestMode: "Choose an ingest mode." } : {}),
    });
  }
  // Monitoring the reporting namespace itself would make ingest ambiguous.
  if (domain === reportingDomain) {
    return apiValidationError({ domain: "Choose a domain other than the reporting domain." });
  }

  const existing = await store.find(dependencies.tenantId, domain);
  if (existing !== null) {
    return apiValidationError(
      { domain: "That domain is already monitored." },
      "That domain is already monitored",
    );
  }

  const createToken = dependencies.createReportToken ?? generateReportToken;
  const reportToken = createToken();
  const addedAt = (dependencies.now?.() ?? new Date()).toISOString();

  try {
    await store.insert(dependencies.tenantId, domain, ingestMode, reportToken, addedAt);
  } catch (error) {
    if (
      error instanceof Error &&
      /unique constraint|primary key constraint/iu.test(error.message)
    ) {
      return apiError(409, "invalid-request", "That domain is already monitored");
    }
    return apiError(500, "internal-error", "Internal server error");
  }

  const row: MonitoredDomainRow = {
    tenant_id: dependencies.tenantId,
    domain,
    added_at: addedAt,
    report_expectation_started_at: addedAt,
    ingest_mode: ingestMode,
    report_token: reportToken,
    is_active: 1,
    intentionally_non_sending: null,
  };

  // Section 9.1 fixes the existing ordering: the row exists before the
  // idempotent platform DNS write, and capture precedes response guidance.
  const authorizationPublication = await reconcileReportAuthorization(dependencies, domain);
  try {
    await captureAndPersist(dependencies, snapshots, row, reportingDomain, "onboarding");
  } catch {
    return apiError(500, "internal-error", "Internal server error");
  }

  return apiSuccess(
    {
      domain: await detailFor(dependencies, store, snapshots, row, reportingDomain),
      authorizationPublication,
    },
    201,
  );
}

async function reconcileReportAuthorization(
  dependencies: DomainHandlerDependencies,
  policyDomain: string,
): Promise<ReportAuthorizationDnsResult> {
  try {
    return (
      (await dependencies.authorizationDns?.reconcile(policyDomain)) ?? { status: "unavailable" }
    );
  } catch {
    // The mutation is durable; never invent publication success on a capability failure.
    return { status: "unavailable" };
  }
}

async function verifyDomain(
  dependencies: DomainHandlerDependencies,
  snapshots: DomainDnsSnapshotStore,
  row: MonitoredDomainRow,
  reportingDomain: string,
): Promise<Response> {
  if (dependencies.createVerificationResolver === undefined) {
    return apiError(500, "configuration-error", "Internal configuration error");
  }
  let snapshot: DomainDnsSnapshot;
  try {
    snapshot = await captureAndPersist(dependencies, snapshots, row, reportingDomain, "on-demand");
  } catch {
    return apiError(500, "internal-error", "Internal server error");
  }
  const verification = verificationFromSnapshot(
    requiredRecordsFor(
      row.domain,
      row.ingest_mode as IngestMode,
      row.report_token,
      reportingDomain,
    ),
    snapshot,
    {
      domain: row.domain,
      reportAddress: reportAddressFor(
        row.domain,
        row.ingest_mode as IngestMode,
        row.report_token,
        reportingDomain,
      ),
      publicOrigin: dependencies.hostedBimiPublicBaseUrl ?? null,
    },
  );
  if (verification === null) {
    return apiError(500, "configuration-error", "Internal configuration error");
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
    const retained = await store.retainedCounts(dependencies.tenantId, row.domain);
    const hostedBimi =
      dependencies.hostedBimiRepository === undefined
        ? null
        : await dependencies.hostedBimiRepository.find(dependencies.tenantId, row.domain);
    const bimiObjectKeys = [hostedBimi?.logoKey, hostedBimi?.certificateKey].filter(
      (key): key is string => typeof key === "string" && key.length > 0,
    );
    const cleanupRequired =
      row.ingest_mode === "central" && requiresExternalAuthorization(row.domain, reportingDomain);
    const cleanup = dependencies.cleanup;
    if (cleanupRequired && cleanup === undefined) {
      return apiError(500, "configuration-error", "Internal configuration error");
    }
    const now = (dependencies.now?.() ?? new Date()).toISOString();
    const authorization = cleanupRequired
      ? createExternalAuthorizationRecord(row.domain, reportingDomain)
      : null;
    const candidate =
      authorization === null
        ? null
        : cleanupCandidate({
            tenantId: dependencies.tenantId,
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
            tenantId: dependencies.tenantId,
            recordName: candidate.recordName,
            recordValue: candidate.recordValue,
            policyDomain: candidate.policyDomain,
            reportingDomain: candidate.reportingDomain,
            now,
          });
    if (!removed) {
      return apiError(404, "resource-not-found", "Monitored domain not found");
    }
    const bimiAssets = dependencies.hostedBimiAssets;
    if (bimiObjectKeys.length > 0) {
      const remove = bimiAssets?.delete?.bind(bimiAssets);
      const results =
        remove === undefined
          ? []
          : await Promise.allSettled(bimiObjectKeys.map((key) => remove(key)));
      if (remove === undefined || results.some((result) => result.status === "rejected")) {
        console.error(JSON.stringify({ event: "hosted-bimi-cleanup-failed" }));
      }
    }
    if (candidate !== null) {
      await reconcileReportAuthorization(dependencies, row.domain);
    }
    return apiSuccess({
      domain: row.domain,
      removal: removalOutcome(retained.reports, retained.assessmentRuns),
    });
  } catch (error) {
    // Class only: a D1 error message can embed bound values such as the domain.
    console.error(
      JSON.stringify({
        event: "domain-removal-failed",
        errorClass: error instanceof Error ? safeErrorName(error.name) : "Unknown",
      }),
    );
    return apiError(500, "internal-error", "Internal server error");
  }
}

function safeErrorName(name: string): string {
  return /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u.test(name) ? name : "[redacted]";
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
    reportAddress: reportAddressFor(row.domain, ingestMode, row.report_token, reportingDomain),
    addedAt: row.added_at,
    reportExpectationStartedAt: row.report_expectation_started_at ?? row.added_at,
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
  const retained = await store.retainedCounts(dependencies.tenantId, row.domain);
  const required = requiredRecordsFor(
    row.domain,
    row.ingest_mode as IngestMode,
    row.report_token,
    reportingDomain,
  );
  const snapshot = await snapshots.latest(dependencies.tenantId, row.domain);
  const verification = verificationFromSnapshot(required, snapshot, {
    domain: row.domain,
    reportAddress: reportAddressFor(
      row.domain,
      row.ingest_mode as IngestMode,
      row.report_token,
      reportingDomain,
    ),
    publicOrigin: dependencies.hostedBimiPublicBaseUrl ?? null,
  });
  const reportEvidence = store.reportEvidence
    ? await store.reportEvidence(dependencies.tenantId, row.domain)
    : fallbackReportEvidence(
        (await store.observedMessageCount?.(dependencies.tenantId, row.domain)) ?? null,
      );
  const recommendation = buildDomainPolicyRecommendation({
    policyDomain: row.domain,
    intentionallyNonSending: intentionallyNonSendingFor(row),
    observedMessageCount: reportEvidence.observedMessageCount,
    evidenceAvailability: reportEvidence.evidenceAvailability,
    currentSnapshot: snapshot === null ? null : { domain: row.domain, records: snapshot.records },
    dmarc: {
      state: "unavailable",
      policy: null,
      existingSubdomainPolicy: null,
      nonExistentSubdomainPolicy: null,
      detail:
        "Assessment-backed DMARC policy evidence is not available on this domain detail read.",
    },
    spf: {
      state: "unavailable",
      recommendedRecord: null,
      detail:
        "Stored sending-platform evidence does not determine an exact SPF record on this domain detail read.",
    },
  });
  return {
    ...summaryFor(
      row,
      reportingDomain,
      domainHealthFromSnapshot(required, snapshot, dependencies.now?.() ?? new Date()),
    ),
    requiredRecords: withSuggestions(required, verification),
    verification,
    recommendation,
    removal: removalOutcome(retained.reports, retained.assessmentRuns),
    providerDnsConfigured: dependencies.providerDns !== undefined,
  };
}

function fallbackReportEvidence(observedMessageCount: number | null) {
  return {
    observedMessageCount,
    evidenceAvailability:
      observedMessageCount === null ? ("never-received" as const) : ("available" as const),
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
  trigger: "onboarding" | "on-demand",
): Promise<DomainDnsSnapshot> {
  const createResolver = dependencies.createVerificationResolver;
  if (createResolver === undefined) throw new Error("Snapshot resolver is unavailable.");
  const required = requiredRecordsFor(
    row.domain,
    row.ingest_mode as IngestMode,
    row.report_token,
    reportingDomain,
  );
  const monitoredSelectors = await dependencies.monitoredDkimSelectors?.list(
    dependencies.tenantId,
    row.domain,
  );
  const snapshot = await captureDomainDnsSnapshot({
    tenantId: dependencies.tenantId,
    domain: row.domain,
    trigger,
    observedAt: (dependencies.now?.() ?? new Date()).toISOString(),
    resolver: createResolver(),
    reportingDomain,
    dkimSelectors: monitoredSelectors ?? [],
    externalAuthorizationNames: required
      .filter((record) => record.kind === "external-authorization")
      .map((record) => record.name),
  });
  await snapshots.persist(snapshot);
  await dependencies.persistDkimKeyObservations?.(snapshot);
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
    ingestDisposition: "rejected-as-unknown" as const,
    summary: `Removing this domain stops attributing new mail to it. ${String(reports)} stored report${reports === 1 ? "" : "s"} and ${String(assessmentRuns)} assessment run${assessmentRuns === 1 ? "" : "s"} are retained, and the raw archive is never deleted. Reports arriving afterwards are recorded as unknown rather than attributed.`,
  };
}

async function hasRequestPayload(request: Request): Promise<boolean> {
  if (request.body === null) return false;

  const contentLength = request.headers.get("content-length");
  if (contentLength !== null) {
    if (!/^\d+$/.test(contentLength.trim())) return true;
    return Number(contentLength) > 0;
  }

  const reader = request.body.getReader();
  try {
    // An Access-authenticated request can reach workerd with an empty stream
    // instead of a null body. Probe without buffering attacker-controlled data.
    for (let reads = 0; reads < 8; reads += 1) {
      const { done, value } = (await reader.read()) as ReadableStreamReadResult<Uint8Array>;
      if (done) return false;
      if (value.byteLength > 0) return true;
    }
    return true;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
