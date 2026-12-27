import type { JWTPayload } from "jose";

import type { MonitoredDomainStore } from "../data/domains";
import { reportAddressFor } from "../domains/records";
import type {
  ReportEvidenceRepository,
  ReportsFeatureRepository,
} from "../features/reports/models";
import type { IngestMode } from "../ingest/addressing";
import { disambiguateReport } from "../ingest/decode";
import {
  type AccessEnvironment,
  type AccessVerificationOptions,
  authenticateAccessRequest,
} from "../security/access";
import { accessAuthorizationFromPayload } from "../security/roles";
import type { IngestMessage, ReportType } from "../shared/types";
import {
  type ArchiveBucket,
  type ArchivedRaw,
  type ArchiveKeyInput,
  type ArchiveRawInput,
  archiveRaw,
  createArchiveKeyGenerator,
  decodeArchiveMetadata,
  type FixedLengthStreamFactory,
} from "../storage/archive";
import {
  type ApiHandlerDependencies,
  apiInternalError,
  apiInvalidRequest,
  apiMethodNotAllowed,
} from "./contract";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "./http";
import { readJsonBody, readRequestBytes } from "./request-body";

export const REPORT_IMPORT_PATH = "/api/v1/reports/import";
export const REPORT_IMPORT_STATUS_PATH = "/api/v1/reports/import-status";
export const REPORT_REPROCESS_PATH = "/api/v1/reports/reprocess";
export const REPORT_RAW_PATH_PATTERN = /^\/api\/v1\/reports\/([^/]+)\/raw$/u;
export const REPORT_EVIDENCE_PATH_PATTERN = /^\/api\/v1\/reports\/([^/]+)\/evidence$/u;
/** One report number. */
const REPROCESS_BODY_LIMIT_BYTES = 1024;
const OPERATOR_UPLOAD_FROM = "operator-upload@invalid";
const PARSED_REPORT_TYPES = new Set<ReportType>(["dmarc-aggregate", "dmarc-failure", "tlsrpt"]);
const archiveKeyPattern =
  /^raw\/(dmarc-aggregate|dmarc-failure|tlsrpt|unknown)\/(\d{4}-\d{2}-\d{2})\/([0-9A-HJKMNP-TV-Z]{26})\.(gz|zip|xml|json|eml)$/u;

const mediaTypes = new Map<string, ArchiveKeyInput["extension"]>([
  ["message/rfc822", "eml"],
  ["application/gzip", "gz"],
  ["application/zip", "zip"],
  ["application/xml", "xml"],
  ["text/xml", "xml"],
  ["application/json", "json"],
]);

export type ReportArchiveBucket = ArchiveBucket & {
  head?(key: string): Promise<{ readonly customMetadata?: Record<string, string> } | null>;
};

export interface ReportImportDependencies {
  readonly accessEnvironment: AccessEnvironment;
  readonly accessVerification: AccessVerificationOptions;
  readonly tenantId: string;
  readonly reportingDomain: string;
  readonly domains: MonitoredDomainStore;
  readonly reports: Pick<ReportsFeatureRepository, "findReportArchiveReference">;
  readonly archive: ReportArchiveBucket;
  readonly queue: { send(message: IngestMessage): Promise<unknown> };
  readonly maxRawBytes: number;
  readonly now?: () => Date;
  readonly keyGenerator?: (input: ArchiveKeyInput) => string;
  readonly fixedLengthStreamFactory?: FixedLengthStreamFactory;
  readonly archivePayload?: (input: ArchiveRawInput) => Promise<ArchivedRaw>;
}

export interface ReportArchiveDependencies {
  readonly accessEnvironment: AccessEnvironment;
  readonly accessVerification: AccessVerificationOptions;
  readonly tenantId: string;
  readonly reports: ReportsFeatureRepository & ReportEvidenceRepository;
  readonly archive: ArchiveBucket;
}

export interface ReportImportStatusDependencies {
  readonly accessEnvironment: AccessEnvironment;
  readonly accessVerification: AccessVerificationOptions;
  readonly tenantId: string;
  readonly reports: Pick<ReportsFeatureRepository, "findImportStatus">;
}

export async function handleReportImportStatusRequest(
  request: Request,
  dependencies: ReportImportStatusDependencies,
): Promise<Response> {
  try {
    await authenticateAccessRequest(
      request,
      dependencies.accessEnvironment,
      dependencies.accessVerification,
      true,
    );
  } catch (error) {
    return apiAccessErrorResponse(error);
  }
  if (request.method !== "GET") return apiMethodNotAllowed("GET");
  const url = new URL(request.url);
  if (url.pathname !== REPORT_IMPORT_STATUS_PATH) {
    return apiError(404, "route-not-found", "API route not found");
  }
  if (hasRequestBody(request)) return apiInvalidRequest();
  const objectKeys = url.searchParams.getAll("objectKey");
  if ([...url.searchParams.keys()].some((key) => key !== "objectKey") || objectKeys.length !== 1) {
    return apiInvalidRequest();
  }
  const objectKey = objectKeys[0]?.trim() ?? "";
  if (!archiveKeyPattern.test(objectKey)) {
    return apiInvalidRequest();
  }
  if (dependencies.reports.findImportStatus === undefined) {
    return apiError(500, "configuration-error", "Internal configuration error");
  }
  try {
    const importStatus = await dependencies.reports.findImportStatus(
      dependencies.tenantId,
      objectKey,
    );
    return apiSuccess({ importStatus });
  } catch {
    return apiInternalError();
  }
}

export async function handleReportArchiveRequest(
  request: Request,
  dependencies: ReportArchiveDependencies,
): Promise<Response> {
  let identity: JWTPayload;
  try {
    identity = await authenticateAccessRequest(
      request,
      dependencies.accessEnvironment,
      dependencies.accessVerification,
      true,
    );
  } catch (error) {
    return apiAccessErrorResponse(error);
  }
  if (request.method !== "GET") {
    return apiError(405, "method-not-allowed", "Method not allowed", {
      allow: "GET",
    });
  }
  const url = new URL(request.url);
  if ([...url.searchParams].length !== 0 || request.body !== null) {
    return apiInvalidRequest();
  }
  const rawMatch = REPORT_RAW_PATH_PATTERN.exec(url.pathname);
  const evidenceMatch = REPORT_EVIDENCE_PATH_PATTERN.exec(url.pathname);
  if (rawMatch === null && evidenceMatch === null) {
    return apiError(404, "route-not-found", "API route not found");
  }
  const reportId = pathReportId((rawMatch ?? evidenceMatch)?.[1]);
  if (reportId === null) return apiInvalidRequest();
  return rawMatch === null
    ? reportEvidence(dependencies, reportId, identity)
    : rawReport(dependencies, reportId, identity);
}

async function rawReport(
  dependencies: ReportArchiveDependencies,
  reportId: number,
  identity: JWTPayload,
): Promise<Response> {
  let reference;
  try {
    reference = await dependencies.reports.findReportArchiveReference(
      dependencies.tenantId,
      reportId,
    );
  } catch {
    return apiInternalError();
  }
  if (reference === null) return reportResourceNotFound();
  if (
    (reference.reportType === "dmarc-failure" || reference.holdsFailureReport) &&
    accessAuthorizationFromPayload(identity)?.role !== "admin"
  ) {
    return apiError(403, "access-denied", "Access denied");
  }
  if (reference.rawDeletedAt != null) return reportRetentionExpired();
  let archived: Awaited<ReturnType<ArchiveBucket["get"]>>;
  try {
    archived = await dependencies.archive.get(reference.r2Key);
  } catch {
    return apiInternalError();
  }
  if (archived === null) return reportResourceNotFound();
  return new Response(archived.body, {
    status: 200,
    headers: {
      "cache-control": "no-store",
      "content-disposition": `attachment; filename="report-${String(reportId)}.bin"`,
      "content-type": "application/octet-stream",
      "x-content-type-options": "nosniff",
    },
  });
}

async function reportEvidence(
  dependencies: ReportArchiveDependencies,
  reportId: number,
  identity: JWTPayload,
): Promise<Response> {
  let reference;
  try {
    reference = await dependencies.reports.findReportArchiveReference(
      dependencies.tenantId,
      reportId,
    );
  } catch {
    return apiInternalError();
  }
  if (reference === null) return reportResourceNotFound();
  if (
    reference.reportType === "dmarc-failure" &&
    accessAuthorizationFromPayload(identity)?.role !== "admin"
  ) {
    return apiError(403, "access-denied", "Access denied");
  }
  let evidence;
  try {
    evidence = await dependencies.reports.findReportEvidence(dependencies.tenantId, reportId);
  } catch {
    return apiInternalError();
  }
  return evidence === null ? reportResourceNotFound() : apiSuccess({ evidence });
}

function pathReportId(value: string | undefined): number | null {
  if (value === undefined || !/^[1-9][0-9]*$/u.test(value)) return null;
  const reportId = Number(value);
  return Number.isSafeInteger(reportId) ? reportId : null;
}

function reportResourceNotFound(): Response {
  return apiError(404, "resource-not-found", "Report archive not found");
}

function reportRetentionExpired(): Response {
  return apiError(410, "retention-expired", "Retention expired for this window");
}

export async function handleReportImportRequest(
  request: Request,
  dependencies: ReportImportDependencies,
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
  if (request.method !== "POST") return apiMethodNotAllowed("POST");
  return new URL(request.url).pathname === REPORT_IMPORT_PATH
    ? importReport(request, dependencies)
    : new URL(request.url).pathname === REPORT_REPROCESS_PATH
      ? reprocessReport(request, dependencies)
      : apiError(404, "route-not-found", "API route not found");
}

async function importReport(
  request: Request,
  dependencies: ReportImportDependencies,
): Promise<Response> {
  const url = new URL(request.url);
  const domains = url.searchParams.getAll("policyDomain");
  if ([...url.searchParams.keys()].some((key) => key !== "policyDomain") || domains.length !== 1) {
    return apiInvalidRequest();
  }
  const extension = mediaTypes.get(mediaTypeOf(request.headers.get("content-type")));
  const policyDomain = normalizeDomain(domains[0] ?? "");
  const declaredLength = declaredBodyLength(request.headers.get("content-length"));
  if (
    extension === undefined ||
    policyDomain === null ||
    declaredLength === false ||
    (typeof declaredLength === "number" && declaredLength > dependencies.maxRawBytes) ||
    request.body === null
  ) {
    return apiInvalidRequest();
  }
  let row;
  try {
    row = await dependencies.domains.find(dependencies.tenantId, policyDomain);
  } catch {
    return apiInternalError();
  }
  if (row?.tenant_id !== dependencies.tenantId || row.is_active !== 1) {
    return apiInvalidRequest();
  }

  const bytes = await readRequestBytes(request, dependencies.maxRawBytes);
  if (bytes === null || (declaredLength !== undefined && bytes.byteLength !== declaredLength)) {
    return apiInvalidRequest();
  }
  const receivedAt = (dependencies.now?.() ?? new Date()).toISOString();
  const detectedFormat = detectReportType(bytes, extension);
  const envelopeTo = reportAddressFor(
    row.domain,
    row.ingest_mode as IngestMode,
    row.report_token,
    dependencies.reportingDomain,
  );
  let archived: ArchivedRaw;
  try {
    const archive = dependencies.archivePayload ?? archiveRaw;
    archived = await archive({
      bucket: dependencies.archive,
      raw: streamFrom(bytes),
      reportType: detectedFormat,
      receivedAt,
      extension,
      envelopeFrom: OPERATOR_UPLOAD_FROM,
      envelopeTo,
      messageId: null,
      rawSize: bytes.byteLength,
      ingestOrigin: "operator-upload",
      keyGenerator: dependencies.keyGenerator ?? createArchiveKeyGenerator(),
      ...(dependencies.fixedLengthStreamFactory === undefined
        ? {}
        : { fixedLengthStreamFactory: dependencies.fixedLengthStreamFactory }),
    });
  } catch {
    return apiInternalError();
  }
  const message: IngestMessage = {
    tenantId: dependencies.tenantId,
    r2Key: archived.r2Key,
    reportTypeHint: detectedFormat,
    envelopeFrom: OPERATOR_UPLOAD_FROM,
    envelopeTo,
    messageId: null,
    receivedAt,
    rawSize: bytes.byteLength,
    sha256: archived.sha256,
    ingestOrigin: "operator-upload",
  };
  let queued = true;
  let rejectedReason: string | null = null;
  try {
    await dependencies.queue.send(message);
  } catch {
    queued = false;
    rejectedReason = "The archived report could not be queued; reprocess it from the archive.";
  }
  return apiSuccess(
    {
      import: {
        source: "operator-upload",
        objectKey: archived.r2Key,
        detectedFormat,
        rawSize: bytes.byteLength,
        sha256: archived.sha256,
        queued,
        rejectedReason,
        selectedPolicyDomain: row.domain,
        parseStatus: queued ? "pending" : "not-queued",
        statusDetail: queued
          ? "Queued for parsing. Report type and policy domain are not yet known until parsing finishes."
          : rejectedReason,
      },
    },
    202,
  );
}

async function reprocessReport(
  request: Request,
  dependencies: ReportImportDependencies,
): Promise<Response> {
  const url = new URL(request.url);
  if ([...url.searchParams].length !== 0 || !isJson(request.headers.get("content-type"))) {
    return apiInvalidRequest();
  }
  const body = await readJsonBody(request, REPROCESS_BODY_LIMIT_BYTES);
  if (body instanceof Response) return body;
  if (body === null || Object.keys(body).length !== 1) {
    return apiInvalidRequest();
  }
  const reportId = body.reportId;
  if (typeof reportId !== "number" || !Number.isSafeInteger(reportId) || reportId < 1) {
    return apiInvalidRequest();
  }
  let reference;
  try {
    reference = await dependencies.reports.findReportArchiveReference(
      dependencies.tenantId,
      reportId,
    );
  } catch {
    return apiInternalError();
  }
  if (reference === null) return reportResourceNotFound();
  if (reference.rawDeletedAt != null) return reportRetentionExpired();
  const match = archiveKeyPattern.exec(reference.r2Key);
  const keyMatchesReportType =
    match !== null &&
    (match[1] === reference.reportType ||
      (match[1] === "unknown" && PARSED_REPORT_TYPES.has(reference.reportType)));
  if (!keyMatchesReportType) return apiInternalError();
  let metadata: Record<string, string> | undefined | null;
  try {
    metadata = await archiveMetadata(dependencies.archive, reference.r2Key);
    if (metadata === null) return reportResourceNotFound();
  } catch {
    return apiInternalError();
  }
  const message = ingestMessageFromMetadata(
    dependencies.tenantId,
    reference.r2Key,
    reference.reportType,
    metadata,
  );
  if (message === null) return apiInternalError();
  let queued = true;
  let rejectedReason: string | null = null;
  try {
    await dependencies.queue.send(message);
  } catch {
    queued = false;
    rejectedReason = "The archived report could not be queued; retry reprocess later.";
  }
  return apiSuccess(
    {
      import: {
        source: "archive-reprocess",
        objectKey: reference.r2Key,
        detectedFormat: message.reportTypeHint,
        rawSize: message.rawSize,
        sha256: message.sha256,
        queued,
        rejectedReason,
      },
    },
    202,
  );
}

async function archiveMetadata(archive: ReportArchiveBucket, key: string) {
  if (archive.head) {
    const object = await archive.head(key);
    return object === null ? null : object.customMetadata;
  }
  const object = await archive.get(key);
  if (object === null) return null;
  await object.body?.cancel?.().catch(() => undefined);
  return object.customMetadata;
}

/** Bounds concurrent archive metadata lookups under the Workers 6-connection cap. */
async function mapBounded<T, R>(
  values: readonly T[],
  concurrency: number,
  operation: (value: T) => Promise<R>,
): Promise<readonly R[]> {
  const output: R[] = Array<R>(values.length);
  let nextIndex = 0;
  async function worker(): Promise<void> {
    for (;;) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= values.length) return;
      const value = values[index];
      if (value === undefined) return;
      output[index] = await operation(value);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, () => worker()));
  return output;
}

/** Admin routes expose only the dead-letter summary, never the archive identity or envelope. */
export async function handleDeadLetters(
  request: Request,
  dependencies: ApiHandlerDependencies,
): Promise<Response> {
  const url = new URL(request.url);
  const match = /^\/api\/v1\/diagnostics\/dead-letters(?:\/([1-9]\d*)(\/replay)?)?$/u.exec(
    url.pathname,
  );
  if (!match) return apiInvalidRequest();
  const method = match[2] ? "POST" : "GET";
  if (request.method !== method) return apiMethodNotAllowed(method);
  const id = match[1] ? Number(match[1]) : null;
  const cursor = url.searchParams.get("before");
  const before = cursor === null ? null : Number(cursor);
  if (
    hasRequestBody(request) ||
    (id !== null && !Number.isSafeInteger(id)) ||
    url.searchParams.size !== (id === null && cursor !== null ? 1 : 0) ||
    (before !== null && (!Number.isSafeInteger(before) || before < 1))
  )
    return apiInvalidRequest();
  const {
    tenantId,
    reports: { deadLetters },
    reportImport,
  } = dependencies;
  if (!deadLetters || !reportImport) return apiInternalError();
  try {
    const rows = await deadLetters.read(tenantId, id, before);
    if (id !== null && !rows.length) return reportResourceNotFound();
    const pageRows = rows.slice(0, 20);
    const inspected = await mapBounded(pageRows, 4, async (row) => {
      const metadata = await archiveMetadata(reportImport.archive, row.r2_key);
      const message =
        metadata === null
          ? null
          : ingestMessageFromMetadata(tenantId, row.r2_key, row.report_type_hint, metadata);
      const valid =
        message !== null && message.sha256 === row.sha256 && message.receivedAt === row.received_at;
      return {
        message: valid ? message : null,
        summary: {
          id: row.id,
          failedAt: row.first_seen_at,
          errorCode: row.error_code,
          attempts: row.attempt_count,
          retained: metadata !== null,
          status: row.reprocess_status,
          canReplay: valid && row.reprocess_status === "pending",
        },
      };
    });
    if (id === null)
      return apiSuccess({
        deadLetters: inspected.map((item) => item.summary),
        next: rows.length > 20 ? rows[19]?.id : null,
      });
    const item = inspected[0];
    if (!item) return reportResourceNotFound();
    if (method === "GET") return apiSuccess({ deadLetter: item.summary });
    if (!item.summary.retained) return reportRetentionExpired();
    if (!item.message)
      return apiError(409, "invalid-request", "Archive metadata does not match the receipt.");
    const at = (dependencies.now?.() ?? new Date()).toISOString();
    if (!(await deadLetters.claim(tenantId, id, at)))
      return apiError(409, "invalid-request", "This item is no longer ready for replay.");
    try {
      await reportImport.queue.send(item.message);
    } catch {
      await deadLetters.release(tenantId, id, at);
      return apiInternalError();
    }
    return apiSuccess({ queued: true }, 202);
  } catch {
    return apiInternalError();
  }
}

function ingestMessageFromMetadata(
  tenantId: string,
  r2Key: string,
  reportTypeHint: ReportType,
  metadata: Record<string, string> | undefined,
): IngestMessage | null {
  const archived = decodeArchiveMetadata(metadata);
  if (archived === null) return null;
  return {
    tenantId,
    r2Key,
    reportTypeHint,
    ...archived,
  };
}

function detectReportType(bytes: Uint8Array, extension: ArchiveKeyInput["extension"]): ReportType {
  // This is a cheap upload hint. MIME and compressed containers are re-verified
  // by the queue consumer after the immutable archive write.
  if (extension === "eml" || extension === "gz" || extension === "zip") {
    return "unknown";
  }
  try {
    return disambiguateReport({ bytes }).reportType;
  } catch {
    return "unknown";
  }
}

function streamFrom(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

function normalizeDomain(value: string): string | null {
  const normalized = value.trim().toLowerCase().replace(/\.$/u, "");
  return normalized.length > 0 && normalized.length <= 253 && !/\s|\.\./u.test(normalized)
    ? normalized
    : null;
}

function declaredBodyLength(value: string | null): number | undefined | false {
  if (value === null) return undefined;
  if (!/^(?:0|[1-9][0-9]*)$/u.test(value)) return false;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : false;
}

function isJson(value: string | null): boolean {
  return mediaTypeOf(value) === "application/json";
}

function mediaTypeOf(value: string | null): string {
  return value?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}
