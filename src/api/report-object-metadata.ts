import type { ReportsFeatureRepository } from "../features/reports/models";
import {
  type AccessEnvironment,
  type AccessVerificationOptions,
  authenticateAccessRequest,
} from "../security/access";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "./http";

export const REPORT_OBJECT_METADATA_PATH_PATTERN =
  /^\/api\/v1\/reports\/([^/]+)\/object-metadata$/u;

export interface ReportObjectMetadataBucket {
  head(key: string): Promise<ReportObjectMetadata | null>;
}

export interface ReportObjectMetadata {
  readonly size: number;
  readonly httpMetadata?: { readonly contentType?: string };
  readonly customMetadata?: Record<string, string>;
}

export interface ReportObjectMetadataDependencies {
  readonly accessEnvironment: AccessEnvironment;
  readonly accessVerification: AccessVerificationOptions;
  readonly tenantId: string;
  readonly reports: Pick<ReportsFeatureRepository, "findReportArchiveReference">;
  readonly archive: ReportObjectMetadataBucket;
}

const OPERATOR_UPLOAD_FROM = "operator-upload@invalid";

export async function handleReportObjectMetadataRequest(
  request: Request,
  dependencies: ReportObjectMetadataDependencies,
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
  if (request.method !== "GET") {
    return apiError(405, "method-not-allowed", "Method not allowed", { allow: "GET" });
  }
  const url = new URL(request.url);
  if ([...url.searchParams].length !== 0 || hasRequestBody(request)) {
    return invalidRequest();
  }
  const match = REPORT_OBJECT_METADATA_PATH_PATTERN.exec(url.pathname);
  if (match === null) return apiError(404, "route-not-found", "API route not found");
  const reportId = pathReportId(match[1]);
  if (reportId === null) return invalidRequest();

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

  let object;
  try {
    object = await dependencies.archive.head(reference.r2Key);
  } catch {
    return internalError();
  }
  if (object === null) return reportResourceNotFound();

  const envelopeFrom = object.customMetadata?.["envelope-from"]?.trim() ?? "";
  const envelopeTo = object.customMetadata?.["envelope-to"]?.trim() ?? "";

  return apiSuccess({
    metadata: {
      size: object.size,
      checksum: object.customMetadata?.sha256 ?? null,
      contentType: object.httpMetadata?.contentType ?? null,
      customMetadata: {
        envelopeFrom: {
          present: envelopeFrom !== "",
          operatorUploadSentinel: envelopeFrom === OPERATOR_UPLOAD_FROM,
        },
        envelopeTo: { present: envelopeTo !== "" },
      },
    },
  });
}

function pathReportId(value: string | undefined): number | null {
  if (value === undefined || !/^[1-9][0-9]*$/u.test(value)) return null;
  const reportId = Number(value);
  return Number.isSafeInteger(reportId) ? reportId : null;
}

function invalidRequest(): Response {
  return apiError(400, "invalid-request", "Invalid report metadata request");
}

function reportResourceNotFound(): Response {
  return apiError(404, "resource-not-found", "Report archive not found");
}

function internalError(): Response {
  return apiError(500, "internal-error", "Unable to retrieve report archive metadata");
}
