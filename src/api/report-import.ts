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
import { apiAccessErrorResponse, apiError, apiSuccess } from "./http";

export const REPORT_IMPORT_PATH = "/api/v1/reports/import";
export const REPORT_REPROCESS_PATH = "/api/v1/reports/reprocess";
export const REPORT_RAW_PATH_PATTERN = /^\/api\/v1\/reports\/([^/]+)\/raw$/u;
export const REPORT_EVIDENCE_PATH_PATTERN = /^\/api\/v1\/reports\/([^/]+)\/evidence$/u;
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
    return invalidRequest();
  }
  const rawMatch = REPORT_RAW_PATH_PATTERN.exec(url.pathname);
  const evidenceMatch = REPORT_EVIDENCE_PATH_PATTERN.exec(url.pathname);
  if (rawMatch === null && evidenceMatch === null) {
    return apiError(404, "route-not-found", "API route not found");
  }
  const reportId = pathReportId((rawMatch ?? evidenceMatch)?.[1]);
  if (reportId === null) return invalidRequest();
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
    return internalError();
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
    return internalError();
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
    return internalError();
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
    return internalError();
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
  if (request.method !== "POST") return methodNotAllowed();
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
    return invalidRequest();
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
    return invalidRequest();
  }
  let row;
  try {
    row = await dependencies.domains.find(dependencies.tenantId, policyDomain);
  } catch {
    return internalError();
  }
  if (row?.tenant_id !== dependencies.tenantId || row.is_active !== 1) {
    return invalidRequest();
  }

  let bytes: Uint8Array;
  try {
    bytes = await readBounded(request.body as ReadableStream<Uint8Array>, dependencies.maxRawBytes);
  } catch {
    return invalidRequest();
  }
  if (declaredLength !== undefined && bytes.byteLength !== declaredLength) {
    return invalidRequest();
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
    return internalError();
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
    return invalidRequest();
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return invalidRequest();
  }
  if (!isRecord(body) || Object.keys(body).length !== 1) {
    return invalidRequest();
  }
  const reportId = body.reportId;
  if (typeof reportId !== "number" || !Number.isSafeInteger(reportId) || reportId < 1) {
    return invalidRequest();
  }
  let reference;
  try {
    reference = await dependencies.reports.findReportArchiveReference(
      dependencies.tenantId,
      reportId,
    );
  } catch {
    return internalError();
  }
  if (reference === null) return reportResourceNotFound();
  if (reference.rawDeletedAt != null) return reportRetentionExpired();
  const match = archiveKeyPattern.exec(reference.r2Key);
  const keyMatchesReportType =
    match !== null &&
    (match[1] === reference.reportType ||
      (match[1] === "unknown" && PARSED_REPORT_TYPES.has(reference.reportType)));
  if (!keyMatchesReportType) return internalError();
  let metadata: Record<string, string> | undefined;
  try {
    if (typeof dependencies.archive.head === "function") {
      const headed = await dependencies.archive.head(reference.r2Key);
      if (headed === null) return reportResourceNotFound();
      metadata = headed.customMetadata;
    } else {
      const archived = await dependencies.archive.get(reference.r2Key);
      if (archived === null) return reportResourceNotFound();
      metadata = archived.customMetadata;
      await archived.body?.cancel?.().catch(() => undefined);
    }
  } catch {
    return internalError();
  }
  const message = ingestMessageFromMetadata(
    dependencies.tenantId,
    reference.r2Key,
    reference.reportType,
    metadata,
  );
  if (message === null) return internalError();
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

async function readBounded(
  stream: ReadableStream<Uint8Array>,
  maximum: number,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = stream.getReader();
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > maximum) throw new Error("request body exceeds the ingest ceiling");
      chunks.push(new Uint8Array(next.value));
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function methodNotAllowed(): Response {
  return apiError(405, "method-not-allowed", "Method not allowed", {
    allow: "POST",
  });
}

function invalidRequest(): Response {
  return apiError(400, "invalid-request", "Request input is invalid");
}

function internalError(): Response {
  return apiError(500, "internal-error", "Internal server error");
}
