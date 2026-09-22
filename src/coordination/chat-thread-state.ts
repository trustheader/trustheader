import { DurableObject } from "cloudflare:workers";

import type {
  ChatOperationKind,
  ChatReplayReservation,
  ChatTerminalOutcome,
} from "../integrations/chat/types";

export const CHAT_STATE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const CLEANUP_PAGE = 128;
const OPERATIONS: readonly ChatOperationKind[] = [
  "query-posture",
  "acknowledge-alert",
  "approve-change",
  "decline-change",
];
const OUTCOMES: readonly ChatTerminalOutcome[] = ["succeeded", "denied", "failed"];

type ReplayRow = Record<string, SqlStorageValue> & {
  outcome: ChatTerminalOutcome | null;
};

export class ChatThreadState extends DurableObject<Cloudflare.PublicEnv> {
  constructor(ctx: DurableObjectState, env: Cloudflare.PublicEnv) {
    super(ctx, env);
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS chat_replay (
        replay_key TEXT PRIMARY KEY,
        operation TEXT NOT NULL,
        opaque_product_id TEXT,
        message_reference TEXT NOT NULL,
        first_seen_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        outcome TEXT
      );
      CREATE INDEX IF NOT EXISTS chat_replay_by_expiry
        ON chat_replay (expires_at, replay_key);
      CREATE TABLE IF NOT EXISTS chat_callback_replay (
        replay_key TEXT PRIMARY KEY,
        first_seen_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        outcome TEXT
      );
      CREATE INDEX IF NOT EXISTS chat_callback_replay_by_expiry
        ON chat_callback_replay (expires_at, replay_key);
    `);
  }

  async reserveCallbackReplay(replayKeyValue: string): Promise<ChatReplayReservation> {
    const replayKey = digest(replayKeyValue, "replay key");
    const now = Date.now();
    const expiresAt = now + CHAT_STATE_RETENTION_MS;
    const inserted =
      this.ctx.storage.sql
        .exec<Record<string, SqlStorageValue> & { replay_key: string }>(
          `INSERT OR IGNORE INTO chat_callback_replay
            (replay_key, first_seen_at, expires_at, outcome)
           VALUES (?, ?, ?, NULL)
           RETURNING replay_key`,
          replayKey,
          now,
          expiresAt,
        )
        .toArray().length === 1;
    const row = this.ctx.storage.sql
      .exec<ReplayRow>("SELECT outcome FROM chat_callback_replay WHERE replay_key = ?", replayKey)
      .one();
    await this.#scheduleEarliestExpiry();
    return {
      reserved: inserted,
      priorOutcome: inserted || row.outcome === null ? null : terminalOutcome(row.outcome),
    };
  }

  completeCallbackReplay(
    replayKeyValue: string,
    outcomeValue: ChatTerminalOutcome,
  ): Promise<ChatTerminalOutcome> {
    const replayKey = digest(replayKeyValue, "replay key");
    const outcome = terminalOutcome(outcomeValue);
    this.ctx.storage.sql.exec(
      "UPDATE chat_callback_replay SET outcome = COALESCE(outcome, ?) WHERE replay_key = ?",
      outcome,
      replayKey,
    );
    const row = this.ctx.storage.sql
      .exec<ReplayRow>("SELECT outcome FROM chat_callback_replay WHERE replay_key = ?", replayKey)
      .one();
    return Promise.resolve(terminalOutcome(row.outcome));
  }

  async reserve(input: {
    readonly replayKey: string;
    readonly operation: ChatOperationKind;
    readonly opaqueProductId: string | null;
    readonly messageReference: string;
  }): Promise<ChatReplayReservation> {
    const replayKey = digest(input.replayKey, "replay key");
    const operation = operationKind(input.operation);
    const opaqueProductId = optionalBounded(input.opaqueProductId, 128, "product ID");
    const messageReference = bounded(input.messageReference, 256, "message reference");
    const now = Date.now();
    const expiresAt = now + CHAT_STATE_RETENTION_MS;
    const inserted =
      this.ctx.storage.sql
        .exec<Record<string, SqlStorageValue> & { replay_key: string }>(
          `INSERT OR IGNORE INTO chat_replay
        (replay_key, operation, opaque_product_id, message_reference, first_seen_at, expires_at, outcome)
       VALUES (?, ?, ?, ?, ?, ?, NULL)
       RETURNING replay_key`,
          replayKey,
          operation,
          opaqueProductId,
          messageReference,
          now,
          expiresAt,
        )
        .toArray().length === 1;
    const row = this.ctx.storage.sql
      .exec<ReplayRow>("SELECT outcome FROM chat_replay WHERE replay_key = ?", replayKey)
      .one();
    await this.#scheduleEarliestExpiry();
    return {
      reserved: inserted,
      priorOutcome: inserted || row.outcome === null ? null : terminalOutcome(row.outcome),
    };
  }

  complete(
    replayKeyValue: string,
    outcomeValue: ChatTerminalOutcome,
  ): Promise<ChatTerminalOutcome> {
    const replayKey = digest(replayKeyValue, "replay key");
    const outcome = terminalOutcome(outcomeValue);
    this.ctx.storage.sql.exec(
      "UPDATE chat_replay SET outcome = COALESCE(outcome, ?) WHERE replay_key = ?",
      outcome,
      replayKey,
    );
    const row = this.ctx.storage.sql
      .exec<ReplayRow>("SELECT outcome FROM chat_replay WHERE replay_key = ?", replayKey)
      .one();
    return Promise.resolve(terminalOutcome(row.outcome));
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    this.#purgeExpired("chat_replay", now);
    this.#purgeExpired("chat_callback_replay", now);
    await this.#scheduleEarliestExpiry();
  }

  #purgeExpired(table: "chat_replay" | "chat_callback_replay", now: number): void {
    this.ctx.storage.sql.exec(
      `DELETE FROM ${table} WHERE replay_key IN (
         SELECT replay_key FROM ${table}
         WHERE expires_at <= ?
         ORDER BY expires_at, replay_key
         LIMIT ?
       )`,
      now,
      CLEANUP_PAGE,
    );
  }

  async #scheduleEarliestExpiry(): Promise<void> {
    const row = this.ctx.storage.sql
      .exec<Record<string, SqlStorageValue> & { expires_at: number }>(
        `SELECT expires_at
           FROM (
             SELECT expires_at, replay_key FROM chat_replay
             UNION ALL
             SELECT expires_at, replay_key FROM chat_callback_replay
           )
          ORDER BY expires_at, replay_key
          LIMIT 1`,
      )
      .toArray()[0];
    if (row === undefined) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    await this.ctx.storage.setAlarm(Math.max(Date.now(), row.expires_at));
  }
}

function digest(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/u.test(value)) {
    throw new Error(`${label} is invalid`);
  }
  return value;
}

function operationKind(value: unknown): ChatOperationKind {
  if (typeof value !== "string" || !OPERATIONS.includes(value as ChatOperationKind)) {
    throw new Error("operation is invalid");
  }
  return value as ChatOperationKind;
}

function terminalOutcome(value: unknown): ChatTerminalOutcome {
  if (typeof value !== "string" || !OUTCOMES.includes(value as ChatTerminalOutcome)) {
    throw new Error("terminal outcome is invalid");
  }
  return value as ChatTerminalOutcome;
}

function bounded(value: unknown, maximum: number, label: string): string {
  if (typeof value !== "string" || value.length < 1 || value.length > maximum) {
    throw new Error(`${label} is invalid`);
  }
  return value;
}

function optionalBounded(value: unknown, maximum: number, label: string): string | null {
  return value === null ? null : bounded(value, maximum, label);
}
