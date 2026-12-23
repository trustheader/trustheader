import { type AlertAttemptOutcome, MAX_DELIVERY_ATTEMPTS } from "../delivery-attempt";
import {
  maskedCustomHeaders,
  normalizeCustomHeaders,
  parseStoredCustomHeaders,
  serializeCustomHeaders,
  type MaskedWebhookCustomHeader,
  type WebhookCustomHeader,
  WEBHOOK_RETRY_DELAYS_MS,
} from "./webhook-delivery";

export type WebhookDeliveryState = "delivered" | "retrying" | "permanently-failed" | "exhausted";

export interface WebhookDeliveryAttemptView {
  readonly attemptId: string;
  readonly attemptNumber: number;
  readonly at: string;
  readonly outcome: AlertAttemptOutcome;
  readonly statusCode: number | null;
  readonly detail: string | null;
}

export interface WebhookDeliveryChain {
  readonly idempotencyKey: string | null;
  readonly state: WebhookDeliveryState;
  readonly attempts: readonly WebhookDeliveryAttemptView[];
}

export interface WebhookChannelDeliveryLog {
  readonly channelId: string;
  readonly kind: "webhook";
  readonly headers: readonly MaskedWebhookCustomHeader[];
  readonly deliveries: readonly WebhookDeliveryChain[];
}

export interface ChannelDeliveryLogSnapshot {
  readonly channels: readonly WebhookChannelDeliveryLog[];
  readonly retryScheduleSeconds: readonly [0, 5, 10];
}

export interface ChannelDeliveryLogQuery {
  readonly sql: string;
  readonly params: readonly (string | number)[];
}

export interface ChannelDeliveryLogDatabase {
  all(query: ChannelDeliveryLogQuery): Promise<readonly Record<string, unknown>[]>;
  first(query: ChannelDeliveryLogQuery): Promise<Record<string, unknown> | null>;
}

export interface ChannelDeliveryLogStore {
  list(tenantId: string, limit: number): Promise<ChannelDeliveryLogSnapshot>;
  replaceHeaders(
    tenantId: string,
    channelId: string,
    headers: readonly WebhookCustomHeader[],
  ): Promise<readonly MaskedWebhookCustomHeader[] | null>;
}

export function createD1ChannelDeliveryLogDatabase(
  database: D1Database,
): ChannelDeliveryLogDatabase {
  return {
    async all(query) {
      const result = await database
        .prepare(query.sql)
        .bind(...query.params)
        .all();
      return result.results;
    },
    first(query) {
      return database
        .prepare(query.sql)
        .bind(...query.params)
        .first();
    },
  };
}

export function createChannelDeliveryLogStore(
  database: ChannelDeliveryLogDatabase,
): ChannelDeliveryLogStore {
  return {
    async list(tenantId, limit) {
      const tenant = requiredTenant(tenantId);
      const boundedLimit = requiredLimit(limit);
      const [channelRows, attemptRows] = await Promise.all([
        database.all({
          sql: `
            SELECT tenant_id, channel_id, kind, custom_headers_json
            FROM alert_channel
            WHERE tenant_id = ? AND kind = 'webhook'
            ORDER BY channel_id
          `,
          params: [tenant],
        }),
        database.all({
          sql: `
            SELECT
              attempt.tenant_id, attempt.attempt_id, attempt.event_id,
              attempt.digest_id, attempt.channel_id, attempt.attempt_number,
              attempt.at, attempt.outcome, attempt.status_code, attempt.detail,
              attempt.idempotency_key
            FROM alert_delivery_attempt AS attempt
            INNER JOIN alert_channel AS channel
              ON channel.tenant_id = attempt.tenant_id
             AND channel.channel_id = attempt.channel_id
             AND channel.kind = 'webhook'
            WHERE attempt.tenant_id = ?
            ORDER BY attempt.at DESC, attempt.attempt_number DESC
            LIMIT ?
          `,
          params: [tenant, boundedLimit],
        }),
      ]);
      const channels = new Map<string, WebhookChannelDeliveryLog>();
      for (const row of channelRows) {
        assertTenant(row, tenant);
        if (
          typeof row.channel_id !== "string" ||
          row.kind !== "webhook" ||
          typeof row.custom_headers_json !== "string"
        ) {
          throw new Error("webhook delivery channel row is invalid");
        }
        channels.set(row.channel_id, {
          channelId: row.channel_id,
          kind: "webhook",
          headers: maskedCustomHeaders(parseStoredCustomHeaders(row.custom_headers_json)),
          deliveries: [],
        });
      }
      const grouped = new Map<string, WebhookDeliveryAttemptView[]>();
      const publicKeys = new Map<string, string | null>();
      for (const row of [...attemptRows].reverse()) {
        assertTenant(row, tenant);
        const attempt = attemptFromRow(row);
        const channelId = requiredString(row.channel_id, "channel ID");
        if (!channels.has(channelId)) throw new Error("webhook attempt has no channel");
        const idempotencyKey =
          row.idempotency_key === null
            ? null
            : requiredString(row.idempotency_key, "idempotency key");
        const groupKey = idempotencyKey ?? legacyGroupKey(row, channelId);
        const chain = grouped.get(groupKey) ?? [];
        chain.push(attempt);
        grouped.set(groupKey, chain);
        publicKeys.set(groupKey, idempotencyKey);
      }
      for (const [groupKey, attempts] of grouped) {
        const latest = attempts.at(-1);
        if (latest === undefined) continue;
        const row = attemptRows.find((candidate) => {
          const key =
            candidate.idempotency_key === null
              ? legacyGroupKey(candidate, String(candidate.channel_id))
              : candidate.idempotency_key;
          return key === groupKey;
        });
        const channelId = requiredString(row?.channel_id, "channel ID");
        const channel = channels.get(channelId);
        if (channel === undefined) continue;
        channels.set(channelId, {
          ...channel,
          deliveries: [
            ...channel.deliveries,
            {
              idempotencyKey: publicKeys.get(groupKey) ?? null,
              state: deliveryState(latest),
              attempts,
            },
          ],
        });
      }
      return {
        channels: [...channels.values()],
        retryScheduleSeconds: WEBHOOK_RETRY_DELAYS_MS.map((delay) => delay / 1_000) as [0, 5, 10],
      };
    },

    async replaceHeaders(tenantId, channelId, input) {
      const tenant = requiredTenant(tenantId);
      const channel = requiredChannelId(channelId);
      const headers = normalizeCustomHeaders(input);
      const row = await database.first({
        sql: `
          UPDATE alert_channel
          SET custom_headers_json = ?3
          WHERE tenant_id = ?1 AND channel_id = ?2 AND kind = 'webhook'
          RETURNING tenant_id, channel_id, custom_headers_json
        `,
        params: [tenant, channel, serializeCustomHeaders(headers)],
      });
      if (row === null) return null;
      assertTenant(row, tenant);
      if (row.channel_id !== channel || typeof row.custom_headers_json !== "string") {
        throw new Error("webhook header update returned an invalid row");
      }
      return maskedCustomHeaders(parseStoredCustomHeaders(row.custom_headers_json));
    },
  };
}

function attemptFromRow(row: Record<string, unknown>): WebhookDeliveryAttemptView {
  const attemptNumber = row.attempt_number;
  const statusCode = row.status_code;
  const detail = row.detail;
  if (
    !Number.isSafeInteger(attemptNumber) ||
    Number(attemptNumber) < 1 ||
    Number(attemptNumber) > MAX_DELIVERY_ATTEMPTS ||
    !isOutcome(row.outcome) ||
    (statusCode !== null &&
      (!Number.isSafeInteger(statusCode) ||
        Number(statusCode) < 100 ||
        Number(statusCode) > 599)) ||
    (detail !== null && typeof detail !== "string")
  ) {
    throw new Error("webhook delivery attempt row is invalid");
  }
  return {
    attemptId: requiredString(row.attempt_id, "attempt ID"),
    attemptNumber: Number(attemptNumber),
    at: requiredString(row.at, "attempt timestamp"),
    outcome: row.outcome,
    statusCode: statusCode === null ? null : Number(statusCode),
    detail: detail as string | null,
  };
}

function deliveryState(attempt: WebhookDeliveryAttemptView): WebhookDeliveryState {
  if (attempt.outcome === "delivered") return "delivered";
  if (attempt.outcome === "permanent-failure") return "permanently-failed";
  return attempt.attemptNumber >= MAX_DELIVERY_ATTEMPTS ? "exhausted" : "retrying";
}

function legacyGroupKey(row: Record<string, unknown>, channelId: string): string {
  if (Number.isSafeInteger(row.event_id))
    return `legacy:event:${String(row.event_id)}:${channelId}`;
  if (typeof row.digest_id === "string" && row.digest_id !== "") {
    return `legacy:digest:${row.digest_id}:${channelId}`;
  }
  return `legacy:test:${requiredString(row.attempt_id, "attempt ID")}:${channelId}`;
}

function requiredTenant(value: string): string {
  const tenant = value.trim();
  if (tenant === "") throw new Error("channel delivery tenant is required");
  return tenant;
}

function requiredChannelId(value: string): string {
  const channel = value.trim();
  if (channel.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(channel)) {
    throw new Error("channel delivery channel ID is invalid");
  }
  return channel;
}

function requiredLimit(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 100) {
    throw new Error("channel delivery limit is invalid");
  }
  return value;
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`webhook delivery ${label} is invalid`);
  }
  return value;
}

function assertTenant(row: Record<string, unknown>, tenant: string): void {
  if (row.tenant_id !== tenant) throw new Error("webhook delivery query crossed tenant boundary");
}

function isOutcome(value: unknown): value is AlertAttemptOutcome {
  return value === "delivered" || value === "retryable-failure" || value === "permanent-failure";
}
