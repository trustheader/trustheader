import { isValidAlertChannelTarget } from "../alerting/channel-target";
import { isApprovedAlertChannelTarget } from "../alerting/channels/approval";
import { parseAlertRuleConfig } from "../alerting/engine";
import {
  type AlertDeliveryAttempt,
  type AlertHistoryEntry,
  type AlertRepository,
  type AlertRuleRecord,
  isCanonicalTimestamp,
  validNewAttempt,
} from "../alerting/repository";
import type { AlertSeverity } from "../shared/types";
import { chunkArray } from "./d1-chunks";
import type {
  AlertApiStore,
  AlertAttemptOutcome,
  AlertChannelKind,
  AlertChannelRecord,
  AlertDigestRecord,
  AlertRulePatch,
  DeletedAlertChannel,
  NewAlertChannel,
} from "./alerts";

export class AlertChannelConflictError extends Error {
  constructor(message = "Delivery channel already exists") {
    super(message);
    this.name = "AlertChannelConflictError";
  }
}

export class AlertValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AlertValidationError";
  }
}

export interface AlertStoreQuery {
  readonly sql: string;
  readonly params: readonly (string | number | null)[];
}

export interface AlertStoreDatabase {
  all(query: AlertStoreQuery): Promise<readonly Record<string, unknown>[]>;
  first(query: AlertStoreQuery): Promise<Record<string, unknown> | null>;
  /** The database adapter must execute every query atomically, in order. */
  batch(
    queries: readonly AlertStoreQuery[],
  ): Promise<readonly (readonly Record<string, unknown>[])[]>;
}

export function createD1AlertStoreDatabase(database: D1Database): AlertStoreDatabase {
  return {
    async all(query): Promise<readonly Record<string, unknown>[]> {
      const result = await database
        .prepare(query.sql)
        .bind(...query.params)
        .all();
      return result.results;
    },
    first(query): Promise<Record<string, unknown> | null> {
      return database
        .prepare(query.sql)
        .bind(...query.params)
        .first();
    },
    async batch(queries) {
      const results = await database.batch<Record<string, unknown>>(
        queries.map((query) => database.prepare(query.sql).bind(...query.params)),
      );
      return results.map((result) => result.results);
    },
  };
}

export function createAlertChannelTestAttemptStore(database: AlertStoreDatabase): {
  appendAttempt(tenantId: string, attempt: AlertDeliveryAttempt): Promise<AlertDeliveryAttempt>;
} {
  return {
    async appendAttempt(tenantId, attempt) {
      const tenant = requiredTenant(tenantId);
      validNewAttempt(attempt);
      if (attempt.eventId !== null || attempt.digestId !== null) {
        throw new Error("alert test attempt is invalid");
      }
      const [attemptRows = [], channelRows = []] = await database.batch([
        {
          sql: `
            INSERT INTO alert_delivery_attempt (
              tenant_id, attempt_id, event_id, digest_id, channel_id,
              attempt_number, at, outcome, status_code, detail, idempotency_key
            )
            SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
            WHERE EXISTS (
              SELECT 1
              FROM alert_channel
              WHERE tenant_id = ? AND channel_id = ?
            )
            RETURNING
              tenant_id, attempt_id, event_id, digest_id, channel_id,
              attempt_number, at, outcome, status_code, detail, idempotency_key
          `,
          params: [
            tenant,
            attempt.attemptId,
            attempt.eventId,
            attempt.digestId,
            attempt.channelId,
            attempt.attemptNumber,
            attempt.at,
            attempt.outcome,
            attempt.statusCode,
            attempt.detail,
            attempt.idempotencyKey ?? null,
            tenant,
            attempt.channelId,
          ],
        },
        {
          sql: `
            UPDATE alert_channel
            SET
              last_attempt_at = CASE
                WHEN last_attempt_at IS NULL OR last_attempt_at <= ?3
                  THEN ?3
                ELSE last_attempt_at
              END,
              last_outcome = CASE
                WHEN last_attempt_at IS NULL OR last_attempt_at <= ?3
                  THEN ?4
                ELSE last_outcome
              END
            WHERE tenant_id = ?1 AND channel_id = ?2
            RETURNING tenant_id, channel_id
          `,
          params: [tenant, attempt.channelId, attempt.at, attempt.outcome],
        },
      ]);
      if (attemptRows.length !== 1 || channelRows.length !== 1) {
        throw new Error("alert test attempt could not update its channel");
      }
      assertTenantRow(channelRows[0] ?? {}, tenant, "alert channel test update");
      return attemptFromRow(attemptRows[0] ?? {}, tenant);
    },
  };
}

export interface AlertTestChannel {
  readonly channelId: string;
  readonly kind: AlertChannelKind;
  readonly target: string;
}

export interface AlertChannelTestDelivery {
  test(tenantId: string, channel: AlertTestChannel): Promise<AlertDeliveryAttempt>;
}

export interface AlertApiStoreOptions {
  readonly now?: () => Date;
  /** Exact approved hosts for newly enabled webhook and chat channels. */
  readonly approvedExternalHosts?: ReadonlySet<string>;
}

type AlertReadRepository = Pick<AlertRepository, "listRules" | "listHistory">;

export function createAlertApiStore(
  database: AlertStoreDatabase,
  repository: AlertReadRepository,
  testDelivery: AlertChannelTestDelivery,
  options: AlertApiStoreOptions = {},
): AlertApiStore {
  const currentTime = options.now ?? (() => new Date());
  const approvedExternalHosts = options.approvedExternalHosts ?? new Set<string>();
  return {
    listRules(tenantId): Promise<readonly AlertRuleRecord[]> {
      return repository.listRules(requiredTenant(tenantId));
    },

    async updateRule(tenantId, ruleId, patch): Promise<AlertRuleRecord | null> {
      const tenant = requiredTenant(tenantId);
      if (!positiveInteger(ruleId)) throw new Error("alert rule ID is invalid");
      const currentRow = await database.first({
        sql: `
          SELECT tenant_id, id, rule_type, subject_domain, config_json, is_enabled
          FROM alert_rule
          WHERE tenant_id = ? AND id = ?
        `,
        params: [tenant, ruleId],
      });
      if (currentRow === null) return null;
      const current = ruleFromRow(currentRow, tenant);
      const mutation = mergedRule(current, patch);
      validateNoReportMutation(current, mutation);
      const updatedAt = currentTime().toISOString();
      const updated = await database.first({
        sql: `
          UPDATE alert_rule
          SET config_json = ?2, is_enabled = ?3, updated_at = ?4
          WHERE tenant_id = ?1 AND id = ?5
          RETURNING tenant_id, id
        `,
        params: [
          tenant,
          JSON.stringify(mutation.config),
          mutation.enabled ? 1 : 0,
          updatedAt,
          ruleId,
        ],
      });
      if (updated === null) throw new Error("alert rule not found");
      assertTenantRow(updated, tenant, "alert rule update");
      return {
        ...current,
        enabled: mutation.enabled,
        severity: mutation.severity,
        config: mutation.config,
      };
    },

    async listChannels(tenantId): Promise<readonly AlertChannelRecord[]> {
      const tenant = requiredTenant(tenantId);
      const rows = await database.all({
        sql: `
          SELECT
            tenant_id, channel_id, kind, enabled, target, created_at,
            last_attempt_at, last_outcome
          FROM alert_channel
          WHERE tenant_id = ?
          ORDER BY channel_id
        `,
        params: [tenant],
      });
      return rows.map((row) => publicChannelFromRow(row, tenant));
    },

    async createChannel(tenantId, input): Promise<AlertChannelRecord> {
      const tenant = requiredTenant(tenantId);
      validNewChannel(input, approvedExternalHosts);
      const createdAt = currentTime().toISOString();
      let row: Record<string, unknown> | null;
      try {
        row = await database.first({
          sql: `
            INSERT INTO alert_channel (
              tenant_id, channel_id, kind, enabled, target, created_at,
              last_attempt_at, last_outcome
            ) VALUES (?, ?, ?, 1, ?, ?, NULL, NULL)
            RETURNING
              tenant_id, channel_id, kind, enabled, target, created_at,
              last_attempt_at, last_outcome
          `,
          params: [tenant, input.channelId, input.kind, input.target, createdAt],
        });
      } catch (error) {
        if (isUniqueConstraintError(error)) {
          throw new AlertChannelConflictError("Delivery channel already exists");
        }
        throw error;
      }
      if (row === null) throw new Error("alert channel insert returned no row");
      return publicChannelFromRow(row, tenant);
    },

    async deleteChannel(tenantId, channelId): Promise<DeletedAlertChannel | null> {
      const tenant = requiredTenant(tenantId);
      if (!validChannelId(channelId)) throw new Error("alert channel ID is invalid");
      const enabledNoReport = await database.first({
        sql: `
          SELECT tenant_id, id
          FROM alert_rule
          WHERE tenant_id = ?1
            AND rule_type = 'no-report'
            AND is_enabled = 1
            AND EXISTS (
              SELECT 1 FROM alert_channel
              WHERE alert_channel.tenant_id = alert_rule.tenant_id
                AND alert_channel.channel_id = ?2
            )
            AND json_array_length(json_extract(config_json, '$.channelIds')) = 1
            AND EXISTS (
              SELECT 1 FROM json_each(json_extract(config_json, '$.channelIds'))
              WHERE value = ?2
            )
          LIMIT 1
        `,
        params: [tenant, channelId],
      });
      if (enabledNoReport !== null) {
        assertTenantRow(enabledNoReport, tenant, "enabled no-report rule");
        throw new AlertValidationError(
          "an enabled no-report rule must retain at least one delivery channel",
        );
      }
      const updatedAt = currentTime().toISOString();
      const [detachedRows = [], deletedRows = []] = await database.batch([
        {
          sql: `
            UPDATE alert_rule
            SET
              config_json = json_remove(
                json_set(
                  config_json,
                  '$.channelIds',
                  json(COALESCE((
                    SELECT json_group_array(value)
                    FROM json_each(
                      CASE
                        WHEN json_type(config_json, '$.channelIds') = 'array'
                          THEN json_extract(config_json, '$.channelIds')
                        WHEN json_type(config_json, '$.channels') = 'array'
                          THEN json_extract(config_json, '$.channels')
                        ELSE json_array()
                      END
                    )
                    WHERE value <> ?2
                  ), '[]'))
                ),
                '$.channels'
              ),
              updated_at = ?3
            WHERE tenant_id = ?1
              AND EXISTS (
                SELECT 1 FROM alert_channel
                WHERE tenant_id = ?1 AND channel_id = ?2
              )
              AND EXISTS (
                SELECT 1
                FROM json_each(
                  CASE
                    WHEN json_type(config_json, '$.channelIds') = 'array'
                      THEN json_extract(config_json, '$.channelIds')
                    WHEN json_type(config_json, '$.channels') = 'array'
                      THEN json_extract(config_json, '$.channels')
                    ELSE json_array()
                  END
                )
                WHERE value = ?2
              )
            RETURNING tenant_id, id
          `,
          params: [tenant, channelId, updatedAt],
        },
        {
          sql: `
            DELETE FROM alert_channel
            WHERE tenant_id = ? AND channel_id = ?
            RETURNING
              tenant_id, channel_id, kind, enabled, target, created_at,
              last_attempt_at, last_outcome
          `,
          params: [tenant, channelId],
        },
      ]);
      const deletedRow = deletedRows[0];
      if (deletedRow === undefined) return null;
      if (deletedRows.length !== 1) {
        throw new Error("alert channel delete returned multiple rows");
      }
      const detachedFromRules = detachedRows.map((row) => {
        assertTenantRow(row, tenant, "alert rule detachment");
        if (!positiveInteger(row.id)) {
          throw new Error("alert rule detachment returned an invalid ID");
        }
        return row.id;
      });
      detachedFromRules.sort((left, right) => left - right);
      return {
        channel: publicChannelFromRow(deletedRow, tenant),
        detachedFromRules,
      };
    },

    async testChannel(tenantId, channelId): Promise<AlertDeliveryAttempt | null> {
      const tenant = requiredTenant(tenantId);
      if (!validChannelId(channelId)) throw new Error("alert channel ID is invalid");
      const row = await database.first({
        sql: `
          SELECT tenant_id, channel_id, kind, target
          FROM alert_channel
          WHERE tenant_id = ? AND channel_id = ?
        `,
        params: [tenant, channelId],
      });
      if (row === null) return null;
      const channel = testChannelFromRow(row, tenant);
      const attempt = await testDelivery.test(tenant, channel);
      if (
        attempt.channelId !== channel.channelId ||
        attempt.eventId !== null ||
        attempt.digestId !== null ||
        attempt.detail?.includes(channel.target) === true
      ) {
        throw new Error("alert test delivery returned an invalid attempt");
      }
      return attempt;
    },

    listHistory(tenantId, query): Promise<readonly AlertHistoryEntry[]> {
      return repository.listHistory(requiredTenant(tenantId), query);
    },

    async listDigests(tenantId, limit): Promise<readonly AlertDigestRecord[]> {
      const tenant = requiredTenant(tenantId);
      const pageSize = boundedLimit(limit);
      const rows = await database.all({
        sql: `
          SELECT
            tenant_id, digest_id, channel_id, period_start, period_end, state
          FROM alert_digest
          WHERE tenant_id = ? AND state != 'open'
          ORDER BY period_end DESC, digest_id DESC
          LIMIT ?
        `,
        params: [tenant, pageSize],
      });
      const digests = rows.map((row) => digestFromRow(row, tenant));
      if (digests.length === 0) return [];
      const digestIds = digests.map((digest) => digest.digestId);
      const memberRows: Record<string, unknown>[] = [];
      const attemptRows: Record<string, unknown>[] = [];
      for (const chunk of chunkArray(digestIds)) {
        const placeholders = chunk.map(() => "?").join(", ");
        const chunkMemberRows = await database.all({
          sql: `
            SELECT tenant_id, digest_id, event_id, channel_id
            FROM alert_digest_member
            WHERE tenant_id = ? AND digest_id IN (${placeholders})
            ORDER BY digest_id, event_id
          `,
          params: [tenant, ...chunk],
        });
        const chunkAttemptRows = await database.all({
          sql: `
            SELECT
              tenant_id, attempt_id, event_id, digest_id, channel_id,
              attempt_number, at, outcome, status_code, detail, idempotency_key
            FROM alert_delivery_attempt
            WHERE tenant_id = ? AND digest_id IN (${placeholders})
            ORDER BY at, attempt_number, attempt_id
          `,
          params: [tenant, ...chunk],
        });
        memberRows.push(...chunkMemberRows);
        attemptRows.push(...chunkAttemptRows);
      }
      const eventIdsByDigest = new Map<string, number[]>();
      for (const row of memberRows) {
        assertTenantRow(row, tenant, "alert digest member");
        if (
          typeof row.digest_id !== "string" ||
          typeof row.channel_id !== "string" ||
          row.channel_id !==
            digests.find((digest) => digest.digestId === row.digest_id)?.channelId ||
          !positiveInteger(row.event_id)
        ) {
          throw new Error("alert digest member query returned an invalid row");
        }
        const eventIds = eventIdsByDigest.get(row.digest_id) ?? [];
        eventIds.push(row.event_id);
        eventIdsByDigest.set(row.digest_id, eventIds);
      }
      const attemptsByDigest = new Map<string, AlertDeliveryAttempt[]>();
      for (const row of attemptRows) {
        const attempt = attemptFromRow(row, tenant);
        if (attempt.digestId === null || attempt.eventId !== null) {
          throw new Error("alert digest query returned an event attempt");
        }
        const attempts = attemptsByDigest.get(attempt.digestId) ?? [];
        attempts.push(attempt);
        attemptsByDigest.set(attempt.digestId, attempts);
      }
      return digests.map((digest) => ({
        ...digest,
        eventIds: eventIdsByDigest.get(digest.digestId) ?? [],
        attempts: attemptsByDigest.get(digest.digestId) ?? [],
      }));
    },
  };
}

function mergedRule(
  current: AlertRuleRecord,
  patch: AlertRulePatch,
): Pick<AlertRuleRecord, "enabled" | "severity" | "config"> {
  if (patch.enabled !== undefined && typeof patch.enabled !== "boolean") {
    throw new AlertValidationError("alert rule enabled state is invalid");
  }
  if (patch.severity !== undefined && !isSeverity(patch.severity)) {
    throw new AlertValidationError("alert rule severity is invalid");
  }
  if (patch.parameters !== undefined && !validParameters(patch.parameters)) {
    throw new AlertValidationError("alert rule parameters are invalid");
  }
  const severity = patch.severity ?? current.severity;
  const candidate = {
    ...current.config,
    ...(patch.delivery === undefined ? {} : { delivery: patch.delivery }),
    ...(patch.scope === undefined ? {} : { scope: patch.scope }),
    ...(patch.channelIds === undefined ? {} : { channelIds: patch.channelIds }),
    ...(patch.threshold === undefined ? {} : { threshold: patch.threshold }),
    parameters: {
      ...current.config.parameters,
      ...patch.parameters,
      severity,
    },
  };
  let config;
  try {
    config = parseAlertRuleConfig(JSON.stringify(candidate), severity);
  } catch (error) {
    throw new AlertValidationError(
      error instanceof Error ? error.message : "alert rule configuration is invalid",
    );
  }
  return {
    enabled: patch.enabled ?? current.enabled,
    severity,
    config,
  };
}

function ruleFromRow(row: Record<string, unknown>, tenantId: string): AlertRuleRecord {
  assertTenantRow(row, tenantId, "alert rule");
  if (
    !positiveInteger(row.id) ||
    typeof row.rule_type !== "string" ||
    row.rule_type.trim() === "" ||
    !nullableString(row.subject_domain) ||
    (domainScopedRuleTypes.has(row.rule_type) &&
      (row.subject_domain === null || row.subject_domain.trim() === "")) ||
    (!domainScopedRuleTypes.has(row.rule_type) && row.subject_domain !== null) ||
    typeof row.config_json !== "string" ||
    (row.is_enabled !== 0 && row.is_enabled !== 1)
  ) {
    throw new Error("alert rule query returned an invalid row");
  }
  const severity = severityFromConfig(row.config_json);
  return {
    ruleId: row.id,
    ruleType: row.rule_type,
    subjectDomain: row.subject_domain,
    enabled: row.is_enabled === 1,
    severity,
    config: parseAlertRuleConfig(row.config_json, severity),
  };
}

const domainScopedRuleTypes = new Set([
  "no-report",
  "lookalike",
  "bimi-expiry",
  "registration-change",
  "dependency-failure",
  "lockdown-drift",
  "dkim-selector-health",
  "mx-tls-expiry",
  "spf-budget-exhausted",
  "inbound-spoof-observed",
]);

function validateNoReportMutation(
  current: AlertRuleRecord,
  mutation: Pick<AlertRuleRecord, "enabled" | "config">,
): void {
  if (current.ruleType !== "no-report") return;
  const subject = current.subjectDomain;
  if (
    subject === undefined ||
    subject === null ||
    mutation.config.scope === "all" ||
    mutation.config.scope.length !== 1 ||
    mutation.config.scope[0] !== subject
  ) {
    throw new AlertValidationError("no-report rule scope must match its subject domain");
  }
  const interval = mutation.config.parameters.expectedReportIntervalSeconds;
  if (
    typeof interval !== "number" ||
    !Number.isSafeInteger(interval) ||
    interval < 1 ||
    interval > 31_536_000
  ) {
    throw new AlertValidationError(
      "expectedReportIntervalSeconds must be a whole number from 1 through 31536000",
    );
  }
  if (mutation.enabled && mutation.config.channelIds.length === 0) {
    throw new AlertValidationError(
      "an enabled no-report rule requires at least one delivery channel",
    );
  }
}

function publicChannelFromRow(row: Record<string, unknown>, tenantId: string): AlertChannelRecord {
  const channel = privateChannelFromRow(row, tenantId);
  if (
    (row.enabled !== 0 && row.enabled !== 1) ||
    typeof row.created_at !== "string" ||
    !nullableCanonicalTimestamp(row.last_attempt_at) ||
    !nullableOutcome(row.last_outcome)
  ) {
    throw new Error("alert channel query returned an invalid row");
  }
  return {
    channelId: channel.channelId,
    kind: channel.kind,
    enabled: row.enabled === 1,
    targetPreview: targetPreview(channel.kind, channel.target),
    ...(channel.kind === "email" ? { target: channel.target } : {}),
    createdAt: row.created_at,
    lastAttemptAt: row.last_attempt_at,
    lastOutcome: row.last_outcome,
  };
}

function privateChannelFromRow(row: Record<string, unknown>, tenantId: string): AlertTestChannel {
  assertTenantRow(row, tenantId, "alert channel");
  if (
    typeof row.channel_id !== "string" ||
    !validChannelId(row.channel_id) ||
    !isChannelKind(row.kind) ||
    typeof row.target !== "string"
  ) {
    throw new Error("alert channel query returned an invalid row");
  }
  return {
    channelId: row.channel_id,
    kind: row.kind,
    target: row.target,
  };
}

function testChannelFromRow(row: Record<string, unknown>, tenantId: string): AlertTestChannel {
  return privateChannelFromRow(row, tenantId);
}

function digestFromRow(row: Record<string, unknown>, tenantId: string): AlertDigestRecord {
  assertTenantRow(row, tenantId, "alert digest");
  if (
    typeof row.digest_id !== "string" ||
    row.digest_id.trim() === "" ||
    typeof row.channel_id !== "string" ||
    row.channel_id.trim() === "" ||
    typeof row.period_start !== "string" ||
    typeof row.period_end !== "string" ||
    (row.state !== "pending" && row.state !== "delivered" && row.state !== "failed")
  ) {
    throw new Error("alert digest query returned an invalid row");
  }
  return {
    digestId: row.digest_id,
    channelId: row.channel_id,
    periodStart: row.period_start,
    periodEnd: row.period_end,
    eventIds: [],
    state: row.state,
    attempts: [],
  };
}

function attemptFromRow(row: Record<string, unknown>, tenantId: string): AlertDeliveryAttempt {
  assertTenantRow(row, tenantId, "alert delivery attempt");
  if (
    typeof row.attempt_id !== "string" ||
    !nullablePositiveInteger(row.event_id) ||
    !nullableString(row.digest_id) ||
    typeof row.channel_id !== "string" ||
    !positiveInteger(row.attempt_number) ||
    row.attempt_number > 3 ||
    typeof row.at !== "string" ||
    !isAttemptOutcome(row.outcome) ||
    !nullableStatusCode(row.status_code) ||
    !nullableString(row.detail) ||
    !nullableString(row.idempotency_key) ||
    (row.event_id !== null && row.digest_id !== null)
  ) {
    throw new Error("alert delivery attempt query returned an invalid row");
  }
  return {
    attemptId: row.attempt_id,
    eventId: row.event_id,
    digestId: row.digest_id,
    channelId: row.channel_id,
    ...(row.idempotency_key === null ? {} : { idempotencyKey: row.idempotency_key }),
    attemptNumber: row.attempt_number,
    at: row.at,
    outcome: row.outcome,
    statusCode: row.status_code,
    detail: row.detail,
  };
}

function validNewChannel(
  channel: NewAlertChannel,
  approvedExternalHosts: ReadonlySet<string>,
): void {
  if (
    !validChannelId(channel.channelId) ||
    !isChannelKind(channel.kind) ||
    !isApprovedAlertChannelTarget(channel.kind, channel.target, approvedExternalHosts)
  ) {
    throw new AlertValidationError("delivery channel is invalid");
  }
}

function isUniqueConstraintError(error: unknown): boolean {
  return error instanceof Error && /unique constraint|primary key constraint/iu.test(error.message);
}

function targetPreview(kind: AlertChannelKind, target: string): string {
  if (!isValidAlertChannelTarget(kind, target)) {
    throw new Error("alert channel target is invalid");
  }
  if (kind === "email") {
    return `••••••••@${target.slice(target.lastIndexOf("@") + 1)}`;
  }
  return `${new URL(target).origin}/••••••••`;
}

function severityFromConfig(source: string): AlertSeverity {
  const parsed: unknown = JSON.parse(source);
  if (!isRecord(parsed)) throw new Error("alert rule config is invalid");
  const parameters = parsed.parameters;
  const severity =
    isRecord(parameters) && parameters.severity !== undefined
      ? parameters.severity
      : parsed.severity;
  return isSeverity(severity) ? severity : "info";
}

function requiredTenant(value: string): string {
  const tenant = value.trim();
  if (tenant === "") throw new Error("tenantId must not be empty");
  return tenant;
}

function boundedLimit(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 100) {
    throw new Error("alert digest limit must be from 1 through 100");
  }
  return value;
}

function assertTenantRow(row: Record<string, unknown>, tenantId: string, label: string): void {
  if (row.tenant_id !== tenantId) {
    throw new Error(`${label} crossed its tenant boundary`);
  }
}

function validChannelId(value: string): boolean {
  return value.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(value);
}

function isChannelKind(value: unknown): value is AlertChannelKind {
  return value === "webhook" || value === "email" || value === "slack" || value === "teams";
}

function isSeverity(value: unknown): value is AlertSeverity {
  return value === "critical" || value === "warn" || value === "info";
}

function validParameters(value: Readonly<Record<string, string | number | boolean>>): boolean {
  return (
    isRecord(value) &&
    Object.values(value).every(
      (item) =>
        typeof item === "string" ||
        typeof item === "boolean" ||
        (typeof item === "number" && Number.isFinite(item)),
    )
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function nullablePositiveInteger(value: unknown): value is number | null {
  return value === null || positiveInteger(value);
}

function nullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function nullableCanonicalTimestamp(value: unknown): value is string | null {
  return value === null || (typeof value === "string" && isCanonicalTimestamp(value));
}

function nullableOutcome(value: unknown): value is AlertAttemptOutcome | null {
  return value === null || isAttemptOutcome(value);
}

function isAttemptOutcome(value: unknown): value is AlertAttemptOutcome {
  return value === "delivered" || value === "retryable-failure" || value === "permanent-failure";
}

function nullableStatusCode(value: unknown): value is number | null {
  return (
    value === null ||
    (typeof value === "number" && Number.isSafeInteger(value) && value >= 100 && value <= 599)
  );
}
