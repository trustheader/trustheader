import { DurableObject } from "cloudflare:workers";

export const INBOUND_EXTRACTION_COUNTER_ATTEMPTS_PER_MINUTE = 60;
export const INBOUND_EXTRACTION_COUNTER_MINUTE_MS = 60_000;

export interface InboundExtractionCounterReservation {
  readonly reserved: boolean;
  /** Server-clock UTC minute used for the matching D1 bucket. */
  readonly bucketStart: string;
}

export interface InboundExtractionCounterStateStub {
  reserve(): Promise<InboundExtractionCounterReservation>;
}

type AttemptRow = Record<string, SqlStorageValue> & {
  readonly bucket_start: number;
  readonly attempt_count: number;
};

/**
 * Tenant-addressed durable capacity reservation for extraction observations.
 * The object stores no message, shape or error data. Its SQLite row is the
 * durable part of the unauthenticated-volume bound and survives eviction.
 */
export class InboundExtractionCounterState extends DurableObject<Cloudflare.IngestEnv> {
  constructor(ctx: DurableObjectState, env: Cloudflare.IngestEnv) {
    super(ctx, env);
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS inbound_extraction_counter_minute (
        bucket_start INTEGER PRIMARY KEY,
        attempt_count INTEGER NOT NULL CHECK (
          attempt_count BETWEEN 0 AND ${INBOUND_EXTRACTION_COUNTER_ATTEMPTS_PER_MINUTE}
        )
      ) WITHOUT ROWID;
    `);
  }

  reserve(): Promise<InboundExtractionCounterReservation> {
    const now = Date.now();
    const bucketStartMs =
      Math.floor(now / INBOUND_EXTRACTION_COUNTER_MINUTE_MS) * INBOUND_EXTRACTION_COUNTER_MINUTE_MS;
    const reserved = this.ctx.storage.transactionSync(() => {
      const row = this.ctx.storage.sql
        .exec<AttemptRow>(
          `SELECT bucket_start, attempt_count
             FROM inbound_extraction_counter_minute
            WHERE bucket_start = ?`,
          bucketStartMs,
        )
        .toArray()[0];
      if (row !== undefined) {
        if (
          row.bucket_start !== bucketStartMs ||
          !Number.isSafeInteger(row.attempt_count) ||
          row.attempt_count < 0 ||
          row.attempt_count > INBOUND_EXTRACTION_COUNTER_ATTEMPTS_PER_MINUTE
        ) {
          throw new Error("Inbound extraction counter state is inconsistent.");
        }
        if (row.attempt_count >= INBOUND_EXTRACTION_COUNTER_ATTEMPTS_PER_MINUTE) {
          // The post-cap path is read-only. This is what keeps a hostile
          // source from turning rejected mail into unlimited storage writes.
          return false;
        }
        this.ctx.storage.sql.exec(
          `UPDATE inbound_extraction_counter_minute
              SET attempt_count = attempt_count + 1
            WHERE bucket_start = ?
              AND attempt_count < ${INBOUND_EXTRACTION_COUNTER_ATTEMPTS_PER_MINUTE}`,
          bucketStartMs,
        );
        return true;
      }

      this.ctx.storage.sql.exec(
        `INSERT INTO inbound_extraction_counter_minute (bucket_start, attempt_count)
         VALUES (?, 1)`,
        bucketStartMs,
      );
      return true;
    });

    return Promise.resolve({
      reserved,
      bucketStart: new Date(bucketStartMs).toISOString(),
    });
  }
}
