import { chunkArray, D1_IN_CLAUSE_CHUNK_SIZE } from "../../api/d1-chunks";
import type { TenantDatabase } from "../../data/tenant";
import type {
  ChatOperationKind,
  ChatPlatform,
  ChatSecurityEvent,
  ChatSecurityEventRecorder,
} from "./types";

export const CHAT_REJECTION_RETENTION_DAYS = 30;
export const CHAT_REJECTION_RETENTION_MS = CHAT_REJECTION_RETENTION_DAYS * 24 * 60 * 60 * 1000;
export const MAX_CHAT_SECURITY_EVENT_DELETES_PER_RUN = 500;

export interface ChatSecurityEventRow extends ChatSecurityEvent {
  readonly id: number;
  readonly expiresAt: string;
}

export interface ChatSecurityEventStore extends ChatSecurityEventRecorder {
  listExpired(now: Date, limit?: number): Promise<readonly ChatSecurityEventRow[]>;
  purgeExpired(now: Date, limit?: number): Promise<number>;
}

interface SecurityEventRow {
  readonly id: number;
  readonly tenant_id: string;
  readonly event_kind: string;
  readonly platform: string;
  readonly route_path: string;
  readonly actor_key: string;
  readonly operation: string | null;
  readonly reason: string;
  readonly outcome: number;
  readonly replay_key: string | null;
  readonly occurred_at: string;
  readonly expires_at: string;
}

const OPERATIONS: readonly ChatOperationKind[] = [
  "query-posture",
  "acknowledge-alert",
  "approve-change",
  "decline-change",
];

export function createD1ChatSecurityEventStore(database: TenantDatabase): ChatSecurityEventStore {
  return {
    async record(event) {
      const normalized = normalizeEvent(event);
      await database
        .prepare(
          `INSERT INTO chat_security_event (
             tenant_id, event_kind, platform, route_path, actor_key, operation,
             reason, outcome, replay_key, occurred_at, expires_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          normalized.tenantId,
          normalized.kind,
          normalized.platform,
          normalized.routePath,
          normalized.actor,
          normalized.operation,
          normalized.reason,
          normalized.outcome,
          normalized.replayKey,
          normalized.occurredAt,
          chatSecurityEventExpiry(normalized.occurredAt),
        )
        .run();
    },

    async listExpired(now, limit = MAX_CHAT_SECURITY_EVENT_DELETES_PER_RUN) {
      const maximum = boundedLimit(limit);
      const cutoff = canonicalTimestamp(now.toISOString(), "chat security retention time");
      const result = await database
        .prepare(
          `SELECT id, tenant_id, event_kind, platform, route_path, actor_key,
                  operation, reason, outcome, replay_key, occurred_at, expires_at
             FROM chat_security_event
            WHERE expires_at <= ?
            ORDER BY expires_at, id
            LIMIT ?`,
        )
        .bind(cutoff, maximum)
        .all();
      return (result.results as SecurityEventRow[]).map(securityEventFromRow);
    },

    async purgeExpired(now, limit = MAX_CHAT_SECURITY_EVENT_DELETES_PER_RUN) {
      const maximum = boundedLimit(limit);
      const cutoff = canonicalTimestamp(now.toISOString(), "chat security retention time");
      const result = await database
        .prepare(
          `SELECT id FROM chat_security_event
            WHERE expires_at <= ?
            ORDER BY expires_at, id
            LIMIT ?`,
        )
        .bind(cutoff, maximum + 1)
        .all();
      const ids = result.results
        .slice(0, maximum)
        .map((row) => (row as { readonly id?: unknown }).id)
        .filter((id): id is number => typeof id === "number" && Number.isSafeInteger(id) && id > 0);
      if (ids.length === 0) return 0;
      let totalDeleted = 0;
      for (const chunk of chunkArray(ids, D1_IN_CLAUSE_CHUNK_SIZE - 1)) {
        const deleted = await database
          .prepare(
            `DELETE FROM chat_security_event
              WHERE id IN (${chunk.map(() => "?").join(", ")})
                AND expires_at <= ?`,
          )
          .bind(...chunk, cutoff)
          .run();
        totalDeleted += (deleted as { meta?: { changes?: number } }).meta?.changes ?? 0;
      }
      return totalDeleted;
    },
  };
}

export function chatSecurityEventExpiry(occurredAt: string): string {
  const timestamp = canonicalTimestamp(occurredAt, "chat security event timestamp");
  const expiresAt = new Date(new Date(timestamp).valueOf() + CHAT_REJECTION_RETENTION_MS);
  if (Number.isNaN(expiresAt.valueOf())) {
    throw new Error("chat security event expiry is invalid");
  }
  return expiresAt.toISOString();
}

function normalizeEvent(event: ChatSecurityEvent): ChatSecurityEvent {
  const platform = chatPlatform(event.platform);
  const expectedRoute = `/integrations/${platform}` as const;
  if (event.routePath !== expectedRoute) throw new Error("chat security event route is invalid");
  const tenantId = requiredText(event.tenantId, 320, "chat security tenant");
  const actor = requiredText(event.actor, 512, "chat security actor");
  const reason = requiredReason(event.reason);
  const operation = event.operation === null ? null : chatOperation(event.operation);
  const replayKey =
    event.replayKey === null ? null : requiredDigest(event.replayKey, "chat security replay key");
  if (event.kind === "replay") {
    if (replayKey === null) {
      throw new Error("chat replay event requires a tenant and replay key");
    }
  } else if (event.kind !== "rejection") {
    throw new Error("chat security event kind is invalid");
  } else if (replayKey !== null) {
    throw new Error("chat rejection event cannot retain a replay key");
  }
  if (!Number.isSafeInteger(event.outcome) || event.outcome < 100 || event.outcome > 599) {
    throw new Error("chat security event outcome is invalid");
  }
  return {
    kind: event.kind,
    tenantId,
    platform,
    routePath: expectedRoute,
    actor,
    operation,
    reason,
    outcome: event.outcome,
    replayKey,
    occurredAt: canonicalTimestamp(event.occurredAt, "chat security event timestamp"),
  };
}

function securityEventFromRow(row: SecurityEventRow): ChatSecurityEventRow {
  if (!Number.isSafeInteger(row.id) || row.id < 1) {
    throw new Error("chat security event row id is invalid");
  }
  const event = normalizeEvent({
    kind: row.event_kind as ChatSecurityEvent["kind"],
    tenantId: row.tenant_id,
    platform: row.platform as ChatPlatform,
    routePath: row.route_path as ChatSecurityEvent["routePath"],
    actor: row.actor_key,
    operation: row.operation as ChatOperationKind | null,
    reason: row.reason,
    outcome: row.outcome,
    replayKey: row.replay_key,
    occurredAt: row.occurred_at,
  });
  const expiresAt = canonicalTimestamp(row.expires_at, "chat security event expiry");
  if (expiresAt !== chatSecurityEventExpiry(event.occurredAt)) {
    throw new Error("chat security event expiry is invalid");
  }
  return Object.freeze({ ...event, id: row.id, expiresAt });
}

function chatPlatform(value: unknown): ChatPlatform {
  if (value === "slack" || value === "teams") return value;
  throw new Error("chat security event platform is invalid");
}

function chatOperation(value: unknown): ChatOperationKind {
  if (typeof value === "string" && OPERATIONS.includes(value as ChatOperationKind)) {
    return value as ChatOperationKind;
  }
  throw new Error("chat security event operation is invalid");
}

function requiredReason(value: unknown): string {
  if (typeof value !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(value)) {
    throw new Error("chat security event reason is invalid");
  }
  if (value.length > 128) throw new Error("chat security event reason is invalid");
  return value;
}

function requiredDigest(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/u.test(value)) {
    throw new Error(`${label} is invalid`);
  }
  return value;
}

function requiredText(value: unknown, maximum: number, label: string): string {
  if (typeof value !== "string") throw new Error(`${label} is invalid`);
  const normalized = value.trim();
  if (
    normalized.length === 0 ||
    normalized.length > maximum ||
    [...normalized].some((character) => (character.codePointAt(0) ?? 0) < 32)
  ) {
    throw new Error(`${label} is invalid`);
  }
  return normalized;
}

function canonicalTimestamp(value: string, label: string): string {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)) {
    throw new Error(`${label} is invalid`);
  }
  const date = new Date(value);
  if (Number.isNaN(date.valueOf()) || date.toISOString() !== value) {
    throw new Error(`${label} is invalid`);
  }
  return value;
}

function boundedLimit(value: number): number {
  if (
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > MAX_CHAT_SECURITY_EVENT_DELETES_PER_RUN
  ) {
    throw new Error("chat security retention limit is invalid");
  }
  return value;
}
