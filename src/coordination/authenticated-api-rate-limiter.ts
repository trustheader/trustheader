export const AUTHENTICATED_API_RATE_LIMIT_MAX_ADMISSIONS = 100;
export const AUTHENTICATED_API_RATE_LIMIT_WINDOW_MS = 60_000;

export interface AuthenticatedApiRateLimitAdmission {
  readonly admitted: boolean;
  readonly retryAfterSeconds: number;
}

type AdmissionSummary = Record<string, SqlStorageValue> & {
  admission_count: number;
  oldest_admitted_at: number | null;
};

type ExistingAdmission = Record<string, SqlStorageValue> & {
  sequence: number;
};

/**
 * One instance is addressed by the verified Access identity. Durable Object
 * serialization makes the read/check/write admission decision global and
 * atomic for that identity, irrespective of the request's edge location.
 */
export class AuthenticatedApiRateLimiter extends DurableObject<Cloudflare.AppEnv> {
  constructor(ctx: DurableObjectState, env: Cloudflare.AppEnv) {
    super(ctx, env);
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS admission (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        admitted_at INTEGER NOT NULL,
        request_key TEXT
      );
    `);
    const columns = this.ctx.storage.sql
      .exec<{ name: string }>("PRAGMA table_info(admission)")
      .toArray();
    if (!columns.some((column) => column.name === "request_key")) {
      this.ctx.storage.sql.exec("ALTER TABLE admission ADD COLUMN request_key TEXT");
    }
    this.ctx.storage.sql.exec(`
      CREATE INDEX IF NOT EXISTS admission_by_time
        ON admission (admitted_at, sequence);
      CREATE UNIQUE INDEX IF NOT EXISTS admission_by_request_key
        ON admission (request_key) WHERE request_key IS NOT NULL;
    `);
  }

  admit(requestKey?: string): Promise<AuthenticatedApiRateLimitAdmission> {
    const normalizedRequestKey = normalizeRequestKey(requestKey);
    const now = Date.now();
    const cutoff = now - AUTHENTICATED_API_RATE_LIMIT_WINDOW_MS;
    this.ctx.storage.sql.exec("DELETE FROM admission WHERE admitted_at <= ?", cutoff);

    if (normalizedRequestKey !== null) {
      const existing = this.ctx.storage.sql
        .exec<ExistingAdmission>(
          "SELECT sequence FROM admission WHERE request_key = ? LIMIT 1",
          normalizedRequestKey,
        )
        .toArray()[0];
      if (existing !== undefined) {
        return Promise.resolve({ admitted: true, retryAfterSeconds: 0 });
      }
    }

    const summary = this.ctx.storage.sql
      .exec<AdmissionSummary>(
        `SELECT COUNT(*) AS admission_count,
                MIN(admitted_at) AS oldest_admitted_at
         FROM admission`,
      )
      .toArray()[0];
    if (summary === undefined) {
      throw new Error("Authenticated API rate-limit state is unavailable.");
    }

    if (summary.admission_count >= AUTHENTICATED_API_RATE_LIMIT_MAX_ADMISSIONS) {
      const oldest = summary.oldest_admitted_at;
      if (oldest === null) {
        throw new Error("Authenticated API rate-limit state is inconsistent.");
      }
      return Promise.resolve({
        admitted: false,
        retryAfterSeconds: Math.max(
          1,
          Math.ceil((oldest + AUTHENTICATED_API_RATE_LIMIT_WINDOW_MS - now) / 1_000),
        ),
      });
    }

    this.ctx.storage.sql.exec(
      "INSERT INTO admission (admitted_at, request_key) VALUES (?, ?)",
      now,
      normalizedRequestKey,
    );
    return Promise.resolve({ admitted: true, retryAfterSeconds: 0 });
  }
}

function normalizeRequestKey(value: string | undefined): string | null {
  if (value === undefined) return null;
  const normalized = value.trim();
  if (normalized === "" || normalized.length > 128) {
    throw new Error("Authenticated API rate-limit request key is invalid.");
  }
  return normalized;
}
import { DurableObject } from "cloudflare:workers";
