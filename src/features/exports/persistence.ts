import type { ExportArtifactRow, ExportRunState } from "../../shared/types";
import { canonicalExportPeriod, validateExportSchedule } from "./cadence";
import type {
  DownloadableExportArtifact,
  DueExportSchedule,
  ExportArtifactStore,
  ExportPageRequest,
  ExportPeriod,
  ExportRun,
  ExportRunCursor,
  ExportSchedule,
  ExportScheduleStore,
  ScheduledExportDeliveryAttempt,
  StoredExportArtifact,
} from "./types";
import { isExportArtifactKind, scheduledExportNotificationId } from "./types";

export const DEFAULT_EXPORT_CLAIM_TIMEOUT_MS = 15 * 60 * 1_000;
const MAX_FAILURE_DETAIL_LENGTH = 2_000;
const MAX_R2_CUSTOM_METADATA_BYTES = 8_192;
const R2_MULTIPART_PART_BYTES = 5 * 1024 * 1024;
const R2_MULTIPART_MAX_PARTS = 10_000;
const MAX_R2_DELETE_BATCH_KEYS = 1_000;
const DEFAULT_EXPORT_LIST_LIMIT = 1_000;
const CHANNEL_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const SAFE_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

export interface ExportSqlQuery {
  readonly sql: string;
  readonly params: readonly unknown[];
}

export interface ExportPersistenceDatabase {
  all(query: ExportSqlQuery): Promise<readonly Record<string, unknown>[]>;
  first(query: ExportSqlQuery): Promise<Record<string, unknown> | null>;
  batch(
    queries: readonly ExportSqlQuery[],
  ): Promise<readonly (readonly Record<string, unknown>[])[]>;
}

export function createD1ExportPersistenceDatabase(database: D1Database): ExportPersistenceDatabase {
  return {
    async all(query) {
      const result = await database
        .prepare(query.sql)
        .bind(...query.params)
        .all();
      return result.results;
    },
    async first(query) {
      return database
        .prepare(query.sql)
        .bind(...query.params)
        .first();
    },
    async batch(queries) {
      const results = await database.batch(
        queries.map((query) => database.prepare(query.sql).bind(...query.params)),
      );
      return results.map((result) => result.results as Record<string, unknown>[]);
    },
  };
}

export interface ScheduledExportRepository extends ExportScheduleStore, ExportArtifactStore {
  listDueSchedules(
    now: string,
    claimStaleBefore: string,
    limit: number,
  ): Promise<DueExportScheduleListing>;
  getSchedule(tenantId: string, scheduleId: string): Promise<ExportSchedule | null>;
  createSchedule(
    tenantId: string,
    schedule: ExportSchedule,
    createdAt?: string,
  ): Promise<ExportSchedule>;
  replaceSchedule(
    tenantId: string,
    schedule: ExportSchedule,
    updatedAt?: string,
  ): Promise<ExportSchedule | null>;
  removeSchedule(tenantId: string, scheduleId: string): Promise<boolean>;
  listRuns(
    tenantId: string,
    scheduleId: string,
    page?: ExportPageRequest<ExportRunCursor>,
  ): Promise<readonly ExportRun[]>;
}

export interface DueExportScheduleListing {
  readonly schedules: readonly DueExportSchedule[];
  readonly skippedInvalid: number;
}

export function createD1ScheduledExportRepository(
  database: ExportPersistenceDatabase,
  archive: R2Bucket,
  options: {
    readonly claimTimeoutMs?: number;
    readonly now?: () => Date;
  } = {},
): ScheduledExportRepository {
  const claimTimeoutMs = options.claimTimeoutMs ?? DEFAULT_EXPORT_CLAIM_TIMEOUT_MS;
  if (
    !Number.isSafeInteger(claimTimeoutMs) ||
    claimTimeoutMs < 1_000 ||
    claimTimeoutMs > 24 * 60 * 60 * 1_000
  ) {
    throw new Error("export claim timeout is invalid");
  }
  const now = options.now ?? (() => new Date());

  const schedules: ExportScheduleStore & Pick<ScheduledExportRepository, "listDueSchedules"> = {
    async listSchedules(tenantId, page) {
      const tenant = requiredTenant(tenantId);
      const limit = exportListLimit(page?.limit);
      const after =
        page?.after === undefined
          ? undefined
          : requiredIdentifier(page.after, "export schedule cursor");
      const rows = await database.all({
        sql:
          after === undefined
            ? `
                SELECT
                  tenant_id, schedule_id, scope_kind, policy_domain,
                  cadence_unit, cadence_interval, at_utc, weekday, day_of_month,
                  anchor_at, enabled, last_completed_period_end, email_channel_id,
                  output_format, created_at, updated_at
                FROM export_schedule
                WHERE tenant_id = ?1
                ORDER BY schedule_id
                LIMIT ?2
              `
            : `
                SELECT
                  tenant_id, schedule_id, scope_kind, policy_domain,
                  cadence_unit, cadence_interval, at_utc, weekday, day_of_month,
                  anchor_at, enabled, last_completed_period_end, email_channel_id,
                  output_format, created_at, updated_at
                FROM export_schedule
                WHERE tenant_id = ?1 AND schedule_id > ?2
                ORDER BY schedule_id
                LIMIT ?3
              `,
        params: after === undefined ? [tenant, limit] : [tenant, after, limit],
      });
      return rows.map((row) => scheduleFromRow(row, tenant));
    },

    async listSchedulesForProcessing(tenantId, now, claimStaleBefore) {
      const tenant = requiredTenant(tenantId);
      const nowAt = validTimestamp(now, "export processor now");
      const staleBefore = validTimestamp(claimStaleBefore, "export claim stale boundary");
      const rows = await database.all({
        sql: `
          WITH enabled AS (
            SELECT s.*, COALESCE(s.last_completed_period_end, s.anchor_at) AS period_start,
              CASE s.cadence_unit
                WHEN 'day' THEN strftime(
                  '%Y-%m-%dT%H:%M:%fZ',
                  COALESCE(s.last_completed_period_end, s.anchor_at),
                  '+' || s.cadence_interval || ' days'
                )
                WHEN 'week' THEN strftime(
                  '%Y-%m-%dT%H:%M:%fZ',
                  COALESCE(s.last_completed_period_end, s.anchor_at),
                  '+' || (s.cadence_interval * 7) || ' days'
                )
                WHEN 'month' THEN strftime(
                  '%Y-%m-%dT%H:%M:%fZ',
                  COALESCE(s.last_completed_period_end, s.anchor_at),
                  '+' || s.cadence_interval || ' months'
                )
              END AS due_at
            FROM export_schedule AS s
            WHERE s.tenant_id = ?1 AND s.enabled = 1
          ), due AS (
            SELECT e.*, r.state AS run_state, r.claimed_at AS run_claimed_at
            FROM enabled AS e
            LEFT JOIN export_run AS r
              ON r.tenant_id = e.tenant_id AND r.schedule_id = e.schedule_id
             AND r.period_key = e.period_start || '/' || e.due_at
            WHERE e.due_at <= ?2
              AND (r.state IS NULL OR r.state = 'failed'
                   OR (r.state = 'running' AND r.claimed_at <= ?3))
          )
          SELECT tenant_id, schedule_id, scope_kind, policy_domain,
                 cadence_unit, cadence_interval, at_utc, weekday, day_of_month,
                 anchor_at, enabled, last_completed_period_end, email_channel_id,
                 output_format, created_at, updated_at
          FROM due
          ORDER BY COALESCE(run_claimed_at, ''), schedule_id
          LIMIT ?4
        `,
        params: [tenant, nowAt, staleBefore, DEFAULT_EXPORT_LIST_LIMIT],
      });
      return rows.map((row) => scheduleFromRow(row, tenant));
    },

    async listDueSchedules(now, claimStaleBefore, requestedLimit) {
      const nowAt = validTimestamp(now, "export processor now");
      const staleBefore = validTimestamp(claimStaleBefore, "export claim stale boundary");
      const limit = dueExportListLimit(requestedLimit);
      const rows = await database.all({
        sql: `
          WITH canon AS (
            SELECT s.*,
              strftime('%Y-%m-%dT%H:%M:%fZ', s.anchor_at) AS anchor_c,
              strftime('%Y-%m-%dT%H:%M:%fZ', s.last_completed_period_end) AS last_c
            FROM export_schedule AS s
            WHERE s.enabled = 1
          ), valid AS (
            SELECT c.*,
              CASE
                WHEN c.last_c IS NOT NULL
                 AND substr(c.last_c, 12, 5) <> c.at_utc
                 AND substr(c.last_c, 1, 10) > substr(c.anchor_c, 1, 10)
                THEN substr(c.last_c, 1, 11) || c.at_utc || ':00.000Z'
                ELSE c.last_c
              END AS effective_last
            FROM canon AS c
            WHERE c.anchor_c IS NOT NULL
              AND substr(c.anchor_c, 18) = '00.000Z'
              AND c.at_utc GLOB '[0-2][0-9]:[0-5][0-9]' AND c.at_utc <= '23:59'
              AND substr(c.anchor_c, 12, 5) = c.at_utc
              AND (c.last_completed_period_end IS NULL OR c.last_c IS NOT NULL)
              AND (c.cadence_unit = 'day'
                OR (c.cadence_unit = 'week' AND c.weekday = CAST(strftime('%w', c.anchor_c) AS INTEGER))
                OR (c.cadence_unit = 'month' AND c.day_of_month = CAST(strftime('%d', c.anchor_c) AS INTEGER)))
          ), aligned AS (
            SELECT v.*
            FROM valid AS v
            WHERE v.effective_last IS NULL OR (
              v.effective_last > v.anchor_c
              AND substr(v.effective_last, 12, 5) = v.at_utc
              AND CASE v.cadence_unit
                WHEN 'day' THEN
                  CAST(
                    julianday(substr(v.effective_last, 1, 10))
                    - julianday(substr(v.anchor_c, 1, 10)) AS INTEGER
                  ) % v.cadence_interval = 0
                WHEN 'week' THEN
                  CAST(
                    julianday(substr(v.effective_last, 1, 10))
                    - julianday(substr(v.anchor_c, 1, 10)) AS INTEGER
                  ) >= 0
                  AND CAST(
                    julianday(substr(v.effective_last, 1, 10))
                    - julianday(substr(v.anchor_c, 1, 10)) AS INTEGER
                  ) % (v.cadence_interval * 7) = 0
                WHEN 'month' THEN
                  CAST(substr(v.effective_last, 9, 2) AS INTEGER) = v.day_of_month
                  AND (
                    CAST(substr(v.effective_last, 1, 4) AS INTEGER) * 12
                    + CAST(substr(v.effective_last, 6, 2) AS INTEGER)
                    - CAST(substr(v.anchor_c, 1, 4) AS INTEGER) * 12
                    - CAST(substr(v.anchor_c, 6, 2) AS INTEGER)
                  ) >= 0
                  AND (
                    CAST(substr(v.effective_last, 1, 4) AS INTEGER) * 12
                    + CAST(substr(v.effective_last, 6, 2) AS INTEGER)
                    - CAST(substr(v.anchor_c, 1, 4) AS INTEGER) * 12
                    - CAST(substr(v.anchor_c, 6, 2) AS INTEGER)
                  ) % v.cadence_interval = 0
                ELSE 0
              END
            )
          ), enabled AS (
            SELECT v.*, COALESCE(v.effective_last, v.anchor_c) AS period_start,
              CASE v.cadence_unit
                WHEN 'day' THEN strftime(
                  '%Y-%m-%dT%H:%M:%fZ',
                  COALESCE(v.effective_last, v.anchor_c),
                  '+' || v.cadence_interval || ' days'
                )
                WHEN 'week' THEN strftime(
                  '%Y-%m-%dT%H:%M:%fZ',
                  COALESCE(v.effective_last, v.anchor_c),
                  '+' || (v.cadence_interval * 7) || ' days'
                )
                WHEN 'month' THEN strftime(
                  '%Y-%m-%dT%H:%M',
                  COALESCE(v.effective_last, v.anchor_c),
                  '+' || v.cadence_interval || ' months'
                ) || ':00.000Z'
              END AS due_at
            FROM aligned AS v
          ), joined AS (
            SELECT e.*, r.state AS run_state, r.claimed_at AS run_claimed_at,
                   MAX(e.updated_at, COALESCE(r.claimed_at, '')) AS touched_at
            FROM enabled AS e
            LEFT JOIN export_run AS r
              ON r.tenant_id = e.tenant_id AND r.schedule_id = e.schedule_id
             AND r.period_key = e.period_start || '/' || e.due_at
          ), scored AS (
            SELECT j.*, MAX(j.due_at, j.touched_at) AS priority_at,
                   MAX(j.touched_at) OVER (PARTITION BY j.tenant_id) AS tenant_served_at
            FROM joined AS j
          ), candidate AS (
            SELECT c.*, ROW_NUMBER() OVER (
              PARTITION BY c.tenant_id ORDER BY c.priority_at, c.schedule_id
            ) AS tenant_rank
            FROM scored AS c
            WHERE c.due_at <= ?1
              AND (c.run_state IS NULL OR c.run_state = 'failed'
                   OR (c.run_state = 'running' AND c.run_claimed_at <= ?2))
          )
          SELECT tenant_id, schedule_id, scope_kind, policy_domain,
                 cadence_unit, cadence_interval, at_utc, weekday, day_of_month,
                 anchor_at, enabled, last_completed_period_end, email_channel_id,
                 output_format, created_at, updated_at, due_at
          FROM candidate
          ORDER BY tenant_rank, tenant_served_at, priority_at, tenant_id, schedule_id
          LIMIT ?3
        `,
        params: [nowAt, staleBefore, limit],
      });
      const schedules: DueExportSchedule[] = [];
      let skippedInvalid = 0;
      for (const row of rows) {
        try {
          const tenant = requiredTenant(stringValue(row.tenant_id, "export schedule tenant ID"));
          const schedule = scheduleFromRow(row, tenant);
          const dueAt = validTimestamp(stringValue(row.due_at, "export dueAt"), "export dueAt");
          schedules.push({ ...schedule, dueAt });
        } catch {
          skippedInvalid += 1;
        }
      }
      return { schedules, skippedInvalid };
    },

    async claimPeriod(tenantId, scheduleId, periodKey, claimedAt) {
      const tenant = requiredTenant(tenantId);
      const schedule = requiredIdentifier(scheduleId, "export schedule ID");
      const period = periodFromKey(periodKey);
      const claimedDate = validTimestamp(claimedAt, "export claimedAt");
      const staleBefore = new Date(Date.parse(claimedDate) - claimTimeoutMs).toISOString();
      const claimToken = crypto.randomUUID();

      const scheduleRow = await database.first({
        sql: `
          SELECT tenant_id, schedule_id
          FROM export_schedule
          WHERE tenant_id = ?1 AND schedule_id = ?2
        `,
        params: [tenant, schedule],
      });
      if (scheduleRow === null) throw new Error("export schedule not found");
      assertTenantRow(scheduleRow, tenant, "export schedule claim");

      const claimResults = await database.batch([
        {
          sql: `
            INSERT INTO export_run (
              tenant_id, schedule_id, period_key, period_start, period_end,
              state, claimed_at, completed_at, failed_at, failure_detail, claim_token
            ) VALUES (?1, ?2, ?3, ?4, ?5, 'running', ?6, NULL, NULL, NULL, ?7)
            ON CONFLICT (tenant_id, schedule_id, period_key) DO UPDATE SET
              state = 'running',
              period_start = excluded.period_start,
              period_end = excluded.period_end,
              claimed_at = excluded.claimed_at,
              completed_at = NULL,
              failed_at = NULL,
              failure_detail = NULL,
              claim_token = excluded.claim_token
            WHERE export_run.state = 'failed'
               OR (
                 export_run.state = 'running'
                 AND export_run.claimed_at <= ?8
               )
            RETURNING tenant_id, schedule_id, period_key, state, claim_token
          `,
          params: [
            tenant,
            schedule,
            period.key,
            period.start,
            period.end,
            claimedDate,
            claimToken,
            staleBefore,
          ],
        },
        {
          sql: `
            DELETE FROM export_artifact
            WHERE tenant_id = ?1 AND schedule_id = ?2 AND period_key = ?3
              AND claim_token <> ?4
              AND EXISTS (
                SELECT 1 FROM export_run
                WHERE tenant_id = ?1 AND schedule_id = ?2 AND period_key = ?3
                  AND state = 'running' AND claim_token = ?4
              )
            RETURNING r2_key
          `,
          params: [tenant, schedule, period.key, claimToken],
        },
      ]);
      const claimed = claimResults[0]?.[0] ?? null;
      if (claimed !== null) {
        assertTenantRow(claimed, tenant, "export run claim");
        if (claimed.claim_token !== claimToken) {
          throw new Error("export period claim token was not persisted");
        }
        for (const removed of claimResults[1] ?? []) {
          if (typeof removed.r2_key !== "string") continue;
          try {
            await archive.delete(removed.r2_key);
          } catch {
            // The removed D1 metadata is authoritative. A token-scoped key
            // prevents an abandoned object from becoming published again.
          }
        }
        return { state: "claimed" as const, claimToken };
      }

      const existing = await database.first({
        sql: `
          SELECT tenant_id, state
          FROM export_run
          WHERE tenant_id = ?1 AND schedule_id = ?2 AND period_key = ?3
        `,
        params: [tenant, schedule, period.key],
      });
      if (existing === null) {
        throw new Error("export period claim was not persisted");
      }
      assertTenantRow(existing, tenant, "export run claim result");
      if (existing.state === "completed") {
        return { state: "already-completed" as const };
      }
      if (existing.state === "running") {
        return { state: "already-running" as const };
      }
      throw new Error("export run returned an invalid claim state");
    },

    async completePeriod(tenantId, scheduleId, periodKey, claimToken, artifacts, completedAt) {
      const tenant = requiredTenant(tenantId);
      const schedule = requiredIdentifier(scheduleId, "export schedule ID");
      const period = periodFromKey(periodKey);
      const token = requiredIdentifier(claimToken, "export claim token");
      const completed = validTimestamp(completedAt, "export completedAt");
      for (const artifact of artifacts) {
        if (
          artifact.tenantId !== tenant ||
          artifact.scheduleId !== schedule ||
          artifact.periodKey !== period.key
        ) {
          throw new Error("export artifact crossed its tenant or period boundary");
        }
      }
      const results = await database.batch([
        {
          sql: `
            UPDATE export_run
            SET state = 'completed', completed_at = ?4, failed_at = NULL,
                failure_detail = NULL
            WHERE tenant_id = ?1 AND schedule_id = ?2 AND period_key = ?3
              AND state = 'running' AND claim_token = ?5
            RETURNING tenant_id, state
          `,
          params: [tenant, schedule, period.key, completed, token],
        },
        {
          sql: `
            UPDATE export_schedule
            SET last_completed_period_end = ?2, updated_at = ?3
            WHERE tenant_id = ?1 AND schedule_id = ?4
              AND EXISTS (
                SELECT 1
                FROM export_run
                WHERE tenant_id = ?1 AND schedule_id = ?4
                  AND period_key = ?5 AND state = 'completed' AND claim_token = ?6
              )
            RETURNING tenant_id, schedule_id
          `,
          params: [tenant, period.end, completed, schedule, period.key, token],
        },
      ]);
      const transitioned = results[0]?.[0];
      if (transitioned === undefined) {
        throw new Error("export completion did not transition a running period");
      }
      assertTenantRow(transitioned, tenant, "export completion");
      const updatedSchedule = results[1]?.[0];
      if (updatedSchedule === undefined) {
        throw new Error("export completion did not update its schedule");
      }
      assertTenantRow(updatedSchedule, tenant, "export completion schedule");
    },

    async failPeriod(tenantId, scheduleId, periodKey, claimToken, failedAt, detail) {
      const tenant = requiredTenant(tenantId);
      const schedule = requiredIdentifier(scheduleId, "export schedule ID");
      const period = periodFromKey(periodKey);
      const token = requiredIdentifier(claimToken, "export claim token");
      const failed = validTimestamp(failedAt, "export failedAt");
      const transitioned = await database.first({
        sql: `
          UPDATE export_run
          SET state = 'failed', completed_at = NULL, failed_at = ?4,
              failure_detail = ?5
          WHERE tenant_id = ?1 AND schedule_id = ?2 AND period_key = ?3
            AND state = 'running' AND claim_token = ?6
          RETURNING tenant_id, state
        `,
        params: [tenant, schedule, period.key, failed, boundedDetail(detail), token],
      });
      if (transitioned === null) {
        throw new Error("export failure did not transition a running period");
      }
      assertTenantRow(transitioned, tenant, "export failure");
    },

    async recordDeliveryFailure(tenantId, scheduleId, periodKey, failedAt, detail) {
      const tenant = requiredTenant(tenantId);
      const schedule = requiredIdentifier(scheduleId, "export schedule ID");
      const period = periodFromKey(periodKey);
      const failed = validTimestamp(failedAt, "export delivery failedAt");
      const updated = await database.first({
        sql: `
          UPDATE export_run
          SET state = 'failed', completed_at = NULL, failed_at = ?4,
              failure_detail = ?5
          WHERE tenant_id = ?1 AND schedule_id = ?2 AND period_key = ?3
            AND state = 'completed'
          RETURNING tenant_id, state
        `,
        params: [tenant, schedule, period.key, failed, boundedDetail(detail)],
      });
      if (updated === null) {
        throw new Error("export delivery failure did not update a completed period");
      }
      assertTenantRow(updated, tenant, "export delivery failure");
    },

    async recordDeliveryAttempt(tenantId, scheduleId, periodKey, attemptedAt, attempt) {
      const tenant = requiredTenant(tenantId);
      const schedule = requiredIdentifier(scheduleId, "export schedule ID");
      const period = periodFromKey(periodKey);
      const at = validTimestamp(attemptedAt, "export delivery attemptedAt");
      validScheduledExportDeliveryAttempt(attempt, schedule, period.key);
      const results = await database.batch([
        {
          sql: `
          INSERT INTO alert_delivery_attempt (
            tenant_id, attempt_id, event_id, digest_id, channel_id,
            attempt_number, at, outcome, status_code, detail, idempotency_key
          )
          SELECT ?1, ?2, NULL, NULL, ?3, ?4, ?5, ?6, ?7, ?8, ?9
          WHERE EXISTS (
            SELECT 1 FROM export_run
            WHERE tenant_id = ?1 AND schedule_id = ?10 AND period_key = ?11
              AND state = 'completed'
          )
          RETURNING tenant_id, attempt_id
          `,
          params: [
            tenant,
            crypto.randomUUID(),
            attempt.channelId,
            attempt.attemptNumber,
            at,
            attempt.outcome,
            attempt.statusCode,
            persistedAttemptDetail(attempt),
            attempt.notificationId,
            schedule,
            period.key,
          ],
        },
        {
          sql: `
            UPDATE alert_channel
            SET
              last_attempt_at = CASE
                WHEN last_attempt_at IS NULL OR last_attempt_at <= ?3 THEN ?3
                ELSE last_attempt_at
              END,
              last_outcome = CASE
                WHEN last_attempt_at IS NULL OR last_attempt_at <= ?3 THEN ?4
                ELSE last_outcome
              END
            WHERE tenant_id = ?1 AND channel_id = ?2
            RETURNING tenant_id
          `,
          params: [tenant, attempt.channelId, at, attempt.outcome],
        },
      ]);
      const inserted = results[0]?.[0];
      if (inserted === undefined) {
        throw new Error("scheduled export delivery attempt did not persist for its completed run");
      }
      assertTenantRow(inserted, tenant, "scheduled export delivery attempt");
    },
  };

  const artifacts: ExportArtifactStore = {
    async put(tenantId, descriptor, body, claimToken) {
      const tenant = requiredTenant(tenantId);
      if (descriptor.tenantId !== tenant) {
        throw new Error("export artifact descriptor crossed its tenant boundary");
      }
      const scheduleId = requiredIdentifier(descriptor.scheduleId, "export schedule ID");
      const createdAt = validTimestamp(descriptor.createdAt, "export artifact createdAt");
      const period = periodFromKey(descriptor.periodKey);
      const token = requiredIdentifier(claimToken, "export claim token");
      const normalizedDescriptor = {
        ...descriptor,
        tenantId: tenant,
        scheduleId,
        periodKey: period.key,
        createdAt,
      };
      const artifactId = await stableArtifactId(normalizedDescriptor);
      const r2Key = artifactKey(normalizedDescriptor, artifactId, token);
      const customMetadata = {
        tenantId: tenant,
        scheduleId,
        periodKey: period.key,
        kind: descriptor.kind,
        claimToken: token,
      };
      assertR2CustomMetadataSize(customMetadata);
      const uploadOptions = {
        httpMetadata: { contentType: descriptor.contentType },
        customMetadata,
      } satisfies R2PutOptions & R2MultipartOptions;
      // Commit a pending reference before any R2 bytes are uploaded. A crash
      // after the upload cannot leave a newly created object without a row.
      const pending = await database.first({
        sql: `
          INSERT INTO export_artifact (
            tenant_id, artifact_id, schedule_id, period_key, kind, r2_key,
            filename, content_type, byte_length, created_at, claim_token, upload_state
          )
          SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, NULL, ?9, ?10, 'pending'
          WHERE EXISTS (
            SELECT 1 FROM export_run
            WHERE tenant_id = ?1 AND schedule_id = ?3 AND period_key = ?4
              AND state = 'running' AND claim_token = ?10
          )
          ON CONFLICT (tenant_id, schedule_id, period_key, kind) DO UPDATE SET
            artifact_id = excluded.artifact_id,
            r2_key = excluded.r2_key,
            filename = excluded.filename,
            content_type = excluded.content_type,
            byte_length = NULL,
            created_at = excluded.created_at,
            claim_token = excluded.claim_token,
            upload_state = 'pending'
          WHERE EXISTS (
            SELECT 1 FROM export_run
            WHERE tenant_id = ?1 AND schedule_id = ?3 AND period_key = ?4
              AND state = 'running' AND claim_token = ?10
          )
          RETURNING r2_key
        `,
        params: [
          tenant,
          artifactId,
          scheduleId,
          period.key,
          descriptor.kind,
          r2Key,
          descriptor.filename,
          descriptor.contentType,
          createdAt,
          token,
        ],
      });
      if (pending === null) throw new Error("export artifact claim is no longer active");
      // Replacing a prior key makes it unreachable. The bounded sweep reclaims
      // it after the grace period, including when best-effort deletion failed.
      const object = await putGeneratedArtifact(archive, r2Key, body, uploadOptions);
      const row = await database.first({
        sql: `
            UPDATE export_artifact
            SET byte_length = ?6, upload_state = 'complete'
            WHERE tenant_id = ?1 AND artifact_id = ?2
              AND schedule_id = ?3 AND period_key = ?4 AND kind = ?5
              AND r2_key = ?7 AND claim_token = ?8 AND upload_state = 'pending'
              AND EXISTS (
                SELECT 1 FROM export_run
                WHERE tenant_id = ?1 AND schedule_id = ?3 AND period_key = ?4
                  AND state = 'running' AND claim_token = ?8
              )
            RETURNING tenant_id, artifact_id, schedule_id, period_key, kind,
                      r2_key, filename, content_type, byte_length, created_at
          `,
        params: [
          tenant,
          artifactId,
          scheduleId,
          period.key,
          descriptor.kind,
          object.size,
          r2Key,
          token,
        ],
      });
      // A D1 response may fail after commit. Keep R2 bytes while the pending
      // or complete row can reference them; only the sweep may reclaim them.
      if (row === null) throw new Error("export artifact claim is no longer active");
      return artifactFromRow(row, tenant);
    },

    async get(tenantId, artifactId) {
      const tenant = requiredTenant(tenantId);
      const id = requiredIdentifier(artifactId, "export artifact ID");
      const row = await database.first({
        sql: `
          SELECT tenant_id, artifact_id, schedule_id, period_key, kind, r2_key,
                 filename, content_type, byte_length, created_at
          FROM export_artifact
          WHERE tenant_id = ?1 AND artifact_id = ?2 AND upload_state = 'complete'
        `,
        params: [tenant, id],
      });
      if (row === null) return null;
      const artifact = artifactFromRow(row, tenant);
      if (typeof row.r2_key !== "string" || row.r2_key.trim() === "") {
        throw new Error("export artifact row has an invalid R2 key");
      }
      const object = await archive.get(row.r2_key);
      if (object === null) return null;
      const body = object.body as ReadableStream<Uint8Array> | null;
      if (body === null) return null;
      return {
        ...artifact,
        body,
      } satisfies DownloadableExportArtifact;
    },

    async list(tenantId, scheduleId, periodKey, page) {
      const tenant = requiredTenant(tenantId);
      const schedule = requiredIdentifier(scheduleId, "export schedule ID");
      const period = periodKey === undefined ? undefined : periodFromKey(periodKey);
      const limit = exportListLimit(page?.limit);
      const after =
        page?.after === undefined
          ? undefined
          : {
              createdAt: validTimestamp(page.after.createdAt, "export artifact cursor createdAt"),
              artifactId: requiredIdentifier(page.after.artifactId, "export artifact cursor ID"),
            };
      const predicates = ["tenant_id = ?1", "schedule_id = ?2", "upload_state = 'complete'"];
      const params: unknown[] = [tenant, schedule];
      if (period !== undefined) {
        params.push(period.key);
        predicates.push(`period_key = ?${String(params.length)}`);
      }
      if (after !== undefined) {
        params.push(after.createdAt, after.artifactId);
        const createdAtParameter = params.length - 1;
        const artifactIdParameter = params.length;
        predicates.push(
          `(created_at < ?${String(createdAtParameter)} OR ` +
            `(created_at = ?${String(createdAtParameter)} AND artifact_id < ?${String(artifactIdParameter)}))`,
        );
      }
      params.push(limit);
      const rows = await database.all({
        sql: `
          SELECT tenant_id, artifact_id, schedule_id, period_key, kind,
                 r2_key, filename, content_type, byte_length, created_at
          FROM export_artifact
          WHERE ${predicates.join(" AND ")}
          ORDER BY created_at DESC, artifact_id DESC
          LIMIT ?${String(params.length)}
        `,
        params,
      });
      return rows.map((row) => artifactFromRow(row, tenant));
    },
  };

  return {
    ...schedules,
    ...artifacts,

    async getSchedule(tenantId, scheduleId) {
      const tenant = requiredTenant(tenantId);
      const schedule = requiredIdentifier(scheduleId, "export schedule ID");
      const row = await database.first({
        sql: `
          SELECT
            tenant_id, schedule_id, scope_kind, policy_domain,
            cadence_unit, cadence_interval, at_utc, weekday, day_of_month,
            anchor_at, enabled, last_completed_period_end, email_channel_id,
            output_format, created_at, updated_at
          FROM export_schedule
          WHERE tenant_id = ?1 AND schedule_id = ?2
        `,
        params: [tenant, schedule],
      });
      return row === null ? null : scheduleFromRow(row, tenant);
    },

    async createSchedule(tenantId, schedule, createdAt = now().toISOString()) {
      const tenant = requiredTenant(tenantId);
      const validated = validateScheduleForTenant(schedule, tenant);
      const created = validTimestamp(createdAt, "export createdAt");
      const row = await database.first({
        sql: `
          INSERT INTO export_schedule (
            tenant_id, schedule_id, scope_kind, policy_domain,
            cadence_unit, cadence_interval, at_utc, weekday, day_of_month,
            anchor_at, enabled, last_completed_period_end, email_channel_id,
            created_at, updated_at, output_format
          ) VALUES (
            ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?14, ?15
          )
          RETURNING tenant_id, schedule_id, scope_kind, policy_domain,
                    cadence_unit, cadence_interval, at_utc, weekday,
                    day_of_month, anchor_at, enabled,
                    last_completed_period_end, email_channel_id,
                    output_format, created_at, updated_at
        `,
        params: [...scheduleParams(tenant, validated, created), validated.outputFormat ?? null],
      });
      if (row === null) throw new Error("export schedule was not stored");
      return scheduleFromRow(row, tenant);
    },

    async replaceSchedule(tenantId, schedule, updatedAt = now().toISOString()) {
      const tenant = requiredTenant(tenantId);
      const validated = validateScheduleForTenant(schedule, tenant);
      const updated = validTimestamp(updatedAt, "export updatedAt");
      const row = await database.first({
        sql: `
          UPDATE export_schedule
          SET scope_kind = ?3, policy_domain = ?4,
              cadence_unit = ?5, cadence_interval = ?6, at_utc = ?7,
              weekday = ?8, day_of_month = ?9, anchor_at = ?10,
              enabled = ?11, last_completed_period_end = ?12,
              email_channel_id = ?13, updated_at = ?14
          WHERE tenant_id = ?1 AND schedule_id = ?2
          RETURNING tenant_id, schedule_id, scope_kind, policy_domain,
                    cadence_unit, cadence_interval, at_utc, weekday,
                    day_of_month, anchor_at, enabled,
                    last_completed_period_end, email_channel_id,
                    output_format, created_at, updated_at
        `,
        params: replaceScheduleParams(tenant, validated, updated),
      });
      return row === null ? null : scheduleFromRow(row, tenant);
    },

    async removeSchedule(tenantId, scheduleId) {
      const tenant = requiredTenant(tenantId);
      const schedule = requiredIdentifier(scheduleId, "export schedule ID");
      const results = await database.batch([
        {
          sql: `
            DELETE FROM export_artifact
            WHERE tenant_id = ?1 AND schedule_id = ?2
              AND EXISTS (
                SELECT 1 FROM export_schedule
                WHERE tenant_id = ?1 AND schedule_id = ?2
              )
            RETURNING r2_key
          `,
          params: [tenant, schedule],
        },
        {
          sql: `
            DELETE FROM export_run
            WHERE tenant_id = ?1 AND schedule_id = ?2
              AND EXISTS (
                SELECT 1 FROM export_schedule
                WHERE tenant_id = ?1 AND schedule_id = ?2
              )
          `,
          params: [tenant, schedule],
        },
        {
          sql: `
            DELETE FROM export_schedule
            WHERE tenant_id = ?1 AND schedule_id = ?2
            RETURNING tenant_id, schedule_id
          `,
          params: [tenant, schedule],
        },
      ]);
      const removedSchedule = results[2]?.[0];
      if (removedSchedule === undefined) return false;
      assertTenantRow(removedSchedule, tenant, "export schedule deletion");

      const artifactKeys = (results[0] ?? []).flatMap((row) =>
        typeof row.r2_key === "string" && row.r2_key.length > 0 ? [row.r2_key] : [],
      );
      for (let offset = 0; offset < artifactKeys.length; offset += MAX_R2_DELETE_BATCH_KEYS) {
        try {
          await archive.delete(artifactKeys.slice(offset, offset + MAX_R2_DELETE_BATCH_KEYS));
        } catch {
          // D1 is authoritative; failed best-effort cleanup can leave unreachable R2 bytes.
        }
      }
      return true;
    },

    async listRuns(tenantId, scheduleId, page) {
      const tenant = requiredTenant(tenantId);
      const schedule = requiredIdentifier(scheduleId, "export schedule ID");
      const limit = exportListLimit(page?.limit);
      const after =
        page?.after === undefined
          ? undefined
          : {
              periodEnd: validTimestamp(page.after.periodEnd, "export run cursor periodEnd"),
              periodKey: periodFromKey(page.after.periodKey).key,
            };
      const rows = await database.all({
        sql:
          after === undefined
            ? `
                SELECT tenant_id, schedule_id, period_key, period_start, period_end,
                       state, claimed_at, completed_at, failed_at, failure_detail
                FROM export_run
                WHERE tenant_id = ?1 AND schedule_id = ?2
                ORDER BY period_end DESC, period_key DESC
                LIMIT ?3
              `
            : `
                SELECT tenant_id, schedule_id, period_key, period_start, period_end,
                       state, claimed_at, completed_at, failed_at, failure_detail
                FROM export_run
                WHERE tenant_id = ?1 AND schedule_id = ?2
                  AND (period_end < ?3 OR (period_end = ?3 AND period_key < ?4))
                ORDER BY period_end DESC, period_key DESC
                LIMIT ?5
              `,
        params:
          after === undefined
            ? [tenant, schedule, limit]
            : [tenant, schedule, after.periodEnd, after.periodKey, limit],
      });
      return rows.map((row) => runFromRow(row, tenant));
    },
  };
}

async function putGeneratedArtifact(
  archive: R2Bucket,
  key: string,
  body: ReadableStream<Uint8Array>,
  options: R2PutOptions & R2MultipartOptions,
): Promise<R2Object> {
  const reader = body.getReader();
  let buffer = new Uint8Array(R2_MULTIPART_PART_BYTES);
  let buffered = 0;
  let multipart: R2MultipartUpload | null = null;
  const parts: R2UploadedPart[] = [];

  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;

      let offset = 0;
      while (offset < next.value.byteLength) {
        if (buffered === buffer.byteLength) {
          multipart ??= await archive.createMultipartUpload(key, options);
          parts.push(await uploadExportPart(multipart, parts.length + 1, buffer));
          buffer = new Uint8Array(R2_MULTIPART_PART_BYTES);
          buffered = 0;
        }
        const copied = Math.min(buffer.byteLength - buffered, next.value.byteLength - offset);
        buffer.set(next.value.subarray(offset, offset + copied), buffered);
        buffered += copied;
        offset += copied;
      }
    }

    if (multipart === null) {
      return await archive.put(key, buffer.subarray(0, buffered), options);
    }
    if (buffered > 0) {
      parts.push(await uploadExportPart(multipart, parts.length + 1, buffer.subarray(0, buffered)));
    }
    return await multipart.complete(parts);
  } catch (error) {
    if (multipart !== null) {
      try {
        await multipart.abort();
      } catch {
        // Preserve the upload failure. Abandoned multipart uploads expire.
      }
    }
    try {
      await reader.cancel();
    } catch {
      // Preserve the upload failure; cancelling only releases the producer.
    }
    throw error;
  } finally {
    reader.releaseLock();
  }
}

async function uploadExportPart(
  multipart: R2MultipartUpload,
  partNumber: number,
  bytes: Uint8Array,
): Promise<R2UploadedPart> {
  if (partNumber > R2_MULTIPART_MAX_PARTS) {
    throw new Error("export artifact exceeds the R2 multipart part limit");
  }
  return multipart.uploadPart(partNumber, bytes);
}

function scheduleParams(
  tenant: string,
  schedule: ExportSchedule,
  timestamp: string,
): readonly unknown[] {
  return [
    tenant,
    schedule.scheduleId,
    schedule.scope.kind,
    schedule.scope.kind === "policy-domain" ? schedule.scope.policyDomain : null,
    schedule.cadence.unit,
    schedule.cadence.interval,
    schedule.cadence.atUtc,
    schedule.cadence.unit === "week" ? schedule.cadence.weekday : null,
    schedule.cadence.unit === "month" ? schedule.cadence.dayOfMonth : null,
    schedule.anchorAt,
    schedule.enabled ? 1 : 0,
    schedule.lastCompletedPeriodEnd,
    schedule.emailChannelId,
    timestamp,
  ];
}

function replaceScheduleParams(
  tenant: string,
  schedule: ExportSchedule,
  timestamp: string,
): readonly unknown[] {
  return [
    tenant,
    schedule.scheduleId,
    schedule.scope.kind,
    schedule.scope.kind === "policy-domain" ? schedule.scope.policyDomain : null,
    schedule.cadence.unit,
    schedule.cadence.interval,
    schedule.cadence.atUtc,
    schedule.cadence.unit === "week" ? schedule.cadence.weekday : null,
    schedule.cadence.unit === "month" ? schedule.cadence.dayOfMonth : null,
    schedule.anchorAt,
    schedule.enabled ? 1 : 0,
    schedule.lastCompletedPeriodEnd,
    schedule.emailChannelId,
    timestamp,
  ];
}

function validateScheduleForTenant(schedule: ExportSchedule, tenant: string): ExportSchedule {
  const validated = validateExportSchedule(schedule);
  if (validated.tenantId !== tenant) {
    throw new Error("export schedule crossed its tenant boundary");
  }
  return validated;
}

function scheduleFromRow(row: Record<string, unknown>, tenant: string): ExportSchedule {
  assertTenantRow(row, tenant, "export schedule");
  const scheduleId = row.schedule_id;
  const scopeKind = row.scope_kind;
  const policyDomain = row.policy_domain;
  const cadenceUnit = row.cadence_unit;
  const cadenceInterval = row.cadence_interval;
  const atUtc = row.at_utc;
  const weekday = row.weekday;
  const dayOfMonth = row.day_of_month;
  const anchorAt = row.anchor_at;
  const enabled = row.enabled;
  const lastCompletedPeriodEnd = row.last_completed_period_end;
  const emailChannelId = row.email_channel_id;
  const outputFormat = row.output_format;
  if (
    typeof scheduleId !== "string" ||
    (scopeKind !== "all-domains" && scopeKind !== "policy-domain") ||
    (typeof policyDomain !== "string" && policyDomain !== null) ||
    (cadenceUnit !== "day" && cadenceUnit !== "week" && cadenceUnit !== "month") ||
    typeof cadenceInterval !== "number" ||
    typeof atUtc !== "string" ||
    (weekday !== null && typeof weekday !== "number") ||
    (dayOfMonth !== null && typeof dayOfMonth !== "number") ||
    typeof anchorAt !== "string" ||
    (enabled !== 0 && enabled !== 1) ||
    (lastCompletedPeriodEnd !== null && typeof lastCompletedPeriodEnd !== "string") ||
    (outputFormat !== null && !isExportArtifactKind(outputFormat)) ||
    (emailChannelId !== null &&
      (typeof emailChannelId !== "string" || !CHANNEL_ID.test(emailChannelId)))
  ) {
    throw new Error("export schedule row is invalid");
  }
  const scope: ExportSchedule["scope"] =
    scopeKind === "all-domains"
      ? { kind: "all-domains" }
      : typeof policyDomain === "string"
        ? { kind: "policy-domain", policyDomain }
        : invalidScheduleRow();
  let cadence: ExportSchedule["cadence"];
  if (cadenceUnit === "day") {
    if (weekday !== null || dayOfMonth !== null) invalidScheduleRow();
    cadence = { unit: "day", interval: cadenceInterval, atUtc };
  } else if (cadenceUnit === "week") {
    if (typeof weekday !== "number" || dayOfMonth !== null) {
      invalidScheduleRow();
    }
    cadence = {
      unit: "week",
      interval: cadenceInterval,
      atUtc,
      weekday,
    };
  } else {
    if (weekday !== null || typeof dayOfMonth !== "number") {
      invalidScheduleRow();
    }
    cadence = {
      unit: "month",
      interval: cadenceInterval,
      atUtc,
      dayOfMonth,
    };
  }
  const candidate = {
    scheduleId,
    tenantId: tenant,
    scope,
    cadence,
    anchorAt,
    enabled: enabled === 1,
    lastCompletedPeriodEnd,
    emailChannelId,
    ...(outputFormat === null ? {} : { outputFormat }),
  };
  try {
    return validateExportSchedule(candidate);
  } catch (error) {
    if (
      !(error instanceof Error) ||
      error.message !== "export lastCompletedPeriodEnd is not a cadence boundary" ||
      lastCompletedPeriodEnd === null ||
      lastCompletedPeriodEnd.slice(0, 10) <= anchorAt.slice(0, 10) ||
      lastCompletedPeriodEnd.slice(11, 16) === atUtc
    ) {
      throw error;
    }
    const recoveredBoundary = new Date(lastCompletedPeriodEnd);
    const hour = Number(atUtc.slice(0, 2));
    const minute = Number(atUtc.slice(3, 5));
    if (
      !Number.isFinite(recoveredBoundary.getTime()) ||
      !Number.isInteger(hour) ||
      !Number.isInteger(minute)
    ) {
      throw error;
    }
    recoveredBoundary.setUTCHours(hour, minute, 0, 0);
    try {
      return validateExportSchedule({
        ...candidate,
        lastCompletedPeriodEnd: recoveredBoundary.toISOString(),
      });
    } catch {
      throw error;
    }
  }
}

function invalidScheduleRow(): never {
  throw new Error("export schedule row is invalid");
}

function runFromRow(row: Record<string, unknown>, tenant: string): ExportRun {
  assertTenantRow(row, tenant, "export run");
  if (
    typeof row.schedule_id !== "string" ||
    typeof row.period_key !== "string" ||
    typeof row.period_start !== "string" ||
    typeof row.period_end !== "string" ||
    !isRunState(row.state) ||
    typeof row.claimed_at !== "string" ||
    (row.completed_at !== null && typeof row.completed_at !== "string") ||
    (row.failed_at !== null && typeof row.failed_at !== "string") ||
    (row.failure_detail !== null && typeof row.failure_detail !== "string")
  ) {
    throw new Error("export run row is invalid");
  }
  return {
    tenantId: tenant,
    scheduleId: row.schedule_id,
    periodKey: row.period_key,
    periodStart: row.period_start,
    periodEnd: row.period_end,
    state: row.state,
    claimedAt: row.claimed_at,
    completedAt: row.completed_at,
    failedAt: row.failed_at,
    failureDetail: row.failure_detail,
  };
}

function artifactFromRow(row: Record<string, unknown>, tenant: string): StoredExportArtifact {
  assertTenantRow(row, tenant, "export artifact");
  const artifactRow = row as unknown as ExportArtifactRow;
  if (
    typeof artifactRow.artifact_id !== "string" ||
    typeof artifactRow.schedule_id !== "string" ||
    typeof artifactRow.period_key !== "string" ||
    !isExportArtifactKind(artifactRow.kind) ||
    typeof artifactRow.r2_key !== "string" ||
    typeof artifactRow.filename !== "string" ||
    typeof artifactRow.content_type !== "string" ||
    (artifactRow.byte_length !== null &&
      (!Number.isSafeInteger(artifactRow.byte_length) || artifactRow.byte_length < 0)) ||
    typeof artifactRow.created_at !== "string"
  ) {
    throw new Error("export artifact row is invalid");
  }
  return {
    artifactId: artifactRow.artifact_id,
    tenantId: tenant,
    scheduleId: artifactRow.schedule_id,
    periodKey: artifactRow.period_key,
    kind: artifactRow.kind,
    filename: artifactRow.filename,
    contentType: artifactRow.content_type,
    byteLength: artifactRow.byte_length,
    createdAt: artifactRow.created_at,
  };
}

function periodFromKey(value: string): ExportPeriod {
  if (typeof value !== "string") throw new Error("export period key is invalid");
  const [start, end, extra] = value.split("/");
  if (extra !== undefined || start === undefined || end === undefined) {
    throw new Error("export period key is invalid");
  }
  return canonicalExportPeriod({ key: value, start, end });
}

function requiredTenant(value: string): string {
  return requiredIdentifier(value, "tenant ID");
}

function stringValue(value: unknown, label: string): string {
  if (typeof value !== "string") throw new Error(`${label} is invalid`);
  return value;
}

function requiredIdentifier(value: string, label: string): string {
  const normalized = value.trim();
  if (!SAFE_IDENTIFIER.test(normalized)) {
    throw new Error(`${label} is invalid`);
  }
  return normalized;
}

function exportListLimit(value: number | undefined): number {
  const limit = value ?? DEFAULT_EXPORT_LIST_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1_000) {
    throw new Error("export list limit is invalid");
  }
  return limit;
}

function dueExportListLimit(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 16) {
    throw new Error("export due list limit is invalid");
  }
  return value;
}

function assertR2CustomMetadataSize(metadata: Record<string, string>): void {
  const encoder = new TextEncoder();
  const byteLength = Object.entries(metadata).reduce(
    (total, [key, value]) =>
      total + encoder.encode(key).byteLength + encoder.encode(value).byteLength,
    0,
  );
  if (byteLength > MAX_R2_CUSTOM_METADATA_BYTES) {
    throw new Error("export artifact custom metadata exceeds the R2 limit");
  }
}

function validTimestamp(value: string, label: string): string {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) {
    throw new Error(`${label} is invalid`);
  }
  return new Date(Date.parse(value)).toISOString();
}

function boundedDetail(value: string): string {
  const detail = value.trim();
  if (detail === "") return "Scheduled export failed.";
  return detail.slice(0, MAX_FAILURE_DETAIL_LENGTH);
}

function validScheduledExportDeliveryAttempt(
  attempt: ScheduledExportDeliveryAttempt,
  scheduleId: string,
  periodKey: string,
): void {
  if (
    attempt.eventId !== null ||
    attempt.digestId !== null ||
    attempt.notificationId !== scheduledExportNotificationId(scheduleId, periodKey) ||
    !CHANNEL_ID.test(attempt.channelId) ||
    attempt.attemptNumber !== 1 ||
    (attempt.outcome !== "delivered" &&
      attempt.outcome !== "retryable-failure" &&
      attempt.outcome !== "permanent-failure") ||
    (attempt.statusCode !== null &&
      (!Number.isSafeInteger(attempt.statusCode) ||
        attempt.statusCode < 100 ||
        attempt.statusCode > 599))
  ) {
    throw new Error("scheduled export delivery attempt is invalid");
  }
}

function persistedAttemptDetail(attempt: ScheduledExportDeliveryAttempt): string | null {
  if (attempt.outcome === "delivered") return null;
  if (attempt.statusCode !== null)
    return `Delivery channel returned HTTP ${String(attempt.statusCode)}.`;
  return attempt.outcome === "permanent-failure"
    ? "Scheduled export delivery failed permanently."
    : "Scheduled export delivery failed and may be retried.";
}

function assertTenantRow(row: Record<string, unknown>, tenant: string, context: string): void {
  if (row.tenant_id !== tenant) {
    throw new Error(`${context} crossed its tenant boundary`);
  }
}

function isRunState(value: unknown): value is ExportRunState {
  return value === "running" || value === "completed" || value === "failed";
}

async function stableArtifactId(
  descriptor: Readonly<{
    tenantId: string;
    scheduleId: string;
    periodKey: string;
    kind: string;
  }>,
): Promise<string> {
  const input = new TextEncoder().encode(
    `${descriptor.tenantId}\u0000${descriptor.scheduleId}\u0000${descriptor.periodKey}\u0000${descriptor.kind}`,
  );
  const digest = await crypto.subtle.digest("SHA-256", input);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function artifactKey(
  descriptor: Readonly<{
    tenantId: string;
    scheduleId: string;
    periodKey: string;
    kind: string;
  }>,
  artifactId: string,
  claimToken: string,
): string {
  return [
    "exports",
    encodeURIComponent(descriptor.tenantId),
    encodeURIComponent(descriptor.scheduleId),
    encodeURIComponent(descriptor.periodKey),
    encodeURIComponent(claimToken),
    `${descriptor.kind}-${artifactId}`,
  ].join("/");
}
