import { parseDomain } from "../shared/domain";
import type { AlertSeverity } from "../shared/types";
import { type AlertAttemptOutcome, MAX_DELIVERY_ATTEMPTS } from "./delivery-attempt";
import { type AlertRuleConfigV1, parseAlertRuleConfig } from "./engine";
import { isOneDomainRule } from "./rule-catalogue";

export interface AlertQuery {
  readonly sql: string;
  readonly params: readonly (string | number | null)[];
}

export interface AlertDatabase {
  all(query: AlertQuery): Promise<readonly Record<string, unknown>[]>;
  first(query: AlertQuery): Promise<Record<string, unknown> | null>;
  /** Runs every query atomically, in order. */
  batch(queries: readonly AlertQuery[]): Promise<readonly (readonly Record<string, unknown>[])[]>;
}

export function createD1AlertDatabase(database: D1Database): AlertDatabase {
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

export interface AlertRuleRecord {
  readonly ruleId: number;
  readonly ruleType: string;
  readonly subjectDomain?: string | null;
  readonly enabled: boolean;
  readonly severity: AlertSeverity;
  readonly config: AlertRuleConfigV1;
}

export type AlertEventDeliveryState = "pending" | "delivered" | "digested" | "failed";

export interface AlertDeliveryAttempt {
  readonly attemptId: string;
  readonly eventId: number | null;
  readonly digestId: string | null;
  readonly channelId: string;
  readonly idempotencyKey?: string | null;
  readonly attemptNumber: number;
  readonly at: string;
  readonly outcome: AlertAttemptOutcome;
  readonly statusCode: number | null;
  readonly detail: string | null;
}

export interface NewAlertDeliveryAttempt extends AlertDeliveryAttempt {
  readonly destinationVersion?: number;
}

export interface AlertHistoryEntry {
  readonly eventId: number;
  readonly ruleId: number;
  readonly ruleType: string;
  readonly eventKey: string | null;
  readonly policyDomain: string | null;
  readonly eventType: string;
  readonly severity: AlertSeverity;
  readonly detail: string | null;
  readonly createdAt: string;
  readonly deliveryState: AlertEventDeliveryState;
  readonly attempts: readonly AlertDeliveryAttempt[];
}

/** Minimal persisted event shape needed to render one designed email template. */
export interface AlertTemplateTriggerEvent {
  readonly ruleId: number;
  readonly ruleType: string;
  readonly eventKey: string | null;
  readonly policyDomain: string | null;
  readonly eventType: string;
  readonly severity: AlertSeverity;
  readonly detail: string | null;
}

export interface AlertHistoryQuery {
  readonly offset?: number;
  readonly policyDomain?: string;
  readonly severity?: AlertSeverity;
  readonly limit: number;
}

export interface NewAlertEventRecord {
  readonly ruleId: number;
  readonly eventKey: string | null;
  readonly claimToken?: string | null;
  readonly policyDomain: string | null;
  readonly eventType: string;
  readonly severity: AlertSeverity;
  readonly detail: string | null;
  readonly createdAt: string;
  readonly deliveryState: AlertEventDeliveryState;
}

export interface NewDigestedAlertEventRecord extends NewAlertEventRecord {
  readonly deliveryState: "digested";
  readonly channelIds: readonly string[];
}

export interface NewImmediateAlertEventRecord extends NewAlertEventRecord {
  readonly deliveryState: "pending";
  readonly channelIds: readonly string[];
}

export interface AlertRepository {
  listRules(tenantId: string): Promise<readonly AlertRuleRecord[]>;
  listHistory(tenantId: string, query: AlertHistoryQuery): Promise<readonly AlertHistoryEntry[]>;
  findLatestEventForTypes(
    tenantId: string,
    eventTypes: readonly string[],
  ): Promise<AlertTemplateTriggerEvent | null>;
  createEvent(tenantId: string, event: NewAlertEventRecord): Promise<AlertHistoryEntry>;
  createImmediateEvent(
    tenantId: string,
    event: NewImmediateAlertEventRecord,
  ): Promise<AlertHistoryEntry>;
  createDigestedEvent(
    tenantId: string,
    event: NewDigestedAlertEventRecord,
  ): Promise<AlertHistoryEntry>;
  lastEvaluatedAt(
    tenantId: string,
    ruleId: number,
    policyDomain: string | null,
  ): Promise<string | null>;
  markEvaluated(
    tenantId: string,
    ruleId: number,
    policyDomain: string | null,
    evaluatedAt: string,
  ): Promise<void>;
  appendAttempt(tenantId: string, attempt: NewAlertDeliveryAttempt): Promise<AlertDeliveryAttempt>;
  setEventDeliveryState(
    tenantId: string,
    eventId: number,
    state: AlertEventDeliveryState,
    at: string,
  ): Promise<void>;
}

export function createAlertRepository(database: AlertDatabase): AlertRepository {
  return {
    async listRules(tenantId): Promise<readonly AlertRuleRecord[]> {
      const tenant = requiredTenant(tenantId);
      const rows = await database.all({
        sql: `
          SELECT tenant_id, id, rule_type, subject_domain, config_json, is_enabled
          FROM alert_rule
          WHERE tenant_id = ?
          ORDER BY id
        `,
        params: [tenant],
      });
      return rows.map((row) => ruleFromRow(row, tenant));
    },
    async listHistory(tenantId, query): Promise<readonly AlertHistoryEntry[]> {
      const tenant = requiredTenant(tenantId);
      const limit = historyLimit(query.limit);
      const conditions = ["event.tenant_id = ?"];
      const params: (string | number | null)[] = [tenant];
      if (query.policyDomain !== undefined) {
        const policyDomain = query.policyDomain.trim();
        if (policyDomain === "") {
          throw new Error("alert history policyDomain must not be empty");
        }
        conditions.push("event.domain = ?");
        params.push(policyDomain);
      }
      if (query.severity !== undefined) {
        if (!isSeverity(query.severity)) {
          throw new Error("alert history severity is invalid");
        }
        conditions.push("event.severity = ?");
        params.push(query.severity);
      }
      const rows = await database.all({
        sql: `
          SELECT
            event.tenant_id, event.id, event.alert_rule_id,
            rule.rule_type, event.event_key, event.domain, event.event_type,
            event.severity, event.detail, event.created_at,
            event.delivered_at,
            CASE
              WHEN event.delivery_state = 'digested' THEN 'digested'
              WHEN EXISTS (
                SELECT 1 FROM alert_event_channel AS delivered
                WHERE delivered.tenant_id = event.tenant_id
                  AND delivered.event_id = event.id
                  AND delivered.state = 'delivered'
              ) THEN 'delivered'
              WHEN EXISTS (
                SELECT 1 FROM alert_event_channel AS pending
                WHERE pending.tenant_id = event.tenant_id
                  AND pending.event_id = event.id
                  AND pending.state = 'pending'
              ) THEN 'pending'
              WHEN EXISTS (
                SELECT 1 FROM alert_event_channel AS terminal
                WHERE terminal.tenant_id = event.tenant_id
                  AND terminal.event_id = event.id
              ) THEN 'failed'
              WHEN event.delivery_state IS NULL AND event.delivered_at IS NULL
                THEN 'pending'
              WHEN event.delivery_state IS NULL THEN 'delivered'
              ELSE event.delivery_state
            END AS delivery_state
          FROM alert_event AS event
          INNER JOIN alert_rule AS rule
            ON rule.tenant_id = event.tenant_id
           AND rule.id = event.alert_rule_id
          WHERE ${conditions.join(" AND ")}
          ORDER BY event.created_at DESC, event.id DESC
          LIMIT ? OFFSET ?
        `,
        params: [...params, limit, query.offset ?? 0],
      });
      const events = rows.map((row) => historyFromRow(row, tenant));
      if (events.length === 0) return events;
      // Cloudflare D1 caps bound parameters at 100 per statement; chunk event IDs
      // at 90 so `tenant_id` + `IN (...)` stays at <=91 parameters.
      const D1_EVENT_ID_CHUNK_SIZE = 90;
      const attemptRows: Record<string, unknown>[] = [];
      for (let offset = 0; offset < events.length; offset += D1_EVENT_ID_CHUNK_SIZE) {
        const chunk = events.slice(offset, offset + D1_EVENT_ID_CHUNK_SIZE);
        const placeholders = chunk.map(() => "?").join(", ");
        const chunkRows = await database.all({
          sql: `
            SELECT
              tenant_id, attempt_id, event_id, digest_id, channel_id,
              attempt_number, at, outcome, status_code, detail, idempotency_key
            FROM alert_delivery_attempt
            WHERE tenant_id = ? AND event_id IN (${placeholders})
            ORDER BY at, attempt_number, attempt_id
          `,
          params: [tenant, ...chunk.map((event) => event.eventId)],
        });
        attemptRows.push(...chunkRows);
      }
      const attemptsByEvent = new Map<number, AlertDeliveryAttempt[]>();
      for (const row of attemptRows) {
        const attempt = attemptFromRow(row, tenant);
        if (attempt.eventId === null) {
          throw new Error("event history returned a digest attempt");
        }
        const attempts = attemptsByEvent.get(attempt.eventId) ?? [];
        attempts.push(attempt);
        attemptsByEvent.set(attempt.eventId, attempts);
      }
      return events.map((event) => ({
        ...event,
        attempts: attemptsByEvent.get(event.eventId) ?? [],
      }));
    },
    async findLatestEventForTypes(tenantId, eventTypes): Promise<AlertTemplateTriggerEvent | null> {
      const tenant = requiredTenant(tenantId);
      const types = templateEventTypes(eventTypes);
      const placeholders = types.map(() => "?").join(", ");
      const row = await database.first({
        sql: `
          SELECT
            event.tenant_id, event.alert_rule_id, rule.rule_type, event.event_key,
            event.domain, event.event_type, event.severity, event.detail
          FROM alert_event AS event
          INNER JOIN alert_rule AS rule
            ON rule.tenant_id = event.tenant_id
           AND rule.id = event.alert_rule_id
          WHERE event.tenant_id = ?
            AND event.event_type IN (${placeholders})
          ORDER BY event.created_at DESC, event.id DESC
          LIMIT 1
        `,
        params: [tenant, ...types],
      });
      return row === null ? null : templateTriggerEventFromRow(row, tenant);
    },
    async createEvent(tenantId, event): Promise<AlertHistoryEntry> {
      const tenant = requiredTenant(tenantId);
      const input = validNewEvent(event);
      const rule = await database.first({
        sql: `
          SELECT tenant_id, rule_type
          FROM alert_rule
          WHERE tenant_id = ? AND id = ?
        `,
        params: [tenant, input.ruleId],
      });
      if (rule === null) throw new Error("alert rule does not exist");
      if (rule.tenant_id !== tenant || typeof rule.rule_type !== "string") {
        throw new Error("alert rule query crossed its tenant boundary");
      }
      const inserted = await database.first({
        sql: `
          INSERT INTO alert_event (
            tenant_id, alert_rule_id, domain, event_type, severity, detail,
            created_at, delivered_at, event_key, delivery_state, claim_token
          ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
          RETURNING id
        `,
        params: [
          tenant,
          input.ruleId,
          input.policyDomain,
          input.eventType,
          input.severity,
          input.detail,
          input.createdAt,
          input.eventKey,
          input.deliveryState,
          input.claimToken ?? null,
        ],
      });
      if (
        inserted === null ||
        typeof inserted.id !== "number" ||
        !Number.isSafeInteger(inserted.id) ||
        inserted.id <= 0
      ) {
        throw new Error("alert event insert returned an invalid id");
      }
      return {
        eventId: inserted.id,
        ruleId: input.ruleId,
        ruleType: rule.rule_type,
        eventKey: input.eventKey,
        policyDomain: input.policyDomain,
        eventType: input.eventType,
        severity: input.severity,
        detail: input.detail,
        createdAt: input.createdAt,
        deliveryState: input.deliveryState,
        attempts: [],
      };
    },
    async createImmediateEvent(tenantId, event): Promise<AlertHistoryEntry> {
      const tenant = requiredTenant(tenantId);
      const input = validNewEvent(event);
      const channelIds = uniqueChannelIds(event.channelIds);
      const rule = await database.first({
        sql: `
          SELECT tenant_id, rule_type
          FROM alert_rule
          WHERE tenant_id = ? AND id = ?
        `,
        params: [tenant, input.ruleId],
      });
      if (rule === null) throw new Error("alert rule does not exist");
      if (rule.tenant_id !== tenant || typeof rule.rule_type !== "string") {
        throw new Error("alert rule query crossed its tenant boundary");
      }
      const eventId = randomEventId();
      const queries: AlertQuery[] = [
        {
          sql: `
            INSERT INTO alert_event (
              id, tenant_id, alert_rule_id, domain, event_type, severity,
              detail, created_at, delivered_at, event_key, delivery_state,
              claim_token
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 'pending', ?)
          `,
          params: [
            eventId,
            tenant,
            input.ruleId,
            input.policyDomain,
            input.eventType,
            input.severity,
            input.detail,
            input.createdAt,
            input.eventKey,
            input.claimToken ?? null,
          ],
        },
        ...channelIds.map(
          (channelId): AlertQuery => ({
            sql: `
            INSERT INTO alert_event_channel (
              tenant_id, event_id, channel_id, state, resolved_at
            ) VALUES (?, ?, ?, 'pending', NULL)
          `,
            params: [tenant, eventId, channelId],
          }),
        ),
      ];
      await database.batch(queries);
      return {
        eventId,
        ruleId: input.ruleId,
        ruleType: rule.rule_type,
        eventKey: input.eventKey,
        policyDomain: input.policyDomain,
        eventType: input.eventType,
        severity: input.severity,
        detail: input.detail,
        createdAt: input.createdAt,
        deliveryState: "pending",
        attempts: [],
      };
    },
    async createDigestedEvent(tenantId, event): Promise<AlertHistoryEntry> {
      const tenant = requiredTenant(tenantId);
      const input = validNewEvent(event);
      const channelIds = uniqueChannelIds(event.channelIds);
      const rule = await database.first({
        sql: `
          SELECT tenant_id, rule_type
          FROM alert_rule
          WHERE tenant_id = ? AND id = ?
        `,
        params: [tenant, input.ruleId],
      });
      if (rule === null) throw new Error("alert rule does not exist");
      if (rule.tenant_id !== tenant || typeof rule.rule_type !== "string") {
        throw new Error("alert rule query crossed its tenant boundary");
      }
      const eventId = randomEventId();
      const queries: AlertQuery[] = [
        {
          sql: `
            INSERT INTO alert_event (
              id, tenant_id, alert_rule_id, domain, event_type, severity,
              detail, created_at, delivered_at, event_key, delivery_state,
              claim_token
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 'digested', ?)
          `,
          params: [
            eventId,
            tenant,
            input.ruleId,
            input.policyDomain,
            input.eventType,
            input.severity,
            input.detail,
            input.createdAt,
            input.eventKey,
            input.claimToken ?? null,
          ],
        },
      ];
      for (const channelId of channelIds) {
        queries.push({
          sql: `
            INSERT INTO alert_digest (
              tenant_id, digest_id, channel_id, period_start, period_end,
              state
            )
            SELECT ?, ?, ?, ?, NULL, 'open'
            WHERE NOT EXISTS (
              SELECT 1 FROM alert_digest
              WHERE tenant_id = ? AND channel_id = ? AND state = 'open'
            )
          `,
          params: [tenant, crypto.randomUUID(), channelId, input.createdAt, tenant, channelId],
        });
        queries.push({
          sql: `
            INSERT INTO alert_digest_member (
              tenant_id, digest_id, event_id, channel_id
            ) VALUES (
              ?,
              (SELECT digest_id FROM alert_digest
               WHERE tenant_id = ? AND channel_id = ? AND state = 'open'
               ORDER BY period_start, digest_id LIMIT 1),
              ?, ?
            )
          `,
          params: [tenant, tenant, channelId, eventId, channelId],
        });
      }
      await database.batch(queries);
      return {
        eventId,
        ruleId: input.ruleId,
        ruleType: rule.rule_type,
        eventKey: input.eventKey,
        policyDomain: input.policyDomain,
        eventType: input.eventType,
        severity: input.severity,
        detail: input.detail,
        createdAt: input.createdAt,
        deliveryState: "digested",
        attempts: [],
      };
    },
    async lastEvaluatedAt(tenantId, ruleId, policyDomain) {
      const tenant = requiredTenant(tenantId);
      validEvaluationKey(ruleId, policyDomain);
      const row = await database.first({
        sql: `
          SELECT tenant_id, last_evaluated_at
          FROM alert_rule_evaluation
          WHERE tenant_id = ? AND alert_rule_id = ?
            AND scope_kind = ? AND domain IS ?
        `,
        params: [tenant, ruleId, policyDomain === null ? "tenant" : "domain", policyDomain],
      });
      if (row === null) return null;
      if (
        row.tenant_id !== tenant ||
        typeof row.last_evaluated_at !== "string" ||
        row.last_evaluated_at.trim() === ""
      ) {
        throw new Error("alert evaluation query crossed its tenant boundary");
      }
      return row.last_evaluated_at;
    },
    async markEvaluated(tenantId, ruleId, policyDomain, evaluatedAt) {
      const tenant = requiredTenant(tenantId);
      validEvaluationKey(ruleId, policyDomain);
      if (evaluatedAt.trim() === "") {
        throw new Error("alert evaluation timestamp is invalid");
      }
      const scopeKind = policyDomain === null ? "tenant" : "domain";
      const updated = await database.first({
        sql: `
          UPDATE alert_rule_evaluation
          SET last_evaluated_at = ?5
          WHERE tenant_id = ?1 AND alert_rule_id = ?2
            AND scope_kind = ?3 AND domain IS ?4
          RETURNING tenant_id
        `,
        params: [tenant, ruleId, scopeKind, policyDomain, evaluatedAt],
      });
      if (updated?.tenant_id === tenant) return;
      const inserted = await database.first({
        sql: `
          INSERT INTO alert_rule_evaluation (
            tenant_id, alert_rule_id, scope_kind, domain, last_evaluated_at
          ) VALUES (?, ?, ?, ?, ?)
          RETURNING tenant_id
        `,
        params: [tenant, ruleId, scopeKind, policyDomain, evaluatedAt],
      });
      if (inserted?.tenant_id !== tenant) {
        throw new Error("alert evaluation write crossed its tenant boundary");
      }
    },
    async appendAttempt(tenantId, attempt): Promise<AlertDeliveryAttempt> {
      const tenant = requiredTenant(tenantId);
      validNewAttempt(attempt);
      const isChannelTest = attempt.eventId === null && attempt.digestId === null;
      const queries: AlertQuery[] = [
        {
          sql: `
            INSERT INTO alert_delivery_attempt (
              tenant_id, attempt_id, event_id, digest_id, channel_id,
              attempt_number, at, outcome, status_code, detail, idempotency_key
            )
            SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
            WHERE ? IS NOT NULL
               OR ? IS NOT NULL
               OR EXISTS (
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
            attempt.eventId,
            attempt.digestId,
            tenant,
            attempt.channelId,
          ],
        },
        alertChannelSummaryUpdateQuery(
          tenant,
          attempt.channelId,
          attempt.at,
          attempt.outcome,
          attempt.destinationVersion,
        ),
      ];
      if (attempt.eventId !== null) {
        queries.push({
          sql: `
            UPDATE alert_event_channel
            SET state = CASE
                  WHEN ?5 = 'delivered' THEN 'delivered'
                  WHEN ?5 = 'permanent-failure' THEN 'permanently-failed'
                  WHEN ?4 >= ${MAX_DELIVERY_ATTEMPTS} THEN 'exhausted'
                  ELSE 'pending'
                END,
                resolved_at = CASE
                  WHEN ?5 = 'delivered' OR ?5 = 'permanent-failure' OR ?4 >= ${MAX_DELIVERY_ATTEMPTS}
                    THEN ?6
                  ELSE NULL
                END
            WHERE tenant_id = ?1 AND event_id = ?2 AND channel_id = ?3
          `,
          params: [
            tenant,
            attempt.eventId,
            attempt.channelId,
            attempt.attemptNumber,
            attempt.outcome,
            attempt.at,
          ],
        });
      }
      const [attemptRows = [], channelRows = []] = await database.batch(queries);
      if (attemptRows.length !== 1) {
        if (isChannelTest) {
          throw new Error("alert test attempt channel does not exist");
        }
        throw new Error("alert attempt insert returned an invalid row");
      }
      if (isChannelTest && channelRows.length !== 1) {
        throw new Error("alert test attempt channel does not exist");
      }
      if (channelRows.length === 1 && channelRows[0]?.tenant_id !== tenant) {
        throw new Error("alert channel update crossed its tenant boundary");
      }
      return attemptFromRow(attemptRows[0] ?? {}, tenant);
    },
    async setEventDeliveryState(tenantId, eventId, state, at): Promise<void> {
      const tenant = requiredTenant(tenantId);
      if (
        !Number.isSafeInteger(eventId) ||
        eventId <= 0 ||
        !isDeliveryState(state) ||
        at.trim() === ""
      ) {
        throw new Error("alert state update is invalid");
      }
      const row = await database.first({
        sql: `
          UPDATE alert_event
          SET delivery_state = CASE
                WHEN ?2 = 'delivered' THEN 'delivered'
                WHEN EXISTS (
                  SELECT 1 FROM alert_event_channel AS obligation
                  WHERE obligation.tenant_id = alert_event.tenant_id
                    AND obligation.event_id = alert_event.id
                    AND obligation.state = 'pending'
                ) THEN delivery_state
                ELSE ?2
              END,
              delivered_at = CASE WHEN ?2 = 'delivered' THEN ?3 ELSE NULL END
          WHERE tenant_id = ?1 AND id = ?4
          RETURNING id
        `,
        params: [tenant, state, at, eventId],
      });
      if (row === null) throw new Error("alert event not found");
    },
  };
}

function validNewAttempt(attempt: NewAlertDeliveryAttempt): void {
  if (
    attempt.attemptId.trim() === "" ||
    (attempt.eventId !== null && attempt.digestId !== null) ||
    !isNullablePositiveInteger(attempt.eventId) ||
    (attempt.digestId !== null && attempt.digestId.trim() === "") ||
    attempt.channelId.trim() === "" ||
    attempt.idempotencyKey?.trim() === "" ||
    !Number.isSafeInteger(attempt.attemptNumber) ||
    attempt.attemptNumber < 1 ||
    attempt.attemptNumber > MAX_DELIVERY_ATTEMPTS ||
    !isCanonicalTimestamp(attempt.at) ||
    !isAttemptOutcome(attempt.outcome) ||
    !isNullableStatusCode(attempt.statusCode) ||
    !isOptionalDestinationVersion(attempt.destinationVersion)
  ) {
    throw new Error("alert attempt is invalid");
  }
}

export function isOptionalDestinationVersion(value: number | undefined): boolean {
  return value === undefined || (Number.isSafeInteger(value) && value >= 1);
}

/**
 * Updates a channel's delivery summary only when the attempt belongs to the
 * active destination (matching destination_version when known, or not predating
 * target_updated_at) and is no older than the existing summary.
 */
export function alertChannelSummaryUpdateQuery(
  tenantId: string,
  channelId: string,
  at: string,
  outcome: AlertAttemptOutcome,
  destinationVersion?: number,
): AlertQuery {
  return {
    sql: `
      UPDATE alert_channel
      SET
        last_attempt_at = CASE
          WHEN (?5 IS NULL OR destination_version = ?5)
           AND (?5 IS NOT NULL OR target_updated_at IS NULL OR target_updated_at <= ?3)
           AND (last_attempt_at IS NULL OR last_attempt_at <= ?3)
            THEN ?3
          ELSE last_attempt_at
        END,
        last_outcome = CASE
          WHEN (?5 IS NULL OR destination_version = ?5)
           AND (?5 IS NOT NULL OR target_updated_at IS NULL OR target_updated_at <= ?3)
           AND (last_attempt_at IS NULL OR last_attempt_at <= ?3)
            THEN ?4
          ELSE last_outcome
        END
      WHERE tenant_id = ?1 AND channel_id = ?2
      RETURNING tenant_id, channel_id
    `,
    params: [tenantId, channelId, at, outcome, destinationVersion ?? null],
  };
}

export function isCanonicalTimestamp(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)) {
    return false;
  }
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString() === value;
}

function validNewEvent(event: NewAlertEventRecord): NewAlertEventRecord {
  if (
    !Number.isSafeInteger(event.ruleId) ||
    event.ruleId <= 0 ||
    (event.eventKey !== null && event.eventKey.trim() === "") ||
    event.claimToken?.trim() === "" ||
    (event.policyDomain !== null && !isPolicyDomain(event.policyDomain)) ||
    event.eventType.trim() === "" ||
    !isSeverity(event.severity) ||
    event.createdAt.trim() === "" ||
    !isDeliveryState(event.deliveryState)
  ) {
    throw new Error("alert event is invalid");
  }
  return event;
}

function validEvaluationKey(ruleId: number, policyDomain: string | null): void {
  if (
    !Number.isSafeInteger(ruleId) ||
    ruleId <= 0 ||
    (policyDomain !== null && !isPolicyDomain(policyDomain))
  ) {
    throw new Error("alert evaluation key is invalid");
  }
}

function uniqueChannelIds(values: readonly string[]): readonly string[] {
  if (values.length === 0) {
    throw new Error("digest channel IDs must be nonempty");
  }
  const unique = new Set<string>();
  for (const value of values) {
    if (value.trim() === "" || unique.has(value)) {
      throw new Error("digest channel IDs must be unique and nonempty");
    }
    unique.add(value);
  }
  return [...unique];
}

function randomEventId(): number {
  const words = crypto.getRandomValues(new Uint32Array(2));
  const high = words[0] ?? 0;
  const low = words[1] ?? 0;
  return (high & 0x1fffff) * 0x1_0000_0000 + low || 1;
}

function isPolicyDomain(value: string): boolean {
  return parseDomain(value) === value;
}

function isDeliveryState(value: unknown): value is AlertEventDeliveryState {
  return value === "pending" || value === "delivered" || value === "digested" || value === "failed";
}

export function attemptFromRow(
  row: Record<string, unknown>,
  tenantId: string,
): AlertDeliveryAttempt {
  if (row.tenant_id !== tenantId) {
    throw new Error("alert attempt query crossed its tenant boundary");
  }
  if (
    typeof row.attempt_id !== "string" ||
    !isNullablePositiveInteger(row.event_id) ||
    !isNullableString(row.digest_id) ||
    typeof row.channel_id !== "string" ||
    typeof row.attempt_number !== "number" ||
    !Number.isSafeInteger(row.attempt_number) ||
    row.attempt_number < 1 ||
    row.attempt_number > MAX_DELIVERY_ATTEMPTS ||
    typeof row.at !== "string" ||
    !isAttemptOutcome(row.outcome) ||
    !isNullableStatusCode(row.status_code) ||
    !isNullableString(row.detail) ||
    !isNullableString(row.idempotency_key)
  ) {
    throw new Error("alert attempt query returned an invalid row");
  }
  if (row.event_id !== null && row.digest_id !== null) {
    throw new Error("alert attempt query returned an invalid parent");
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

function historyFromRow(row: Record<string, unknown>, tenantId: string): AlertHistoryEntry {
  if (row.tenant_id !== tenantId) {
    throw new Error("alert history query crossed its tenant boundary");
  }
  if (
    typeof row.id !== "number" ||
    !Number.isSafeInteger(row.id) ||
    row.id <= 0 ||
    typeof row.alert_rule_id !== "number" ||
    !Number.isSafeInteger(row.alert_rule_id) ||
    row.alert_rule_id <= 0 ||
    typeof row.rule_type !== "string" ||
    !isNullableString(row.domain) ||
    typeof row.event_type !== "string" ||
    !isSeverity(row.severity) ||
    !isNullableString(row.detail) ||
    typeof row.created_at !== "string" ||
    !isNullableString(row.delivered_at) ||
    !isNullableString(row.event_key)
  ) {
    throw new Error("alert history query returned an invalid row");
  }
  const deliveryState =
    row.delivery_state === null
      ? row.delivered_at === null
        ? "pending"
        : "delivered"
      : deliveryStateFromValue(row.delivery_state);
  return {
    eventId: row.id,
    ruleId: row.alert_rule_id,
    ruleType: row.rule_type,
    eventKey: row.event_key,
    policyDomain: row.domain,
    eventType: row.event_type,
    severity: row.severity,
    detail: row.detail,
    createdAt: row.created_at,
    deliveryState,
    attempts: [],
  };
}

function historyLimit(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 100) {
    throw new Error("alert history limit must be from 1 through 100");
  }
  return value;
}

function templateEventTypes(values: readonly string[]): readonly string[] {
  if (
    values.length === 0 ||
    values.some((value) => value.trim() === "") ||
    new Set(values).size !== values.length
  ) {
    throw new Error("template trigger event types are invalid");
  }
  return values;
}

function templateTriggerEventFromRow(
  row: Record<string, unknown>,
  tenantId: string,
): AlertTemplateTriggerEvent {
  if (
    row.tenant_id !== tenantId ||
    typeof row.alert_rule_id !== "number" ||
    !Number.isSafeInteger(row.alert_rule_id) ||
    row.alert_rule_id <= 0 ||
    typeof row.rule_type !== "string" ||
    !isNullableString(row.event_key) ||
    !isNullableString(row.domain) ||
    typeof row.event_type !== "string" ||
    !isSeverity(row.severity) ||
    !isNullableString(row.detail)
  ) {
    throw new Error("template trigger event query returned an invalid row");
  }
  return {
    ruleId: row.alert_rule_id,
    ruleType: row.rule_type,
    eventKey: row.event_key,
    policyDomain: row.domain,
    eventType: row.event_type,
    severity: row.severity,
    detail: row.detail,
  };
}

function deliveryStateFromValue(value: unknown): AlertEventDeliveryState {
  if (value !== "pending" && value !== "delivered" && value !== "digested" && value !== "failed") {
    throw new Error("alert history query returned an invalid delivery state");
  }
  return value;
}

/** Tests a severity at the alert persistence boundary. */
export function isSeverity(value: unknown): value is AlertSeverity {
  return value === "critical" || value === "warn" || value === "info";
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isNullablePositiveInteger(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isSafeInteger(value) && value > 0);
}

export function isAttemptOutcome(value: unknown): value is AlertAttemptOutcome {
  return value === "delivered" || value === "retryable-failure" || value === "permanent-failure";
}

function isNullableStatusCode(value: unknown): value is number | null {
  return (
    value === null ||
    (typeof value === "number" && Number.isSafeInteger(value) && value >= 100 && value <= 599)
  );
}

/** Validates a stored alert rule and returns its configuration for the owning tenant. */
export function ruleFromRow(row: Record<string, unknown>, tenantId: string): AlertRuleRecord {
  if (row.tenant_id !== tenantId) {
    throw new Error("alert rule query crossed its tenant boundary");
  }
  if (
    typeof row.id !== "number" ||
    !Number.isSafeInteger(row.id) ||
    row.id <= 0 ||
    typeof row.rule_type !== "string" ||
    row.rule_type.trim() === "" ||
    !isNullableString(row.subject_domain) ||
    (isOneDomainRule(row.rule_type) &&
      (row.subject_domain === null || row.subject_domain.trim() === "")) ||
    (!isOneDomainRule(row.rule_type) && row.subject_domain !== null) ||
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

/** Reads severity from a stored or merged rule, including the legacy top-level field. */
export function severityFromConfig(
  source: string | Readonly<Record<string, unknown>>,
): AlertSeverity {
  const value: unknown = typeof source === "string" ? JSON.parse(source) : source;
  if (!isRecord(value)) throw new Error("rule config must be an object");
  const parameters = value.parameters;
  const candidate =
    isRecord(parameters) && parameters.severity !== undefined
      ? parameters.severity
      : value.severity;
  return isSeverity(candidate) ? candidate : "info";
}

function requiredTenant(value: string): string {
  const tenant = value.trim();
  if (tenant === "") throw new Error("tenantId must not be empty");
  return tenant;
}

/** Distinguishes a rule configuration object from other JSON values. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
