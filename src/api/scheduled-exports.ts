import {
  validateExportCadence,
  validateExportSchedule,
  validateExportScope,
} from "../features/exports/cadence";
import { createExportDownloadResponse } from "../features/exports/download";
import type { ScheduledExportRepository } from "../features/exports/persistence";
import {
  type ExportArtifactCursor,
  type ExportCadence,
  type ExportRun,
  type ExportRunCursor,
  type ExportSchedule,
  type ExportScope,
  isExportArtifactKind,
  type StoredExportArtifact,
} from "../features/exports/types";
import {
  type AccessEnvironment,
  type AccessVerificationOptions,
  authenticateAccessRequest,
} from "../security/access";
import { apiInternalError, apiInvalidRequest, apiMethodNotAllowed } from "./contract";
import {
  apiAccessErrorResponse,
  apiError,
  apiSuccess,
  apiValidationError,
  hasRequestBody,
} from "./http";
import { readJsonBody } from "./request-body";

export const SCHEDULED_EXPORTS_PATH = "/api/v1/scheduled-exports";
const SCHEDULE_PREFIX = `${SCHEDULED_EXPORTS_PATH}/`;
const ARTIFACTS_SEGMENT = "/artifacts/";
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
/** One domain name, a cadence, a date and a channel name: under 3 KB even as JSON escapes. */
const BODY_LIMIT_BYTES = 4 * 1024;
const DEFAULT_PAGE_LIMIT = 50;
const MAX_PAGE_LIMIT = 100;
const PAGE_QUERY_KEYS = new Set(["limit", "cursor"]);

interface ScheduleListCursor {
  readonly version: 1;
  readonly resource: "scheduled-export-schedules";
  readonly limit: number;
  readonly scheduleId: string;
}

interface ScheduleDetailCursor {
  readonly version: 1;
  readonly resource: "scheduled-export-detail";
  readonly limit: number;
  readonly scheduleId: string;
  readonly runs: ExportRunCursor | null;
  readonly artifacts: ExportArtifactCursor | null;
}

export type ScheduledExportsApiStore = Pick<
  ScheduledExportRepository,
  | "listSchedules"
  | "getSchedule"
  | "createSchedule"
  | "replaceSchedule"
  | "removeSchedule"
  | "listRuns"
  | "list"
  | "get"
>;

export interface ScheduledExportsApiDependencies {
  readonly accessEnvironment: AccessEnvironment;
  readonly accessVerification: AccessVerificationOptions;
  readonly tenantId: string;
  readonly exports?: ScheduledExportsApiStore;
  readonly id?: () => string;
  readonly now?: () => Date;
}

export function isScheduledExportsPath(pathname: string): boolean {
  return pathname === SCHEDULED_EXPORTS_PATH || pathname.startsWith(SCHEDULE_PREFIX);
}

export async function handleScheduledExportsRequest(
  request: Request,
  dependencies: ScheduledExportsApiDependencies,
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

  const tenantId = dependencies.tenantId.trim();
  const store = dependencies.exports;
  if (tenantId === "" || store === undefined) return configurationError();

  const url = new URL(request.url);
  if (!isScheduledExportsPath(url.pathname)) {
    return routeNotFound();
  }

  try {
    if (url.pathname === SCHEDULED_EXPORTS_PATH) {
      return await handleScheduleCollection(request, url, tenantId, store, dependencies);
    }

    const detail = parseScheduleDetailPath(url.pathname);
    if (detail === null) return apiInvalidRequest();
    if (detail.artifactId !== null) {
      if (request.method !== "GET") return apiMethodNotAllowed("GET");
      if (hasRequestBody(request) || hasQuery(url)) {
        return apiInvalidRequest();
      }
      const artifact = await store.get(tenantId, detail.artifactId);
      if (artifact?.scheduleId !== detail.scheduleId) {
        return resourceNotFound();
      }
      return createExportDownloadResponse(artifact);
    }

    if (request.method === "GET") {
      if (hasRequestBody(request)) return apiInvalidRequest();
      const page = detailPageFromUrl(url, detail.scheduleId);
      if (page === null) return apiInvalidRequest();
      const schedule = await findSchedule(store, tenantId, detail.scheduleId);
      if (schedule === null) return resourceNotFound();
      const cursor = page.cursor;
      const runRows =
        cursor?.runs === null
          ? []
          : await store.listRuns(tenantId, schedule.scheduleId, {
              limit: page.limit + 1,
              ...(cursor?.runs === undefined ? {} : { after: cursor.runs }),
            });
      const artifactRows =
        cursor?.artifacts === null
          ? []
          : await store.list?.(tenantId, schedule.scheduleId, undefined, {
              limit: page.limit + 1,
              ...(cursor?.artifacts === undefined ? {} : { after: cursor.artifacts }),
            });
      if (artifactRows === undefined) return configurationError();
      const runs = runRows.slice(0, page.limit);
      const artifacts = artifactRows.slice(0, page.limit);
      const nextRun = runRows.length > page.limit ? runCursor(runs[runs.length - 1]) : null;
      const nextArtifact =
        artifactRows.length > page.limit ? artifactCursor(artifacts[artifacts.length - 1]) : null;
      const nextCursor =
        nextRun === null && nextArtifact === null
          ? null
          : encodePageCursor({
              version: 1,
              resource: "scheduled-export-detail",
              limit: page.limit,
              scheduleId: schedule.scheduleId,
              runs: nextRun,
              artifacts: nextArtifact,
            });
      return apiSuccess({ schedule, runs, artifacts, nextCursor });
    }
    if (request.method === "PATCH") {
      if (hasQuery(url)) return apiInvalidRequest();
      const patch = await parseSchedulePatch(request);
      if (patch instanceof Response) return patch;
      if (patch === null) return apiInvalidRequest();
      const current = await findSchedule(store, tenantId, detail.scheduleId);
      if (current === null) return resourceNotFound();
      const replacement = mergeSchedule(current, patch);
      const updated = await store.replaceSchedule(tenantId, replacement);
      return updated === null ? resourceNotFound() : apiSuccess({ schedule: updated });
    }
    if (request.method === "DELETE") {
      if (hasRequestBody(request) || hasQuery(url)) return apiInvalidRequest();
      const removed = await store.removeSchedule(tenantId, detail.scheduleId);
      return removed ? apiSuccess({ scheduleId: detail.scheduleId }) : resourceNotFound();
    }
    return apiMethodNotAllowed("GET, PATCH, DELETE");
  } catch {
    return apiInternalError();
  }
}

async function handleScheduleCollection(
  request: Request,
  url: URL,
  tenantId: string,
  store: ScheduledExportsApiStore,
  dependencies: ScheduledExportsApiDependencies,
): Promise<Response> {
  if (request.method === "GET") {
    if (hasRequestBody(request)) return apiInvalidRequest();
    const page = schedulePageFromUrl(url);
    if (page === null) return apiInvalidRequest();
    const rows = await store.listSchedules(tenantId, {
      limit: page.limit + 1,
      ...(page.cursor === null ? {} : { after: page.cursor.scheduleId }),
    });
    const schedules = rows.slice(0, page.limit);
    const last = schedules[schedules.length - 1];
    const nextCursor =
      rows.length > page.limit && last !== undefined
        ? encodePageCursor({
            version: 1,
            resource: "scheduled-export-schedules",
            limit: page.limit,
            scheduleId: last.scheduleId,
          })
        : null;
    return apiSuccess({ schedules, nextCursor });
  }
  if (request.method !== "POST") return apiMethodNotAllowed("GET, POST");
  if (hasQuery(url)) return apiInvalidRequest();
  const input = await parseScheduleInput(request);
  if (input === null) return apiInvalidRequest();
  if (input instanceof Response) return input;
  const scheduleId = dependencies.id?.() ?? crypto.randomUUID();
  if (!isSafeId(scheduleId)) return configurationError();
  const createdAt = (dependencies.now?.() ?? new Date()).toISOString();
  let schedule: ExportSchedule;
  try {
    schedule = validateExportSchedule({
      ...input,
      scheduleId,
      tenantId,
      lastCompletedPeriodEnd: null,
    });
  } catch {
    // Scope, cadence and the other independent fields passed parsing. Only the
    // UTC anchor and its agreement with the cadence remain to be validated.
    return apiValidationError({
      anchorAt: "Choose a first reporting date and time that match the cadence.",
    });
  }
  return apiSuccess({ schedule: await store.createSchedule(tenantId, schedule, createdAt) }, 201);
}

interface ScheduleInput {
  readonly scope: ExportScope;
  readonly cadence: ExportCadence;
  readonly anchorAt: string;
  readonly enabled: boolean;
  readonly emailChannelId: string | null;
}

type SchedulePatch = Partial<ScheduleInput>;

async function parseScheduleInput(
  request: Request,
): Promise<(ScheduleInput & Pick<ExportSchedule, "outputFormat">) | Response | null> {
  const body = await parseJsonRecord(request);
  if (body === null || body instanceof Response) return body;
  const allowed = new Set([
    "scope",
    "cadence",
    "anchorAt",
    "enabled",
    "emailChannelId",
    "outputFormat",
  ]);
  if (
    Object.keys(body).some((key) => !allowed.has(key)) ||
    !("scope" in body) ||
    !("cadence" in body) ||
    !("anchorAt" in body)
  ) {
    return null;
  }
  const input = normalizedScheduleInput(body);
  if (input === null) return null;
  if (!("outputFormat" in body)) return input;
  if (!isExportArtifactKind(body.outputFormat)) {
    return apiValidationError({ outputFormat: "Choose an available format." });
  }
  return { ...input, outputFormat: body.outputFormat };
}

async function parseSchedulePatch(request: Request): Promise<SchedulePatch | Response | null> {
  const body = await parseJsonRecord(request);
  if (body === null || body instanceof Response) return body;
  const allowed = new Set(["scope", "cadence", "anchorAt", "enabled", "emailChannelId"]);
  const keys = Object.keys(body);
  if (keys.length === 0 || keys.some((key) => !allowed.has(key))) return null;
  const normalized = normalizedScheduleInput(body, true);
  if (normalized === null) return null;
  return normalized;
}

function normalizedScheduleInput(
  body: Record<string, unknown>,
  partial: true,
): SchedulePatch | null;
function normalizedScheduleInput(
  body: Record<string, unknown>,
  partial?: false,
): ScheduleInput | null;
function normalizedScheduleInput(
  body: Record<string, unknown>,
  partial = false,
): ScheduleInput | SchedulePatch | null {
  let scope: ExportScope | undefined;
  if ("scope" in body) {
    try {
      scope = validateExportScope(body.scope as ExportScope);
    } catch {
      return null;
    }
  } else if (!partial) {
    return null;
  }

  let cadence: ExportCadence | undefined;
  if ("cadence" in body) {
    try {
      cadence = validateExportCadence(body.cadence as ExportCadence);
    } catch {
      return null;
    }
  } else if (!partial) {
    return null;
  }

  if ("anchorAt" in body && typeof body.anchorAt !== "string") return null;
  if ("enabled" in body && typeof body.enabled !== "boolean") return null;
  if (
    "emailChannelId" in body &&
    body.emailChannelId !== null &&
    (typeof body.emailChannelId !== "string" ||
      !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(body.emailChannelId))
  ) {
    return null;
  }
  const value: SchedulePatch = {
    ...(scope === undefined ? {} : { scope }),
    ...(cadence === undefined ? {} : { cadence }),
    ...("anchorAt" in body ? { anchorAt: body.anchorAt as string } : {}),
    ...("enabled" in body ? { enabled: body.enabled as boolean } : {}),
    ...("emailChannelId" in body ? { emailChannelId: body.emailChannelId as string | null } : {}),
  };
  return partial
    ? value
    : value.scope === undefined || value.cadence === undefined || value.anchorAt === undefined
      ? null
      : {
          scope: value.scope,
          cadence: value.cadence,
          anchorAt: value.anchorAt,
          enabled: value.enabled ?? true,
          emailChannelId: value.emailChannelId ?? null,
        };
}

function mergeSchedule(current: ExportSchedule, patch: SchedulePatch): ExportSchedule {
  let candidate = {
    ...current,
    ...patch,
  };
  if (isTimeOnlyScheduleMove(current, patch) && current.lastCompletedPeriodEnd !== null) {
    candidate = {
      ...candidate,
      lastCompletedPeriodEnd: moveUtcTime(current.lastCompletedPeriodEnd, patch.cadence.atUtc),
    };
  }
  return validateExportSchedule(candidate);
}

function isTimeOnlyScheduleMove(
  current: ExportSchedule,
  patch: SchedulePatch,
): patch is SchedulePatch & Pick<ScheduleInput, "cadence" | "anchorAt"> {
  if (
    patch.cadence === undefined ||
    patch.anchorAt === undefined ||
    Object.keys(patch).some((key) => key !== "cadence" && key !== "anchorAt") ||
    patch.cadence.unit !== current.cadence.unit ||
    patch.cadence.interval !== current.cadence.interval ||
    patch.cadence.atUtc === current.cadence.atUtc ||
    patch.anchorAt.slice(0, 10) !== current.anchorAt.slice(0, 10)
  ) {
    return false;
  }
  if (patch.cadence.unit === "week") {
    return current.cadence.unit === "week" && patch.cadence.weekday === current.cadence.weekday;
  }
  if (patch.cadence.unit === "month") {
    return (
      current.cadence.unit === "month" && patch.cadence.dayOfMonth === current.cadence.dayOfMonth
    );
  }
  return current.cadence.unit === "day";
}

function moveUtcTime(instant: string, atUtc: string): string {
  const date = new Date(instant);
  const hour = Number(atUtc.slice(0, 2));
  const minute = Number(atUtc.slice(3, 5));
  date.setUTCHours(hour, minute, 0, 0);
  return date.toISOString();
}

async function parseJsonRecord(
  request: Request,
): Promise<Record<string, unknown> | Response | null> {
  if (
    !hasRequestBody(request) ||
    request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
      "application/json"
  ) {
    return null;
  }
  return readJsonBody(request, BODY_LIMIT_BYTES);
}

async function findSchedule(
  store: ScheduledExportsApiStore,
  tenantId: string,
  scheduleId: string,
): Promise<ExportSchedule | null> {
  const schedule = await store.getSchedule(tenantId, scheduleId);
  if (schedule !== null && schedule.tenantId !== tenantId) {
    throw new Error("scheduled export response crossed its tenant boundary");
  }
  return schedule;
}

function schedulePageFromUrl(url: URL): {
  readonly limit: number;
  readonly cursor: ScheduleListCursor | null;
} | null {
  const parsed = rawPageQuery(url);
  if (parsed === null) return null;
  const cursor = parsed.cursorValue === null ? null : decodeScheduleListCursor(parsed.cursorValue);
  if (parsed.cursorValue !== null && cursor === null) return null;
  const limit = parsed.explicitLimit ?? cursor?.limit ?? DEFAULT_PAGE_LIMIT;
  return cursor !== null && parsed.explicitLimit !== null && parsed.explicitLimit !== cursor.limit
    ? null
    : { limit, cursor };
}

function detailPageFromUrl(
  url: URL,
  scheduleId: string,
): {
  readonly limit: number;
  readonly cursor: ScheduleDetailCursor | null;
} | null {
  const parsed = rawPageQuery(url);
  if (parsed === null) return null;
  const cursor =
    parsed.cursorValue === null ? null : decodeScheduleDetailCursor(parsed.cursorValue);
  if (parsed.cursorValue !== null && cursor === null) return null;
  const limit = parsed.explicitLimit ?? cursor?.limit ?? DEFAULT_PAGE_LIMIT;
  return (cursor !== null && cursor.scheduleId !== scheduleId) ||
    (cursor !== null && parsed.explicitLimit !== null && parsed.explicitLimit !== cursor.limit)
    ? null
    : { limit, cursor };
}

function rawPageQuery(url: URL): {
  readonly explicitLimit: number | null;
  readonly cursorValue: string | null;
} | null {
  for (const key of url.searchParams.keys()) {
    if (!PAGE_QUERY_KEYS.has(key)) return null;
  }
  const limits = url.searchParams.getAll("limit");
  const cursors = url.searchParams.getAll("cursor");
  if (limits.length > 1 || cursors.length > 1) return null;
  const explicitLimit = limits.length === 0 ? null : pageLimit(limits[0] ?? "");
  if (limits.length === 1 && explicitLimit === null) return null;
  const cursorValue = cursors.length === 0 ? null : (cursors[0] ?? "");
  return { explicitLimit, cursorValue };
}

function pageLimit(value: string): number | null {
  if (!/^[1-9][0-9]*$/u.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed <= MAX_PAGE_LIMIT ? parsed : null;
}

function encodePageCursor(cursor: ScheduleListCursor | ScheduleDetailCursor): string {
  return btoa(JSON.stringify(cursor)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function decodedPageCursor(value: string): Record<string, unknown> | null {
  if (value === "" || value.length > 1024 || !/^[A-Za-z0-9_-]+$/u.test(value)) {
    return null;
  }
  try {
    const base64 = value.replaceAll("-", "+").replaceAll("_", "/");
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
    const parsed: unknown = JSON.parse(atob(padded));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function decodeScheduleListCursor(value: string): ScheduleListCursor | null {
  const cursor = decodedPageCursor(value);
  if (
    cursor?.version !== 1 ||
    cursor.resource !== "scheduled-export-schedules" ||
    !validCursorLimit(cursor.limit) ||
    typeof cursor.scheduleId !== "string" ||
    !isSafeId(cursor.scheduleId)
  ) {
    return null;
  }
  return {
    version: 1,
    resource: "scheduled-export-schedules",
    limit: cursor.limit,
    scheduleId: cursor.scheduleId,
  };
}

function decodeScheduleDetailCursor(value: string): ScheduleDetailCursor | null {
  const cursor = decodedPageCursor(value);
  if (
    cursor?.version !== 1 ||
    cursor.resource !== "scheduled-export-detail" ||
    !validCursorLimit(cursor.limit) ||
    typeof cursor.scheduleId !== "string" ||
    !isSafeId(cursor.scheduleId) ||
    !validRunCursor(cursor.runs) ||
    !validArtifactCursor(cursor.artifacts)
  ) {
    return null;
  }
  return {
    version: 1,
    resource: "scheduled-export-detail",
    limit: cursor.limit,
    scheduleId: cursor.scheduleId,
    runs: cursor.runs,
    artifacts: cursor.artifacts,
  };
}

function validCursorLimit(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 1 && Number(value) <= MAX_PAGE_LIMIT;
}

function validRunCursor(value: unknown): value is ExportRunCursor | null {
  return (
    value === null ||
    (isRecord(value) &&
      typeof value.periodEnd === "string" &&
      canonicalInstant(value.periodEnd) &&
      typeof value.periodKey === "string" &&
      validPeriodCursorKey(value.periodKey, value.periodEnd))
  );
}

function validPeriodCursorKey(value: string, periodEnd: string): boolean {
  if (value.length > 128) return false;
  const [start, end, extra] = value.split("/");
  return (
    extra === undefined &&
    start !== undefined &&
    end !== undefined &&
    canonicalInstant(start) &&
    canonicalInstant(end) &&
    end === periodEnd
  );
}

function validArtifactCursor(value: unknown): value is ExportArtifactCursor | null {
  return (
    value === null ||
    (isRecord(value) &&
      typeof value.createdAt === "string" &&
      canonicalInstant(value.createdAt) &&
      typeof value.artifactId === "string" &&
      isSafeId(value.artifactId))
  );
}

function canonicalInstant(value: string): boolean {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
}

function runCursor(run: ExportRun | undefined): ExportRunCursor | null {
  return run === undefined ? null : { periodEnd: run.periodEnd, periodKey: run.periodKey };
}

function artifactCursor(artifact: StoredExportArtifact | undefined): ExportArtifactCursor | null {
  return artifact === undefined
    ? null
    : { createdAt: artifact.createdAt, artifactId: artifact.artifactId };
}

function parseScheduleDetailPath(pathname: string): {
  readonly scheduleId: string;
  readonly artifactId: string | null;
} | null {
  if (!pathname.startsWith(SCHEDULE_PREFIX)) return null;
  const remainder = pathname.slice(SCHEDULE_PREFIX.length);
  const artifactIndex = remainder.indexOf(ARTIFACTS_SEGMENT);
  const schedulePart = artifactIndex < 0 ? remainder : remainder.slice(0, artifactIndex);
  const artifactPart =
    artifactIndex < 0 ? null : remainder.slice(artifactIndex + ARTIFACTS_SEGMENT.length);
  const scheduleId = decodeSafeId(schedulePart);
  const artifactId = artifactPart === null ? null : decodeSafeId(artifactPart);
  return scheduleId === null || (artifactPart !== null && artifactId === null)
    ? null
    : { scheduleId, artifactId };
}

function decodeSafeId(value: string): string | null {
  if (value === "") return null;
  try {
    const decoded = decodeURIComponent(value);
    return decoded.includes("/") || !isSafeId(decoded) ? null : decoded;
  } catch {
    return null;
  }
}

function isSafeId(value: string): boolean {
  return SAFE_ID.test(value);
}

function hasQuery(url: URL): boolean {
  return [...url.searchParams].length !== 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resourceNotFound(): Response {
  return apiError(404, "resource-not-found", "Scheduled export not found");
}

function routeNotFound(): Response {
  return apiError(404, "route-not-found", "API route not found");
}

function configurationError(): Response {
  return apiError(500, "configuration-error", "Internal configuration error");
}
