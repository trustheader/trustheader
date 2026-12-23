import type { JWTPayload } from "jose";

import type { ReportEvidenceRepository } from "../features/reports/models";
import {
  authenticateAccessRequest,
  type AccessEnvironment,
  type AccessVerificationOptions,
} from "../security/access";
import type { IngestMessage } from "../shared/types";
import type { ReportType } from "../shared/types";
import { decodeArchiveMetadata, type ArchiveBucket } from "../storage/archive";
import { apiInternalError, apiInvalidRequest } from "./contract";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "./http";
import { readJsonBody } from "./request-body";

export const REPORT_AUTHENTICITY_OVERRIDE_PATH_PATTERN =
  /^\/api\/v1\/reports\/([^/]+)\/authenticity-override$/u;

/** One reason of up to 1,000 characters, which take 6 KB when each is sent as a JSON escape. */
const BODY_LIMIT_BYTES = 8 * 1024;

export interface ReportAuthenticityOverrideMutation {
  readonly tenantId: string;
  readonly reportId: number;
  readonly overrideId: string;
  readonly decision: "include" | "exclude" | "clear";
  readonly reason: string;
  readonly actor: string;
  readonly at: string;
}

export type ReportAuthenticityOverrideMutationResult =
  | { readonly status: "not-found" | "unavailable" | "conflict" }
  | {
      readonly status: "applied";
      readonly replayReference: {
        readonly tenantId: string;
        readonly r2Key: string;
        readonly reportType: ReportType;
      } | null;
    };

export interface ReportAuthenticityOverrideStore {
  apply(
    mutation: ReportAuthenticityOverrideMutation,
  ): Promise<ReportAuthenticityOverrideMutationResult>;
}

export interface ReportAuthenticityDependencies {
  readonly accessEnvironment: AccessEnvironment;
  readonly accessVerification: AccessVerificationOptions;
  readonly tenantId: string;
  readonly overrides: ReportAuthenticityOverrideStore;
  readonly evidence: ReportEvidenceRepository;
  readonly enqueueReplay: (reference: {
    readonly tenantId: string;
    readonly r2Key: string;
    readonly reportType: ReportType;
  }) => Promise<unknown>;
  readonly now?: () => Date;
  readonly idGenerator?: () => string;
}

export async function handleReportAuthenticityRequest(
  request: Request,
  dependencies: ReportAuthenticityDependencies,
): Promise<Response> {
  let payload: JWTPayload;
  try {
    payload = await authenticateAccessRequest(
      request,
      dependencies.accessEnvironment,
      dependencies.accessVerification,
    );
  } catch (error: unknown) {
    return apiAccessErrorResponse(error);
  }
  const actor = accessIdentity(payload);
  const tenantId = dependencies.tenantId.trim();
  if (actor === null || tenantId === "") return apiInvalidRequest("Request is invalid");
  const url = new URL(request.url);
  const match = REPORT_AUTHENTICITY_OVERRIDE_PATH_PATTERN.exec(url.pathname);
  const reportId = pathReportId(match?.[1]);
  if (
    reportId === null ||
    [...url.searchParams].length !== 0 ||
    (request.method !== "PUT" && request.method !== "DELETE")
  ) {
    return request.method === "PUT" || request.method === "DELETE"
      ? apiInvalidRequest("Request is invalid")
      : apiError(405, "method-not-allowed", "Method not allowed", {
          allow: "PUT, DELETE",
        });
  }

  const decision = await decisionFromRequest(request);
  if (decision instanceof Response) return decision;
  if (decision === null) return apiInvalidRequest("Request is invalid");
  const now = dependencies.now?.() ?? new Date();
  if (!Number.isFinite(now.getTime())) return apiInternalError();
  const at = now.toISOString();
  let result: ReportAuthenticityOverrideMutationResult;
  try {
    result = await dependencies.overrides.apply({
      tenantId,
      reportId,
      overrideId: dependencies.idGenerator?.() ?? crypto.randomUUID(),
      decision: decision.decision,
      reason: decision.reason,
      actor,
      at,
    });
  } catch {
    return apiInternalError();
  }
  switch (result.status) {
    case "not-found":
      return apiError(404, "resource-not-found", "Report not found");
    case "unavailable":
      return apiInvalidRequest("Request is invalid");
    case "conflict":
      return apiError(409, "invalid-request", "Report disposition changed; retry the override");
    case "applied":
      if (result.replayReference !== null) {
        try {
          await dependencies.enqueueReplay(result.replayReference);
        } catch {
          // The pending outbox row is already durable. A later retry can enqueue it.
        }
      }
      break;
  }
  try {
    const evidence = await dependencies.evidence.findReportEvidence(tenantId, reportId);
    return evidence === null ? apiInternalError() : apiSuccess({ evidence });
  } catch {
    return apiInternalError();
  }
}

export function createArchivedReplayEnqueuer(options: {
  readonly archive: ArchiveBucket;
  readonly queue: { send(message: IngestMessage): Promise<unknown> };
}): ReportAuthenticityDependencies["enqueueReplay"] {
  return async (reference): Promise<unknown> => {
    const archived = await options.archive.get(reference.r2Key);
    const metadata = decodeArchiveMetadata(archived?.customMetadata);
    if (archived === null || metadata === null) {
      throw new Error("Archived replay metadata is unavailable.");
    }
    return options.queue.send({
      tenantId: reference.tenantId,
      r2Key: reference.r2Key,
      reportTypeHint: reference.reportType,
      ...metadata,
    });
  };
}

async function decisionFromRequest(request: Request): Promise<
  | {
      decision: "include" | "exclude" | "clear";
      reason: string;
    }
  | Response
  | null
> {
  if (request.method === "DELETE") {
    return !hasRequestBody(request)
      ? {
          decision: "clear",
          reason: "Operator cleared the active authenticity override.",
        }
      : null;
  }
  if (request.headers.get("content-type")?.toLowerCase().startsWith("application/json") !== true) {
    return null;
  }
  const record = await readJsonBody(request, BODY_LIMIT_BYTES);
  if (record === null || record instanceof Response) return record;
  if (Object.keys(record).sort().join(",") !== "decision,reason") return null;
  const reason = typeof record.reason === "string" ? record.reason.trim() : "";
  if (
    (record.decision !== "include" && record.decision !== "exclude") ||
    reason === "" ||
    reason.length > 1000
  ) {
    return null;
  }
  return { decision: record.decision, reason };
}

function accessIdentity(payload: JWTPayload): string | null {
  for (const key of ["email", "common_name", "sub"]) {
    const value = payload[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return null;
}

function pathReportId(value: string | undefined): number | null {
  if (value === undefined || !/^[1-9][0-9]*$/u.test(value)) return null;
  const reportId = Number(value);
  return Number.isSafeInteger(reportId) ? reportId : null;
}
