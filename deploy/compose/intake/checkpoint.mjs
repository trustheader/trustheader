// Durable SQLite checkpoint store for IMAP mailbox polling. Persists UIDVALIDITY,
// last_uid, and processed message records atomically so a report is ingested once,
// including after process restarts or IMAP UIDVALIDITY resets.

import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const VALID_OUTCOMES = new Set(["accepted", "rejected", "oversized"]);

export class IntakeCheckpointStore {
  #db;
  #selectCheckpoint;
  #selectUid;
  #selectAcceptedDigest;
  #insertProcessed;
  #upsertCheckpoint;
  #updateUidValidity;

  constructor(dbPath) {
    if (dbPath !== ":memory:") {
      mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.#db = new DatabaseSync(dbPath);
    if (dbPath !== ":memory:") {
      this.#db.exec("PRAGMA journal_mode = WAL;");
    }
    this.#db.exec("PRAGMA synchronous = FULL;");
    this.#db.exec("PRAGMA busy_timeout = 5000;");
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS mailbox_checkpoint (
        mailbox_key TEXT PRIMARY KEY,
        uidvalidity INTEGER NOT NULL,
        last_uid INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS processed_imap_message (
        mailbox_key TEXT NOT NULL,
        uidvalidity INTEGER NOT NULL,
        uid INTEGER NOT NULL,
        content_sha256 TEXT,
        outcome TEXT NOT NULL CHECK (outcome IN ('accepted', 'rejected', 'oversized')),
        processed_at TEXT NOT NULL,
        PRIMARY KEY (mailbox_key, uidvalidity, uid)
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_processed_imap_message_sha256
        ON processed_imap_message (mailbox_key, content_sha256)
        WHERE content_sha256 IS NOT NULL;
    `);

    this.#selectCheckpoint = this.#db.prepare(
      "SELECT uidvalidity, last_uid FROM mailbox_checkpoint WHERE mailbox_key = ?",
    );
    this.#selectUid = this.#db.prepare(
      "SELECT outcome FROM processed_imap_message WHERE mailbox_key = ? AND uidvalidity = ? AND uid = ?",
    );
    this.#selectAcceptedDigest = this.#db.prepare(
      "SELECT 1 AS found FROM processed_imap_message WHERE mailbox_key = ? AND content_sha256 = ? AND outcome = 'accepted' LIMIT 1",
    );
    this.#insertProcessed = this.#db.prepare(`
      INSERT OR IGNORE INTO processed_imap_message (
        mailbox_key, uidvalidity, uid, content_sha256, outcome, processed_at
      ) VALUES (?, ?, ?, ?, ?, ?)
    `);
    this.#upsertCheckpoint = this.#db.prepare(`
      INSERT INTO mailbox_checkpoint (mailbox_key, uidvalidity, last_uid, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(mailbox_key) DO UPDATE SET
        last_uid = CASE
          WHEN excluded.uidvalidity = mailbox_checkpoint.uidvalidity
            THEN MAX(mailbox_checkpoint.last_uid, excluded.last_uid)
          ELSE excluded.last_uid
        END,
        uidvalidity = excluded.uidvalidity,
        updated_at = excluded.updated_at
    `);
    this.#updateUidValidity = this.#db.prepare(`
      INSERT INTO mailbox_checkpoint (mailbox_key, uidvalidity, last_uid, updated_at)
      VALUES (?, ?, 0, ?)
      ON CONFLICT(mailbox_key) DO UPDATE SET
        last_uid = CASE
          WHEN excluded.uidvalidity = mailbox_checkpoint.uidvalidity
            THEN mailbox_checkpoint.last_uid
          ELSE 0
        END,
        uidvalidity = excluded.uidvalidity,
        updated_at = excluded.updated_at
    `);
  }

  /** Returns the persisted `{ uidvalidity, lastUid }` for a mailbox, or null on first run. */
  getCheckpoint(mailboxKey) {
    const row = this.#selectCheckpoint.get(mailboxKey);
    if (!row) return null;
    return {
      uidvalidity: Number(row.uidvalidity),
      lastUid: Number(row.last_uid),
    };
  }

  /** Returns true when `(mailboxKey, uidvalidity, uid)` already has a terminal record. */
  isUidProcessed(mailboxKey, uidvalidity, uid) {
    return this.#selectUid.get(mailboxKey, uidvalidity, uid) !== undefined;
  }

  /** Returns true when a message with this SHA-256 digest was already accepted for the mailbox. */
  hasAcceptedDigest(mailboxKey, contentSha256) {
    if (!contentSha256) return false;
    return this.#selectAcceptedDigest.get(mailboxKey, contentSha256) !== undefined;
  }

  /** Records initial or rotated UIDVALIDITY when no new messages need advancing yet. */
  recordUidValidity(mailboxKey, uidvalidity, updatedAt = new Date().toISOString()) {
    this.#updateUidValidity.run(mailboxKey, uidvalidity, updatedAt);
  }

  /**
   * Atomically records a processed UID and advances `last_uid` in one transaction.
   * Never call this for transient `retry` outcomes.
   */
  recordProcessed({
    mailboxKey,
    uidvalidity,
    uid,
    contentSha256 = null,
    outcome,
    processedAt = new Date().toISOString(),
  }) {
    if (!VALID_OUTCOMES.has(outcome)) {
      throw new Error(`Invalid checkpoint outcome: ${String(outcome)}`);
    }
    this.#db.exec("BEGIN IMMEDIATE;");
    try {
      this.#insertProcessed.run(mailboxKey, uidvalidity, uid, contentSha256, outcome, processedAt);
      this.#upsertCheckpoint.run(mailboxKey, uidvalidity, uid, processedAt);
      this.#db.exec("COMMIT;");
    } catch (error) {
      this.#db.exec("ROLLBACK;");
      throw error;
    }
  }

  close() {
    this.#db.close();
  }
}
