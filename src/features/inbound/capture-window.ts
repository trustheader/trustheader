import type { InboundCaptureRequest } from "../../ingest/inbound/types";

export const CAPTURE_WINDOW_MAX_DURATION_SECONDS = 60 * 60;
export const CAPTURE_WINDOW_RETENTION_BATCH = 500;

export interface InboundCaptureWindow {
  readonly state: "active";
  readonly openedAt: string;
  readonly expiresAt: string;
}

export type InboundCaptureWindowOpenResult = InboundCaptureWindow | { readonly state: "conflict" };

export interface InboundCaptureWindowCommand {
  readonly sql: string;
  readonly params: readonly unknown[];
}

export interface InboundCaptureWindowMutation {
  readonly changes: number;
  readonly results?: readonly unknown[];
}

export interface InboundCaptureWindowDatabase {
  first<T>(command: InboundCaptureWindowCommand): Promise<T | null>;
  run(command: InboundCaptureWindowCommand): Promise<{ readonly changes: number }>;
  batch(
    commands: readonly InboundCaptureWindowCommand[],
  ): Promise<readonly InboundCaptureWindowMutation[]>;
}

export interface InboundCaptureWindowStore {
  active(tenantId: string, now: Date): Promise<InboundCaptureWindow | null>;
  open(input: {
    readonly tenantId: string;
    readonly openedBy: string;
    readonly durationSeconds: number;
    readonly now: Date;
  }): Promise<InboundCaptureWindowOpenResult>;
  allowsPersistence(input: {
    readonly tenantId: string;
    readonly capturedAt: string;
    readonly expiresAt: string;
  }): Promise<boolean>;
  purgeRetainedBefore(
    cutoff: Date,
    limit?: number,
  ): Promise<{
    readonly deleted: number;
    readonly deferred: boolean;
  }>;
}

export function createInboundCaptureWindowStore(
  database: InboundCaptureWindowDatabase,
): InboundCaptureWindowStore {
  return {
    async active(tenantId, now) {
      const observedAt = canonicalTimestamp(now, "inbound capture window time");
      const row = await database.first<unknown>({
        sql: `SELECT opened_at, expires_at
          FROM inbound_capture_window
          WHERE tenant_id = ?
            AND retired_at IS NULL
            AND opened_at <= ?
            AND expires_at > ?
          LIMIT 1`,
        params: [requiredTenantId(tenantId), observedAt, observedAt],
      });
      return row === null ? null : activeWindow(row);
    },
    async open(input) {
      const tenantId = requiredTenantId(input.tenantId);
      const openedBy = requiredActor(input.openedBy);
      const durationSeconds = requiredDuration(input.durationSeconds);
      const openedAt = canonicalTimestamp(input.now, "inbound capture opening time");
      const expiresAt = new Date(input.now.getTime() + durationSeconds * 1_000).toISOString();
      const results = await database.batch([
        {
          sql: `UPDATE inbound_capture_window
            SET retired_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
            WHERE tenant_id = ?
              AND retired_at IS NULL
              AND expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
          params: [tenantId],
        },
        {
          sql: `INSERT INTO inbound_capture_window (
              tenant_id, opened_at, expires_at, opened_by, retired_at
            )
            SELECT ?, ?, ?, ?, NULL
            WHERE NOT EXISTS (
              SELECT 1 FROM inbound_capture_window
              WHERE tenant_id = ? AND retired_at IS NULL
            )
            RETURNING opened_at, expires_at`,
          params: [tenantId, openedAt, expiresAt, openedBy, tenantId],
        },
      ]);
      if (results.length !== 2) throw new Error("inbound capture window transaction is invalid");
      const inserted = results[1];
      if (inserted === undefined || inserted.changes === 0) return { state: "conflict" };
      if (inserted.changes !== 1 || inserted.results?.length !== 1) {
        throw new Error("inbound capture window transaction is inconsistent");
      }
      return activeWindow(inserted.results[0]);
    },
    async allowsPersistence(input) {
      const tenantId = requiredTenantId(input.tenantId);
      const capturedAt = canonicalTimestamp(input.capturedAt, "inbound capture timestamp");
      const expiresAt = canonicalTimestamp(input.expiresAt, "inbound capture expiry");
      const result = await database.first<{ readonly present: number }>({
        sql: `SELECT 1 AS present
          WHERE EXISTS (
            SELECT 1 FROM inbound_capture_window
            WHERE tenant_id = ?
              AND retired_at IS NULL
              AND opened_at <= ?
              AND expires_at = ?
              AND ? < expires_at
              AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
          )`,
        params: [tenantId, capturedAt, expiresAt, capturedAt],
      });
      return result?.present === 1;
    },
    async purgeRetainedBefore(cutoff, limit = CAPTURE_WINDOW_RETENTION_BATCH) {
      const cutoffAt = canonicalTimestamp(cutoff, "inbound capture retention cutoff");
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > CAPTURE_WINDOW_RETENTION_BATCH) {
        throw new Error("inbound capture retention limit is invalid");
      }
      const result = await database.run({
        sql: `DELETE FROM inbound_capture_window
          WHERE id IN (
            SELECT id FROM inbound_capture_window
            WHERE opened_at < ?
            ORDER BY opened_at ASC, id ASC
            LIMIT ?
        )`,
        params: [cutoffAt, limit],
      });
      const deleted = requiredChanges(result.changes);
      const remaining = await database.first({
        sql: `SELECT 1
          FROM inbound_capture_window
          WHERE opened_at < ?
          LIMIT 1`,
        params: [cutoffAt],
      });
      return { deleted, deferred: remaining !== null };
    },
  };
}

export function createD1InboundCaptureWindowStore(database: D1Database): InboundCaptureWindowStore {
  return createInboundCaptureWindowStore({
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
      return { changes: requiredD1Changes(result) };
    },
    async batch(commands) {
      const results = await database.batch(
        commands.map((command) => database.prepare(command.sql).bind(...command.params)),
      );
      return results.map((result) => {
        const record: Record<string, unknown> = isRecord(result) ? result : {};
        const rows = record.results;
        return {
          changes: requiredD1Changes(result),
          ...(Array.isArray(rows) ? { results: rows } : {}),
        };
      });
    },
  });
}

/** @public */
export function createD1InboundCaptureWindowDatabase(
  database: D1Database,
): InboundCaptureWindowDatabase {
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
      return { changes: requiredD1Changes(result) };
    },
    async batch(commands) {
      const results = await database.batch(
        commands.map((command) => database.prepare(command.sql).bind(...command.params)),
      );
      return results.map((result) => {
        const record: Record<string, unknown> = isRecord(result) ? result : {};
        const rows = record.results;
        return {
          changes: requiredD1Changes(result),
          ...(Array.isArray(rows) ? { results: rows } : {}),
        };
      });
    },
  };
}

export async function persistCaptureWhenWindowIsCurrent(
  database: InboundCaptureWindowDatabase,
  input: {
    readonly tenantId: string;
    readonly capturedAt: string;
    readonly capture: InboundCaptureRequest;
  },
): Promise<boolean> {
  const tenantId = requiredTenantId(input.tenantId);
  const capturedAt = canonicalTimestamp(input.capturedAt, "inbound capture timestamp");
  const expiresAt = canonicalTimestamp(input.capture.expiresAt, "inbound capture expiry");
  const structureJson = JSON.stringify(input.capture.structure);
  const result = await database.run({
    sql: `INSERT INTO inbound_capture (
        tenant_id, captured_at, expires_at, structure_json
      )
      SELECT ?, ?, ?, ?
      WHERE EXISTS (
        SELECT 1 FROM inbound_capture_window
        WHERE tenant_id = ?
          AND retired_at IS NULL
          AND opened_at <= ?
          AND expires_at = ?
          AND ? < expires_at
          AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      )
      ON CONFLICT (tenant_id, captured_at, structure_json) DO NOTHING`,
    params: [
      tenantId,
      capturedAt,
      expiresAt,
      structureJson,
      tenantId,
      capturedAt,
      expiresAt,
      capturedAt,
    ],
  });
  return requiredChanges(result.changes) > 0;
}

function activeWindow(value: unknown): InboundCaptureWindow {
  if (!isRecord(value)) throw new Error("inbound capture window row is invalid");
  const openedAt = canonicalTimestamp(value.opened_at, "inbound capture window opening");
  const expiresAt = canonicalTimestamp(value.expires_at, "inbound capture window expiry");
  if (expiresAt <= openedAt) throw new Error("inbound capture window row is invalid");
  return { state: "active", openedAt, expiresAt };
}

function requiredDuration(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > CAPTURE_WINDOW_MAX_DURATION_SECONDS) {
    throw new Error("inbound capture duration is invalid");
  }
  return value;
}

function requiredTenantId(value: string): string {
  if (typeof value !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(value)) {
    throw new Error("inbound capture tenant is invalid");
  }
  return value;
}

function requiredActor(value: string): string {
  const actor = typeof value === "string" ? value.trim() : "";
  if (actor === "" || actor.length > 512 || containsControlCharacter(actor)) {
    throw new Error("inbound capture actor is invalid");
  }
  return actor;
}

function canonicalTimestamp(value: unknown, label: string): string {
  const timestamp = value instanceof Date ? value.getTime() : Date.parse(String(value));
  if (!Number.isFinite(timestamp)) throw new Error(`${label} is invalid`);
  return new Date(timestamp).toISOString();
}

function requiredChanges(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error("inbound capture database result is invalid");
  }
  return value;
}

function requiredD1Changes(value: unknown): number {
  const record = isRecord(value) ? value : null;
  const meta = record !== null && isRecord(record.meta) ? record.meta : null;
  return requiredChanges(meta?.changes ?? record?.changes);
}

function containsControlCharacter(value: string): boolean {
  return [...value].some((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint < 32 || codePoint === 127;
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
