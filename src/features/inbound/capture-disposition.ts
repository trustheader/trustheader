const captureCohortLimit = 4_096;

export interface InboundCaptureDisposition {
  readonly disposedAt: string;
  readonly beforeCount: number;
  readonly deletedCount: number;
  readonly afterCount: 0;
}

export type InboundCaptureDispositionResult =
  | { readonly state: "disposed"; readonly disposition: InboundCaptureDisposition }
  | { readonly state: "active" }
  | { readonly state: "missing" }
  | { readonly state: "cohort-too-large" };

export interface InboundCaptureDispositionCommand {
  readonly sql: string;
  readonly params: readonly unknown[];
}

export interface InboundCaptureDispositionMutation {
  readonly changes?: number;
  readonly results?: readonly unknown[];
}

export interface InboundCaptureDispositionDatabase {
  first<T>(command: InboundCaptureDispositionCommand): Promise<T | null>;
  batch(
    commands: readonly InboundCaptureDispositionCommand[],
  ): Promise<readonly InboundCaptureDispositionMutation[]>;
}

export interface InboundCaptureDispositionStore {
  get(tenantId: string, now: Date): Promise<InboundCaptureDisposition | null>;
  dispose(input: {
    readonly tenantId: string;
    readonly now: Date;
  }): Promise<InboundCaptureDispositionResult>;
}

export function createInboundCaptureDispositionStore(
  database: InboundCaptureDispositionDatabase,
): InboundCaptureDispositionStore {
  return {
    async get(tenantId, now) {
      const observedAt = canonicalTimestamp(now, "inbound capture disposition time");
      assertTenantId(tenantId);
      const row = await database.first({
        sql: `WITH latest_window AS (
                SELECT id, tenant_id
                  FROM inbound_capture_window
                 WHERE tenant_id = ? AND expires_at <= ?
                 ORDER BY expires_at DESC, id DESC
                 LIMIT 1
              )
              SELECT d.disposed_at, d.before_count, d.deleted_count, d.after_count
                FROM latest_window AS w
                JOIN inbound_capture_disposition AS d
                  ON d.tenant_id = w.tenant_id AND d.capture_window_id = w.id`,
        params: [tenantId, observedAt],
      });
      return row === null ? null : dispositionFromRow(row);
    },

    async dispose({ tenantId, now }) {
      const disposedAt = canonicalTimestamp(now, "inbound capture disposition time");
      assertTenantId(tenantId);
      const commands = disposalCommands(tenantId, disposedAt);
      const results = await database.batch(commands);
      if (results.length !== commands.length) {
        throw new Error("inbound capture disposition transaction is invalid");
      }
      const state = disposalState(results[0]);
      if (state !== "expired") return { state };
      const ledger = firstResult(results[5]);
      if (ledger === null) {
        throw new Error("inbound capture disposition transaction is inconsistent");
      }
      return { state: "disposed", disposition: dispositionFromRow(ledger) };
    },
  };
}

export function createD1InboundCaptureDispositionStore(
  database: D1Database,
): InboundCaptureDispositionStore {
  return createInboundCaptureDispositionStore({
    async first<T>(command: InboundCaptureDispositionCommand): Promise<T | null> {
      return database
        .prepare(command.sql)
        .bind(...command.params)
        .first<T>();
    },
    async batch(commands) {
      const results = await database.batch(
        commands.map((command) => database.prepare(command.sql).bind(...command.params)),
      );
      return results.map((result) => ({
        changes: result.meta.changes,
        results: result.results,
      }));
    },
  });
}

function disposalCommands(
  tenantId: string,
  disposedAt: string,
): readonly InboundCaptureDispositionCommand[] {
  return [
    command(
      `SELECT CASE
         WHEN EXISTS (SELECT 1 FROM active_window) THEN 'active'
         WHEN NOT EXISTS (SELECT 1 FROM latest_window) THEN 'missing'
         WHEN EXISTS (SELECT 1 FROM cohort_over_limit) THEN 'cohort-too-large'
         ELSE 'expired'
      END AS state`,
      tenantId,
      disposedAt,
    ),
    command(
      `INSERT INTO inbound_capture_disposition (
         tenant_id, capture_window_id, disposed_at, before_count, deleted_count, after_count
       )
       SELECT w.tenant_id, w.id, ?, 0, 0, -1
         FROM latest_window AS w
        WHERE NOT EXISTS (SELECT 1 FROM active_window)
          AND NOT EXISTS (SELECT 1 FROM cohort_over_limit)
      ON CONFLICT (tenant_id, capture_window_id) DO NOTHING`,
      tenantId,
      disposedAt,
      disposedAt,
    ),
    command(
      `UPDATE inbound_capture_disposition AS d
          SET before_count = (
            SELECT count(*)
              FROM inbound_capture AS c
              JOIN latest_window AS w
                ON c.tenant_id = w.tenant_id
               AND c.expires_at = w.expires_at
               AND c.captured_at >= w.opened_at
               AND c.captured_at < w.expires_at
          )
        WHERE d.tenant_id = ?
          AND d.capture_window_id = (SELECT id FROM latest_window)
          AND d.after_count = -1
          AND NOT EXISTS (SELECT 1 FROM active_window)
          AND NOT EXISTS (SELECT 1 FROM cohort_over_limit)`,
      tenantId,
      disposedAt,
      tenantId,
    ),
    command(
      `DELETE FROM inbound_capture
        WHERE tenant_id = (SELECT tenant_id FROM latest_window)
          AND expires_at = (SELECT expires_at FROM latest_window)
          AND captured_at >= (SELECT opened_at FROM latest_window)
          AND captured_at < (SELECT expires_at FROM latest_window)
          AND EXISTS (
            SELECT 1
              FROM inbound_capture_disposition AS d
             WHERE d.tenant_id = inbound_capture.tenant_id
               AND d.capture_window_id = (SELECT id FROM latest_window)
               AND d.after_count = -1
          )
          AND NOT EXISTS (SELECT 1 FROM active_window)
          AND NOT EXISTS (SELECT 1 FROM cohort_over_limit)`,
      tenantId,
      disposedAt,
    ),
    command(
      `UPDATE inbound_capture_disposition AS d
          SET deleted_count = before_count,
              after_count = (
                SELECT count(*)
                  FROM inbound_capture AS c
                  JOIN latest_window AS w
                    ON c.tenant_id = w.tenant_id
                   AND c.expires_at = w.expires_at
                   AND c.captured_at >= w.opened_at
                   AND c.captured_at < w.expires_at
              )
        WHERE d.tenant_id = ?
          AND d.capture_window_id = (SELECT id FROM latest_window)
          AND d.after_count = -1
          AND NOT EXISTS (SELECT 1 FROM active_window)
          AND NOT EXISTS (SELECT 1 FROM cohort_over_limit)`,
      tenantId,
      disposedAt,
      tenantId,
    ),
    command(
      `SELECT d.disposed_at, d.before_count, d.deleted_count, d.after_count
         FROM inbound_capture_disposition AS d
         JOIN latest_window AS w
           ON d.tenant_id = w.tenant_id AND d.capture_window_id = w.id
        WHERE NOT EXISTS (SELECT 1 FROM active_window)
          AND NOT EXISTS (SELECT 1 FROM cohort_over_limit)
        LIMIT 1`,
      tenantId,
      disposedAt,
    ),
  ];
}

function command(
  statement: string,
  tenantId: string,
  observedAt: string,
  ...statementParams: readonly unknown[]
): InboundCaptureDispositionCommand {
  return {
    sql: `${windowCtes}\n${statement}`,
    params: [
      tenantId,
      observedAt,
      tenantId,
      observedAt,
      observedAt,
      captureCohortLimit,
      ...statementParams,
    ],
  };
}

const windowCtes = `WITH
  latest_window AS (
    SELECT id, tenant_id, opened_at, expires_at
      FROM inbound_capture_window
     WHERE tenant_id = ? AND expires_at <= ?
     ORDER BY expires_at DESC, id DESC
     LIMIT 1
  ),
  active_window AS (
    SELECT 1
      FROM inbound_capture_window
     WHERE tenant_id = ?
       AND opened_at <= ?
       AND expires_at > ?
       AND retired_at IS NULL
     LIMIT 1
  ),
  cohort_over_limit AS (
    SELECT 1
      FROM inbound_capture AS c
      JOIN latest_window AS w
        ON c.tenant_id = w.tenant_id
       AND c.expires_at = w.expires_at
       AND c.captured_at >= w.opened_at
       AND c.captured_at < w.expires_at
     LIMIT 1 OFFSET ?
  )`;

function dispositionFromRow(value: unknown): InboundCaptureDisposition {
  if (!isRecord(value)) throw new Error("inbound capture disposition row is invalid");
  const disposedAt = canonicalTimestamp(value.disposed_at, "inbound capture disposition timestamp");
  const beforeCount = nonNegativeInteger(
    value.before_count,
    "inbound capture disposition before count",
  );
  const deletedCount = nonNegativeInteger(
    value.deleted_count,
    "inbound capture disposition deleted count",
  );
  if (beforeCount !== deletedCount || value.after_count !== 0) {
    throw new Error("inbound capture disposition row is invalid");
  }
  return { disposedAt, beforeCount, deletedCount, afterCount: 0 };
}

function disposalState(
  value: InboundCaptureDispositionMutation | undefined,
): Exclude<InboundCaptureDispositionResult, { readonly state: "disposed" }>["state"] | "expired" {
  const row = firstResult(value);
  if (!isRecord(row) || typeof row.state !== "string") {
    throw new Error("inbound capture disposition transaction is invalid");
  }
  if (
    row.state !== "active" &&
    row.state !== "missing" &&
    row.state !== "cohort-too-large" &&
    row.state !== "expired"
  ) {
    throw new Error("inbound capture disposition transaction is invalid");
  }
  return row.state;
}

function firstResult(value: InboundCaptureDispositionMutation | undefined): unknown | null {
  const results = value?.results;
  if (results === undefined || results.length === 0) return null;
  return results[0] ?? null;
}

function canonicalTimestamp(value: unknown, label: string): string {
  const date = value instanceof Date ? value : typeof value === "string" ? new Date(value) : null;
  if (date === null || Number.isNaN(date.getTime())) throw new Error(`${label} is invalid`);
  return date.toISOString();
}

function assertTenantId(value: string): void {
  if (value.trim() === "") throw new Error("inbound capture disposition tenant is invalid");
}

function nonNegativeInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} is invalid`);
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
