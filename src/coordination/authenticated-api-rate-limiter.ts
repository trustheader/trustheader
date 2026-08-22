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
        admitted_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS admission_by_time
        ON admission (admitted_at, sequence);
    `);
  }

  admit(): Promise<AuthenticatedApiRateLimitAdmission> {
    const now = Date.now();
    const cutoff = now - AUTHENTICATED_API_RATE_LIMIT_WINDOW_MS;
    this.ctx.storage.sql.exec("DELETE FROM admission WHERE admitted_at <= ?", cutoff);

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

    this.ctx.storage.sql.exec("INSERT INTO admission (admitted_at) VALUES (?)", now);
    return Promise.resolve({ admitted: true, retryAfterSeconds: 0 });
  }
}
import { DurableObject } from "cloudflare:workers";
