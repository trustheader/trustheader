import { DurableObject } from "cloudflare:workers";

import {
  INBOUND_COPY_ADMISSION_WINDOWS_SECONDS,
  type InboundAdmissionLimits,
  type InboundAdmissionPolicy,
} from "./admission";

type AdmissionWindow = "quota" | "rate" | "cardinality";

type WindowUsage = Record<string, SqlStorageValue> & {
  used: number;
};

export class InboundAdmissionState
  extends DurableObject<Cloudflare.IngestEnv>
  implements InboundAdmissionPolicy
{
  constructor(ctx: DurableObjectState, env: Cloudflare.IngestEnv) {
    super(ctx, env);
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS inbound_admission_window (
        kind TEXT NOT NULL CHECK (kind IN ('quota', 'rate', 'cardinality')),
        starts_at INTEGER NOT NULL,
        used INTEGER NOT NULL CHECK (used >= 0),
        PRIMARY KEY (kind, starts_at)
      ) WITHOUT ROWID;
    `);
  }

  reserve(input: {
    readonly tenantId: string;
    readonly rawSize: number;
    readonly receivedAt: string;
    readonly limits: InboundAdmissionLimits;
  }): Promise<"admit" | "quota-exhausted" | "rate-limited" | "cardinality-exhausted"> {
    const reservation = validatedReservation(input);
    return Promise.resolve(
      this.ctx.storage.transactionSync(() => {
        this.#discardExpiredWindows(reservation);

        const quota = this.#usage("quota", reservation.quotaStartsAt);
        if (quota + reservation.rawSize > reservation.limits.tenantQuotaBytesPerDay) {
          return "quota-exhausted";
        }
        const rate = this.#usage("rate", reservation.rateStartsAt);
        if (rate >= reservation.limits.tenantRateMessagesPerMinute) return "rate-limited";
        const cardinality = this.#usage("cardinality", reservation.dayStartsAt);
        if (cardinality >= reservation.limits.tenantCardinalityMessagesPerDay) {
          return "cardinality-exhausted";
        }

        this.#addUsage("quota", reservation.quotaStartsAt, reservation.rawSize);
        this.#addUsage("rate", reservation.rateStartsAt, 1);
        this.#addUsage("cardinality", reservation.dayStartsAt, 1);
        return "admit";
      }),
    );
  }

  #discardExpiredWindows(reservation: Reservation): void {
    this.ctx.storage.sql.exec(
      `DELETE FROM inbound_admission_window
       WHERE (kind = 'rate' AND starts_at < ?)
          OR (kind IN ('quota', 'cardinality') AND starts_at < ?)`,
      reservation.rateStartsAt,
      reservation.dayStartsAt,
    );
  }

  #usage(kind: AdmissionWindow, startsAt: number): number {
    const row = this.ctx.storage.sql
      .exec<WindowUsage>(
        "SELECT used FROM inbound_admission_window WHERE kind = ? AND starts_at = ?",
        kind,
        startsAt,
      )
      .toArray()[0];
    if (row === undefined || !Number.isSafeInteger(row.used) || row.used < 0) {
      if (row === undefined) return 0;
      throw new Error("Inbound admission state is inconsistent.");
    }
    return row.used;
  }

  #addUsage(kind: AdmissionWindow, startsAt: number, increment: number): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO inbound_admission_window (kind, starts_at, used) VALUES (?, ?, ?)
       ON CONFLICT (kind, starts_at) DO UPDATE SET used = used + excluded.used`,
      kind,
      startsAt,
      increment,
    );
  }
}

interface Reservation {
  readonly rawSize: number;
  readonly limits: InboundAdmissionLimits;
  readonly rateStartsAt: number;
  readonly dayStartsAt: number;
  readonly quotaStartsAt: number;
}

function validatedReservation(input: {
  readonly tenantId: string;
  readonly rawSize: number;
  readonly receivedAt: string;
  readonly limits: InboundAdmissionLimits;
}): Reservation {
  if (input.tenantId.trim() === "") throw new Error("Inbound admission tenant is invalid.");
  if (!Number.isSafeInteger(input.rawSize) || input.rawSize < 0) {
    throw new Error("Inbound admission size is invalid.");
  }
  const receivedAt = Date.parse(input.receivedAt);
  if (!Number.isSafeInteger(receivedAt))
    throw new Error("Inbound admission receipt time is invalid.");
  const limits = input.limits;
  for (const limit of Object.values(limits)) {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new Error("Inbound admission limits are invalid.");
    }
  }
  const rateWindowMs = INBOUND_COPY_ADMISSION_WINDOWS_SECONDS.rate * 1_000;
  const dayWindowMs = INBOUND_COPY_ADMISSION_WINDOWS_SECONDS.quota * 1_000;
  return {
    rawSize: input.rawSize,
    limits,
    rateStartsAt: Math.floor(receivedAt / rateWindowMs) * rateWindowMs,
    dayStartsAt: Math.floor(receivedAt / dayWindowMs) * dayWindowMs,
    quotaStartsAt: Math.floor(receivedAt / dayWindowMs) * dayWindowMs,
  };
}
