import type {
  InboundApprovedCaptureHeader,
  InboundCaptureRequest,
  InboundCopyClassification,
  InboundHeaderStructure,
} from "./types";
import { INBOUND_CAPTURE_OTHER_HEADER } from "./types";

export const MAX_CAPTURE_WINDOW_MS = 60 * 60 * 1000;
export const MAX_CAPTURE_STRUCTURE_BYTES = 4 * 1024;
export const MAX_CAPTURE_HEADER_NAMES = 96;
export const MAX_CAPTURE_APPROVED_HEADERS = 32;

const approvedHeaders = new Set<InboundApprovedCaptureHeader>([
  "authentication-results",
  "received-spf",
  "arc-authentication-results",
  "arc-seal",
  "list-id",
]);
const storedHeaderNames = new Set<string>([...approvedHeaders, INBOUND_CAPTURE_OTHER_HEADER]);

export interface InboundCaptureMode {
  readonly expiresAt: string;
}

/**
 * The value is deliberately narrow and contains no recipient or message data:
 * tenant=<tenant-id>;issued=<RFC3339 UTC instant>;expires=<RFC3339 UTC instant>.
 * It is inactive on every
 * malformed, expired, cross-tenant, or overlong value.
 */
export function readInboundCaptureMode(
  value: string | undefined,
  tenantId: string,
  now: Date,
): InboundCaptureMode | null {
  if (value === undefined || value.length > 256) return null;
  const match = /^tenant=([a-z0-9][a-z0-9_-]{0,63});issued=(.+);expires=(.+)$/u.exec(value);
  if (match?.[1] !== tenantId || match[2] === undefined || match[3] === undefined) return null;
  const timestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u;
  if (!timestampPattern.test(match[2]) || !timestampPattern.test(match[3])) return null;
  const issuedAt = new Date(match[2]);
  const expiresAt = new Date(match[3]);
  if (Number.isNaN(issuedAt.getTime()) || Number.isNaN(expiresAt.getTime())) return null;
  const duration = expiresAt.getTime() - issuedAt.getTime();
  if (
    duration <= 0 ||
    duration > MAX_CAPTURE_WINDOW_MS ||
    now.getTime() < issuedAt.getTime() ||
    now.getTime() >= expiresAt.getTime()
  ) {
    return null;
  }
  return { expiresAt: expiresAt.toISOString() };
}

export function buildInboundCaptureRequest(
  mode: InboundCaptureMode | null,
  structure: InboundHeaderStructure | undefined,
  classification: InboundCopyClassification,
): InboundCaptureRequest | undefined {
  if (
    mode === null ||
    structure === undefined ||
    (classification !== "journal-wrapper" && classification !== "dual-delivery")
  ) {
    return undefined;
  }
  const selectedHeaderBoundary = classification === "journal-wrapper" ? "embedded" : "outer";
  const selectedHeaderNames =
    selectedHeaderBoundary === "embedded"
      ? structure.embeddedHeaderNames
      : structure.outerHeaderNames;
  if (selectedHeaderNames === null) return undefined;
  const approvedHeaderOrder = selectedHeaderNames.filter(
    (name): name is InboundApprovedCaptureHeader =>
      approvedHeaders.has(name as InboundApprovedCaptureHeader),
  );
  const capture: InboundCaptureRequest = {
    expiresAt: mode.expiresAt,
    structure: {
      ...structure,
      selectedHeaderBoundary,
      approvedHeaderOrder: approvedHeaderOrder.slice(0, MAX_CAPTURE_APPROVED_HEADERS),
    },
  };
  if (captureStructureByteLength(capture.structure) > MAX_CAPTURE_STRUCTURE_BYTES) return undefined;
  assertInboundCaptureRequest(capture);
  return capture;
}

export interface InboundCaptureDatabase {
  prepare(query: string): D1PreparedStatement;
}

export function createD1InboundCaptureStore(database: InboundCaptureDatabase) {
  return {
    async save(
      tenantId: string,
      capturedAt: string,
      capture: InboundCaptureRequest,
    ): Promise<void> {
      assertInboundCaptureRequest(capture);
      const captured = requiredTimestamp(capturedAt);
      const expires = requiredTimestamp(capture.expiresAt);
      const duration = Date.parse(expires) - Date.parse(captured);
      if (duration <= 0 || duration > MAX_CAPTURE_WINDOW_MS) {
        throw new Error("inbound-capture-expiry-invalid");
      }
      // A delayed at-least-once queue delivery must not extend the operator's
      // capture window. Its normal evidence write has already succeeded.
      if (Date.parse(expires) <= Date.now()) return;
      const structureJson = JSON.stringify(capture.structure);
      await database
        .prepare(`INSERT INTO inbound_capture (
          tenant_id, captured_at, expires_at, structure_json
        ) VALUES (?, ?, ?, ?)
        ON CONFLICT (tenant_id, captured_at, structure_json) DO NOTHING`)
        .bind(tenantId, captured, expires, structureJson)
        .run();
    },
    async deleteExpired(now: Date, limit = 32): Promise<number> {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 32) {
        throw new Error("inbound-capture-cleanup-limit-invalid");
      }
      const result = await database
        .prepare(`DELETE FROM inbound_capture
          WHERE id IN (
            SELECT id FROM inbound_capture
             WHERE expires_at <= ?
             ORDER BY expires_at ASC, id ASC
             LIMIT ?
          )`)
        .bind(now.toISOString(), limit)
        .run();
      return result.meta.changes ?? 0;
    },
  };
}

export function assertInboundCaptureRequest(
  value: unknown,
): asserts value is InboundCaptureRequest {
  if (!isRecord(value) || typeof value.expiresAt !== "string" || !isRecord(value.structure)) {
    throw new Error("inbound-capture-invalid");
  }
  requiredTimestamp(value.expiresAt);
  const structure = value.structure;
  if (
    !stringArray(structure.outerHeaderNames) ||
    !(structure.embeddedHeaderNames === null || stringArray(structure.embeddedHeaderNames)) ||
    (structure.wrapper !== "direct" && structure.wrapper !== "multipart-message-rfc822") ||
    (structure.selectedHeaderBoundary !== "outer" &&
      structure.selectedHeaderBoundary !== "embedded") ||
    !Array.isArray(structure.approvedHeaderOrder) ||
    structure.approvedHeaderOrder.length > MAX_CAPTURE_APPROVED_HEADERS ||
    !structure.approvedHeaderOrder.every((name) =>
      approvedHeaders.has(name as InboundApprovedCaptureHeader),
    )
  ) {
    throw new Error("inbound-capture-invalid");
  }
  if (captureStructureByteLength(structure) > MAX_CAPTURE_STRUCTURE_BYTES) {
    throw new Error("inbound-capture-byte-limit-exceeded");
  }
  if (
    (structure.wrapper === "direct" && structure.selectedHeaderBoundary !== "outer") ||
    (structure.wrapper === "multipart-message-rfc822" &&
      (structure.selectedHeaderBoundary !== "embedded" || structure.embeddedHeaderNames === null))
  ) {
    throw new Error("inbound-capture-boundary-invalid");
  }
  const selectedHeaderNames =
    structure.selectedHeaderBoundary === "embedded"
      ? structure.embeddedHeaderNames
      : structure.outerHeaderNames;
  if (
    selectedHeaderNames === null ||
    !sameSequence(
      structure.approvedHeaderOrder,
      selectedHeaderNames
        .filter((name) => approvedHeaders.has(name as InboundApprovedCaptureHeader))
        .slice(0, MAX_CAPTURE_APPROVED_HEADERS),
    )
  ) {
    throw new Error("inbound-capture-approved-header-order-invalid");
  }
}

function stringArray(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.length <= MAX_CAPTURE_HEADER_NAMES &&
    value.every((item) => typeof item === "string" && storedHeaderNames.has(item))
  );
}

function requiredTimestamp(value: unknown): string {
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) {
    throw new Error("inbound-capture-timestamp-invalid");
  }
  return new Date(value).toISOString();
}

function sameSequence(left: readonly unknown[], right: readonly unknown[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function captureStructureByteLength(structure: unknown): number {
  return new TextEncoder().encode(JSON.stringify(structure)).byteLength;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
