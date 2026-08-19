import type { AlertSeverity } from '../shared/types';
import { parseAlertRuleConfig, type AlertRuleConfigV1 } from './engine';

export interface AlertQuery {
  readonly sql: string;
  readonly params: readonly (string | number | null)[];
}

export interface AlertDatabase {
  all(query: AlertQuery): Promise<readonly Record<string, unknown>[]>;
  first(query: AlertQuery): Promise<Record<string, unknown> | null>;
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
  };
}

export interface AlertRuleRecord {
  readonly ruleId: number;
  readonly ruleType: string;
  readonly enabled: boolean;
  readonly severity: AlertSeverity;
  readonly config: AlertRuleConfigV1;
}

export type AlertAttemptOutcome =
  'delivered' | 'retryable-failure' | 'permanent-failure';
export type AlertEventDeliveryState =
  'pending' | 'delivered' | 'digested' | 'failed';

export interface AlertDeliveryAttempt {
  readonly attemptId: string;
  readonly eventId: number | null;
  readonly digestId: string | null;
  readonly channelId: string;
  readonly attemptNumber: number;
  readonly at: string;
  readonly outcome: AlertAttemptOutcome;
  readonly statusCode: number | null;
  readonly detail: string | null;
}

export type NewAlertDeliveryAttempt = AlertDeliveryAttempt;

export interface AlertHistoryEntry {
  readonly eventId: number;
  readonly ruleId: number;
  readonly ruleType: string;
  readonly eventKey: string | null;
  readonly policyDomain: string;
  readonly eventType: string;
  readonly severity: AlertSeverity;
  readonly detail: string | null;
  readonly createdAt: string;
  readonly deliveryState: AlertEventDeliveryState;
  readonly attempts: readonly AlertDeliveryAttempt[];
}

export interface AlertHistoryQuery {
  readonly policyDomain?: string;
  readonly severity?: AlertSeverity;
  readonly limit: number;
}

export interface NewAlertEventRecord {
  readonly ruleId: number;
  readonly eventKey: string | null;
  readonly policyDomain: string;
  readonly eventType: string;
  readonly severity: AlertSeverity;
  readonly detail: string | null;
  readonly createdAt: string;
  readonly deliveryState: AlertEventDeliveryState;
}

export interface AlertRepository {
  listRules(tenantId: string): Promise<readonly AlertRuleRecord[]>;
  listHistory(
    tenantId: string,
    query: AlertHistoryQuery,
  ): Promise<readonly AlertHistoryEntry[]>;
  createEvent(
    tenantId: string,
    event: NewAlertEventRecord,
  ): Promise<AlertHistoryEntry>;
  appendAttempt(
    tenantId: string,
    attempt: NewAlertDeliveryAttempt,
  ): Promise<AlertDeliveryAttempt>;
  setEventDeliveryState(
    tenantId: string,
    eventId: number,
    state: AlertEventDeliveryState,
    at: string,
  ): Promise<void>;
}

export function createAlertRepository(
  database: AlertDatabase,
): AlertRepository {
  return {
    async listRules(tenantId): Promise<readonly AlertRuleRecord[]> {
      const tenant = requiredTenant(tenantId);
      const rows = await database.all({
        sql: `
          SELECT tenant_id, id, rule_type, config_json, is_enabled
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
      const conditions = ['event.tenant_id = ?'];
      const params: (string | number | null)[] = [tenant];
      if (query.policyDomain !== undefined) {
        const policyDomain = query.policyDomain.trim();
        if (policyDomain === '') {
          throw new Error('alert history policyDomain must not be empty');
        }
        conditions.push('event.domain = ?');
        params.push(policyDomain);
      }
      if (query.severity !== undefined) {
        if (!isSeverity(query.severity)) {
          throw new Error('alert history severity is invalid');
        }
        conditions.push('event.severity = ?');
        params.push(query.severity);
      }
      const rows = await database.all({
        sql: `
          SELECT
            event.tenant_id, event.id, event.alert_rule_id,
            rule.rule_type, event.event_key, event.domain, event.event_type,
            event.severity, event.detail, event.created_at,
            event.delivered_at, event.delivery_state
          FROM alert_event AS event
          INNER JOIN alert_rule AS rule
            ON rule.tenant_id = event.tenant_id
           AND rule.id = event.alert_rule_id
          WHERE ${conditions.join(' AND ')}
          ORDER BY event.created_at DESC, event.id DESC
          LIMIT ?
        `,
        params: [...params, limit],
      });
      const events = rows.map((row) => historyFromRow(row, tenant));
      if (events.length === 0) return events;
      const placeholders = events.map(() => '?').join(', ');
      const attemptRows = await database.all({
        sql: `
          SELECT
            tenant_id, attempt_id, event_id, digest_id, channel_id,
            attempt_number, at, outcome, status_code, detail
          FROM alert_delivery_attempt
          WHERE tenant_id = ? AND event_id IN (${placeholders})
          ORDER BY at, attempt_number, attempt_id
        `,
        params: [tenant, ...events.map((event) => event.eventId)],
      });
      const attemptsByEvent = new Map<number, AlertDeliveryAttempt[]>();
      for (const row of attemptRows) {
        const attempt = attemptFromRow(row, tenant);
        if (attempt.eventId === null) {
          throw new Error('event history returned a digest attempt');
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
      if (rule === null) throw new Error('alert rule does not exist');
      if (rule.tenant_id !== tenant || typeof rule.rule_type !== 'string') {
        throw new Error('alert rule query crossed its tenant boundary');
      }
      const inserted = await database.first({
        sql: `
          INSERT INTO alert_event (
            tenant_id, alert_rule_id, domain, event_type, severity, detail,
            created_at, delivered_at, event_key, delivery_state
          ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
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
        ],
      });
      if (
        inserted === null ||
        typeof inserted.id !== 'number' ||
        !Number.isSafeInteger(inserted.id) ||
        inserted.id <= 0
      ) {
        throw new Error('alert event insert returned an invalid id');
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
    async appendAttempt(tenantId, attempt): Promise<AlertDeliveryAttempt> {
      const tenant = requiredTenant(tenantId);
      validNewAttempt(attempt);
      const row = await database.first({
        sql: `
          INSERT INTO alert_delivery_attempt (
            tenant_id, attempt_id, event_id, digest_id, channel_id,
            attempt_number, at, outcome, status_code, detail
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          RETURNING
            tenant_id, attempt_id, event_id, digest_id, channel_id,
            attempt_number, at, outcome, status_code, detail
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
        ],
      });
      if (row === null) throw new Error('alert attempt insert returned no row');
      return attemptFromRow(row, tenant);
    },
    async setEventDeliveryState(tenantId, eventId, state, at): Promise<void> {
      const tenant = requiredTenant(tenantId);
      if (
        !Number.isSafeInteger(eventId) ||
        eventId <= 0 ||
        !isDeliveryState(state) ||
        at.trim() === ''
      ) {
        throw new Error('alert state update is invalid');
      }
      const row = await database.first({
        sql: `
          UPDATE alert_event
          SET
            delivery_state = ?2,
            delivered_at = CASE WHEN ?2 = 'delivered' THEN ?3 ELSE NULL END
          WHERE tenant_id = ?1 AND id = ?4
          RETURNING id
        `,
        params: [tenant, state, at, eventId],
      });
      if (row === null) throw new Error('alert event not found');
    },
  };
}

function validNewAttempt(attempt: NewAlertDeliveryAttempt): void {
  if (
    attempt.attemptId.trim() === '' ||
    (attempt.eventId === null) === (attempt.digestId === null) ||
    !isNullablePositiveInteger(attempt.eventId) ||
    (attempt.digestId !== null && attempt.digestId.trim() === '') ||
    attempt.channelId.trim() === '' ||
    !Number.isSafeInteger(attempt.attemptNumber) ||
    attempt.attemptNumber < 1 ||
    attempt.attemptNumber > 3 ||
    attempt.at.trim() === '' ||
    !isAttemptOutcome(attempt.outcome) ||
    !isNullableStatusCode(attempt.statusCode)
  ) {
    throw new Error('alert attempt is invalid');
  }
}

function validNewEvent(event: NewAlertEventRecord): NewAlertEventRecord {
  if (
    !Number.isSafeInteger(event.ruleId) ||
    event.ruleId <= 0 ||
    (event.eventKey !== null && event.eventKey.trim() === '') ||
    !isPolicyDomain(event.policyDomain) ||
    event.eventType.trim() === '' ||
    !isSeverity(event.severity) ||
    event.createdAt.trim() === '' ||
    !isDeliveryState(event.deliveryState)
  ) {
    throw new Error('alert event is invalid');
  }
  return event;
}

function isPolicyDomain(value: string): boolean {
  return (
    value.length <= 253 &&
    value === value.toLowerCase() &&
    !value.endsWith('.') &&
    value
      .split('.')
      .every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))
  );
}

function isDeliveryState(value: unknown): value is AlertEventDeliveryState {
  return (
    value === 'pending' ||
    value === 'delivered' ||
    value === 'digested' ||
    value === 'failed'
  );
}

function attemptFromRow(
  row: Record<string, unknown>,
  tenantId: string,
): AlertDeliveryAttempt {
  if (row.tenant_id !== tenantId) {
    throw new Error('alert attempt query crossed its tenant boundary');
  }
  if (
    typeof row.attempt_id !== 'string' ||
    !isNullablePositiveInteger(row.event_id) ||
    !isNullableString(row.digest_id) ||
    typeof row.channel_id !== 'string' ||
    typeof row.attempt_number !== 'number' ||
    !Number.isSafeInteger(row.attempt_number) ||
    row.attempt_number < 1 ||
    row.attempt_number > 3 ||
    typeof row.at !== 'string' ||
    !isAttemptOutcome(row.outcome) ||
    !isNullableStatusCode(row.status_code) ||
    !isNullableString(row.detail)
  ) {
    throw new Error('alert attempt query returned an invalid row');
  }
  if ((row.event_id === null) === (row.digest_id === null)) {
    throw new Error('alert attempt query returned an invalid parent');
  }
  return {
    attemptId: row.attempt_id,
    eventId: row.event_id,
    digestId: row.digest_id,
    channelId: row.channel_id,
    attemptNumber: row.attempt_number,
    at: row.at,
    outcome: row.outcome,
    statusCode: row.status_code,
    detail: row.detail,
  };
}

function historyFromRow(
  row: Record<string, unknown>,
  tenantId: string,
): AlertHistoryEntry {
  if (row.tenant_id !== tenantId) {
    throw new Error('alert history query crossed its tenant boundary');
  }
  if (
    typeof row.id !== 'number' ||
    !Number.isSafeInteger(row.id) ||
    row.id <= 0 ||
    typeof row.alert_rule_id !== 'number' ||
    !Number.isSafeInteger(row.alert_rule_id) ||
    row.alert_rule_id <= 0 ||
    typeof row.rule_type !== 'string' ||
    typeof row.domain !== 'string' ||
    typeof row.event_type !== 'string' ||
    !isSeverity(row.severity) ||
    !isNullableString(row.detail) ||
    typeof row.created_at !== 'string' ||
    !isNullableString(row.delivered_at) ||
    !isNullableString(row.event_key)
  ) {
    throw new Error('alert history query returned an invalid row');
  }
  const deliveryState =
    row.delivery_state === null
      ? row.delivered_at === null
        ? 'pending'
        : 'delivered'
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
    throw new Error('alert history limit must be from 1 through 100');
  }
  return value;
}

function deliveryStateFromValue(value: unknown): AlertEventDeliveryState {
  if (
    value !== 'pending' &&
    value !== 'delivered' &&
    value !== 'digested' &&
    value !== 'failed'
  ) {
    throw new Error('alert history query returned an invalid delivery state');
  }
  return value;
}

function isSeverity(value: unknown): value is AlertSeverity {
  return value === 'critical' || value === 'warn' || value === 'info';
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function isNullablePositiveInteger(value: unknown): value is number | null {
  return (
    value === null ||
    (typeof value === 'number' && Number.isSafeInteger(value) && value > 0)
  );
}

function isAttemptOutcome(value: unknown): value is AlertAttemptOutcome {
  return (
    value === 'delivered' ||
    value === 'retryable-failure' ||
    value === 'permanent-failure'
  );
}

function isNullableStatusCode(value: unknown): value is number | null {
  return (
    value === null ||
    (typeof value === 'number' &&
      Number.isSafeInteger(value) &&
      value >= 100 &&
      value <= 599)
  );
}

function ruleFromRow(
  row: Record<string, unknown>,
  tenantId: string,
): AlertRuleRecord {
  if (row.tenant_id !== tenantId) {
    throw new Error('alert rule query crossed its tenant boundary');
  }
  if (
    typeof row.id !== 'number' ||
    !Number.isSafeInteger(row.id) ||
    row.id <= 0 ||
    typeof row.rule_type !== 'string' ||
    row.rule_type.trim() === '' ||
    typeof row.config_json !== 'string' ||
    (row.is_enabled !== 0 && row.is_enabled !== 1)
  ) {
    throw new Error('alert rule query returned an invalid row');
  }
  const severity = severityFromConfig(row.config_json);
  return {
    ruleId: row.id,
    ruleType: row.rule_type,
    enabled: row.is_enabled === 1,
    severity,
    config: parseAlertRuleConfig(row.config_json, severity),
  };
}

function severityFromConfig(source: string): AlertSeverity {
  const value: unknown = JSON.parse(source);
  if (!isRecord(value)) throw new Error('rule config must be an object');
  const parameters = value.parameters;
  const candidate =
    isRecord(parameters) && parameters.severity !== undefined
      ? parameters.severity
      : value.severity;
  if (
    candidate === 'critical' ||
    candidate === 'warn' ||
    candidate === 'info'
  ) {
    return candidate;
  }
  return 'info';
}

function requiredTenant(value: string): string {
  const tenant = value.trim();
  if (tenant === '') throw new Error('tenantId must not be empty');
  return tenant;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
