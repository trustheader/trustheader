import {
  type InboundCaptureWindowCommand,
  type InboundCaptureWindowDatabase,
  persistCaptureWhenWindowIsCurrent,
} from "../../features/inbound/capture-window";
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
export const MAX_CAPTURE_CLEANUP_BATCH = 2048;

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

export type InboundCaptureRequestDecision =
  | { readonly outcome: "capture-present"; readonly request: InboundCaptureRequest }
  | {
      readonly outcome:
        | "capture-request-rejected"
        | "approved-header-cardinality-exceeded"
        | "capture-structure-bytes-exceeded";
      readonly request: undefined;
    };

export function buildInboundCaptureRequest(
  mode: InboundCaptureMode | null,
  structure: InboundHeaderStructure | undefined,
  classification: InboundCopyClassification,
): InboundCaptureRequest | undefined {
  return buildInboundCaptureRequestDecision(mode, structure, classification).request;
}

export function buildInboundCaptureRequestDecision(
  mode: InboundCaptureMode | null,
  structure: InboundHeaderStructure | undefined,
  classification: InboundCopyClassification,
): InboundCaptureRequestDecision {
  if (
    mode === null ||
    structure === undefined ||
    (classification !== "journal-wrapper" && classification !== "dual-delivery")
  ) {
    return { outcome: "capture-request-rejected", request: undefined };
  }
  const selectedHeaderBoundary = classification === "journal-wrapper" ? "embedded" : "outer";
  const selectedHeaderNames =
    selectedHeaderBoundary === "embedded"
      ? structure.embeddedHeaderNames
      : structure.outerHeaderNames;
  if (selectedHeaderNames === null)
    return { outcome: "capture-request-rejected", request: undefined };
  const approvedHeaderOrder = selectedHeaderNames.filter(
    (name): name is InboundApprovedCaptureHeader =>
      approvedHeaders.has(name as InboundApprovedCaptureHeader),
  );
  if (approvedHeaderOrder.length > MAX_CAPTURE_APPROVED_HEADERS) {
    return { outcome: "approved-header-cardinality-exceeded", request: undefined };
  }
  const capture: InboundCaptureRequest = {
    expiresAt: mode.expiresAt,
    structure: {
      ...structure,
      selectedHeaderBoundary,
      approvedHeaderOrder,
    },
  };
  if (captureStructureByteLength(capture.structure) > MAX_CAPTURE_STRUCTURE_BYTES) {
    return { outcome: "capture-structure-bytes-exceeded", request: undefined };
  }
  assertInboundCaptureRequest(capture);
  return { outcome: "capture-present", request: capture };
}

export interface InboundCaptureDatabase {
  prepare(query: string): D1PreparedStatement;
}

export interface InboundCaptureStore {
  save(tenantId: string, capturedAt: string, capture: InboundCaptureRequest): Promise<void>;
  deleteForTeardown(tenantId: string, limit?: number): Promise<number>;
}

export const MAX_CAPTURE_CLOCK_SKEW_MS = 5_000;

export function createD1InboundCaptureStore(database: InboundCaptureDatabase): InboundCaptureStore {
  return {
    async save(
      tenantId: string,
      capturedAt: string,
      capture: InboundCaptureRequest,
    ): Promise<void> {
      assertInboundCaptureRequest(capture);
      const captured = requiredTimestamp(capturedAt);
      const expires = requiredTimestamp(capture.expiresAt);
      if (Date.parse(captured) > Date.now() + MAX_CAPTURE_CLOCK_SKEW_MS) {
        throw new Error("inbound-capture-timestamp-future");
      }
      const duration = Date.parse(expires) - Date.parse(captured);
      if (duration <= 0 || duration > MAX_CAPTURE_WINDOW_MS) {
        throw new Error("inbound-capture-expiry-invalid");
      }
      // The D1 predicate is the persistence authority. It independently binds
      // this delayed queue delivery to the active stored window at SQL time.
      const inserted = await persistCaptureWhenWindowIsCurrent(captureWindowDatabase(database), {
        tenantId,
        capturedAt: captured,
        capture: { ...capture, expiresAt: expires },
      });
      if (!inserted) {
        // The atomic predicate reports zero changes for both a predicate miss and
        // an idempotent duplicate. A follow-up cause lookup would be racy.
        console.log(
          JSON.stringify({
            event: "inbound-capture-storage-outcome",
            outcome: "not-inserted",
          }),
        );
        return;
      }
      // A positive change proves that this call inserted a new row.
      console.log(
        JSON.stringify({ event: "inbound-capture-storage-outcome", outcome: "insert-completed" }),
      );
    },
    async deleteForTeardown(tenantId: string, limit = MAX_CAPTURE_CLEANUP_BATCH): Promise<number> {
      assertCleanupLimit(limit);
      const scopedTenantId = requiredTenantId(tenantId);
      const result = await database
        .prepare(`DELETE FROM inbound_capture
          WHERE id IN (
            SELECT id FROM inbound_capture
             WHERE tenant_id = ?
             ORDER BY captured_at ASC, id ASC
             LIMIT ?
          )`)
        .bind(scopedTenantId, limit)
        .run();
      return result.meta.changes ?? 0;
    },
  };
}

function captureWindowDatabase(database: InboundCaptureDatabase): InboundCaptureWindowDatabase {
  return {
    async first<T>(command: InboundCaptureWindowCommand) {
      return (await database
        .prepare(command.sql)
        .bind(...command.params)
        .first()) as T | null;
    },
    async run(command) {
      const result = await database
        .prepare(command.sql)
        .bind(...command.params)
        .run();
      return { changes: result.meta.changes ?? 0 };
    },
    async batch() {
      throw new Error("inbound capture window batch is unavailable");
    },
  };
}

async function deleteExpired(
  database: InboundCaptureDatabase,
  now: Date,
  limit = MAX_CAPTURE_CLEANUP_BATCH,
): Promise<number> {
  assertCleanupLimit(limit);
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
}

/** Invoked by the existing retained-reconciliation maintenance trigger. */
export async function expireInboundCaptureRecords(
  database: InboundCaptureDatabase,
  now = new Date(),
): Promise<number> {
  return deleteExpired(database, now);
}

/**
 * Root-only operational hook for immediate teardown.
 * @public
 */
export async function teardownInboundCaptureRecords(
  database: InboundCaptureDatabase,
  tenantId: string,
  limit = MAX_CAPTURE_CLEANUP_BATCH,
): Promise<number> {
  return createD1InboundCaptureStore(database).deleteForTeardown(tenantId, limit);
}

export function assertInboundCaptureRequest(
  value: unknown,
): asserts value is InboundCaptureRequest {
  if (
    !isRecord(value) ||
    !hasExactlyKeys(value, ["expiresAt", "structure"]) ||
    typeof value.expiresAt !== "string" ||
    !isRecord(value.structure)
  ) {
    throw new Error("inbound-capture-invalid");
  }
  requiredTimestamp(value.expiresAt);
  const structure = value.structure;
  if (
    !hasExactlyKeys(structure, [
      "outerHeaderNames",
      "embeddedHeaderNames",
      "wrapper",
      "selectedHeaderBoundary",
      "approvedHeaderOrder",
    ]) ||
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
    (structure.wrapper === "direct" &&
      (structure.selectedHeaderBoundary !== "outer" || structure.embeddedHeaderNames !== null)) ||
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

function requiredTenantId(value: unknown): string {
  if (typeof value !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(value)) {
    throw new Error("inbound-capture-tenant-invalid");
  }
  return value;
}

function assertCleanupLimit(limit: number): void {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_CAPTURE_CLEANUP_BATCH) {
    throw new Error("inbound-capture-cleanup-limit-invalid");
  }
}

function sameSequence(left: readonly unknown[], right: readonly unknown[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function captureStructureByteLength(structure: unknown): number {
  return new TextEncoder().encode(JSON.stringify(structure)).byteLength;
}

function hasExactlyKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.length === expected.length && keys.every((key) => expected.includes(key));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
