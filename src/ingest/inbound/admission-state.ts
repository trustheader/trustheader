import { DurableObject } from "cloudflare:workers";

import {
  INBOUND_COPY_ADMISSION_WINDOWS_SECONDS,
  isInboundAdmissionCorrespondentKey,
  type InboundAdmissionBound,
  type InboundAdmissionDailyBudget,
  type InboundAdmissionLimits,
  type InboundAdmissionPolicy,
  type InboundAdmissionReservation,
} from "./admission";

type AdmissionWindow = "quota" | "rate" | "cardinality";
type CorrespondentWindow = "daily" | "rate";
type ReservationRejection = Extract<InboundAdmissionReservation, { readonly decision: "reject" }>;

type WindowUsage = Record<string, SqlStorageValue> & {
  used: number;
};

type CorrespondentUsage = Record<string, SqlStorageValue> & {
  messages: number;
  bytes: number;
};

type DominantCorrespondent = Record<string, SqlStorageValue> & {
  correspondent_key: string;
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

      CREATE TABLE IF NOT EXISTS inbound_admission_correspondent_window (
        kind TEXT NOT NULL CHECK (kind IN ('daily', 'rate')),
        starts_at INTEGER NOT NULL,
        correspondent_key TEXT NOT NULL,
        messages INTEGER NOT NULL CHECK (messages >= 0),
        bytes INTEGER NOT NULL CHECK (bytes >= 0),
        PRIMARY KEY (kind, starts_at, correspondent_key)
      ) WITHOUT ROWID;
    `);
  }

  reserve(input: {
    readonly tenantId: string;
    readonly correspondentKey: string;
    readonly rawSize: number;
    readonly receivedAt: string;
    readonly limits: InboundAdmissionLimits;
  }): Promise<InboundAdmissionReservation> {
    const reservation = validatedReservation(input);
    return Promise.resolve(
      this.ctx.storage.transactionSync(() => {
        this.#discardExpiredWindows(reservation);

        const dailyCorrespondent = this.#correspondentUsage(
          "daily",
          reservation.dayStartsAt,
          reservation.correspondentKey,
        );
        const noveltyBound =
          dailyCorrespondent === undefined ? null : this.#noveltyBound(reservation);
        if (noveltyBound !== null) {
          return this.#reject(
            "fairness-reserved",
            noveltyBound,
            "daily",
            reservation.dayStartsAt,
            reservation,
          );
        }

        const quota = this.#usage("quota", reservation.dayStartsAt);
        if (quota + reservation.rawSize > reservation.limits.tenantQuotaBytesPerDay) {
          return this.#reject(
            "quota-exhausted",
            "quota",
            "daily",
            reservation.dayStartsAt,
            reservation,
          );
        }
        const rate = this.#usage("rate", reservation.rateStartsAt);
        if (rate >= reservation.limits.tenantRateMessagesPerMinute) {
          return this.#reject(
            "rate-limited",
            "rate",
            "rate",
            reservation.rateStartsAt,
            reservation,
          );
        }
        const cardinality = this.#usage("cardinality", reservation.dayStartsAt);
        if (cardinality >= reservation.limits.tenantCardinalityMessagesPerDay) {
          return this.#reject(
            "cardinality-exhausted",
            "cardinality",
            "daily",
            reservation.dayStartsAt,
            reservation,
          );
        }

        this.#addUsage("quota", reservation.dayStartsAt, reservation.rawSize);
        this.#addUsage("rate", reservation.rateStartsAt, 1);
        this.#addUsage("cardinality", reservation.dayStartsAt, 1);
        this.#addCorrespondentUsage(
          "daily",
          reservation.dayStartsAt,
          reservation.correspondentKey,
          reservation.rawSize,
        );
        this.#addCorrespondentUsage(
          "rate",
          reservation.rateStartsAt,
          reservation.correspondentKey,
          reservation.rawSize,
        );
        return { decision: "admit", dailyBudget: this.#dailyBudget(reservation) };
      }),
    );
  }

  #noveltyBound(reservation: Reservation): "cardinality" | "quota" | null {
    const quota = this.#usage("quota", reservation.dayStartsAt);
    const cardinality = this.#usage("cardinality", reservation.dayStartsAt);
    if (
      cardinality >=
      reservation.limits.tenantCardinalityMessagesPerDay -
        reservation.limits.noveltyReserveMessagesPerDay
    ) {
      return "cardinality";
    }
    if (
      quota + reservation.rawSize >
      reservation.limits.tenantQuotaBytesPerDay - reservation.limits.noveltyReserveBytesPerDay
    ) {
      return "quota";
    }
    return null;
  }

  #reject(
    reason: ReservationRejection["reason"],
    bound: InboundAdmissionBound,
    window: CorrespondentWindow,
    startsAt: number,
    reservation: Reservation,
  ): ReservationRejection {
    return {
      decision: "reject",
      reason,
      bound,
      consumingCorrespondentKey: this.#dominantCorrespondent(
        window,
        startsAt,
        bound === "quota" ? "bytes" : "messages",
      ),
      dailyBudget: this.#dailyBudget(reservation),
    };
  }

  #dailyBudget(reservation: Reservation): InboundAdmissionDailyBudget {
    const messages = this.#usage("cardinality", reservation.dayStartsAt);
    const bytes = this.#usage("quota", reservation.dayStartsAt);
    return {
      messages: {
        used: messages,
        limit: reservation.limits.tenantCardinalityMessagesPerDay,
        remaining: reservation.limits.tenantCardinalityMessagesPerDay - messages,
      },
      bytes: {
        used: bytes,
        limit: reservation.limits.tenantQuotaBytesPerDay,
        remaining: reservation.limits.tenantQuotaBytesPerDay - bytes,
      },
    };
  }

  #discardExpiredWindows(reservation: Reservation): void {
    this.ctx.storage.sql.exec(
      `DELETE FROM inbound_admission_window
       WHERE (kind = 'rate' AND starts_at < ?)
          OR (kind IN ('quota', 'cardinality') AND starts_at < ?)`,
      reservation.rateStartsAt,
      reservation.dayStartsAt,
    );
    this.ctx.storage.sql.exec(
      `DELETE FROM inbound_admission_correspondent_window
       WHERE (kind = 'rate' AND starts_at < ?)
          OR (kind = 'daily' AND starts_at < ?)`,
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

  #correspondentUsage(
    kind: CorrespondentWindow,
    startsAt: number,
    correspondentKey: string,
  ): CorrespondentUsage | undefined {
    const row = this.ctx.storage.sql
      .exec<CorrespondentUsage>(
        `SELECT messages, bytes FROM inbound_admission_correspondent_window
         WHERE kind = ? AND starts_at = ? AND correspondent_key = ?`,
        kind,
        startsAt,
        correspondentKey,
      )
      .toArray()[0];
    if (row === undefined) return undefined;
    if (
      !Number.isSafeInteger(row.messages) ||
      !Number.isSafeInteger(row.bytes) ||
      row.messages < 0 ||
      row.bytes < 0
    ) {
      throw new Error("Inbound admission correspondent state is inconsistent.");
    }
    return row;
  }

  #dominantCorrespondent(
    kind: CorrespondentWindow,
    startsAt: number,
    metric: "bytes" | "messages",
  ): string | null {
    const row = this.ctx.storage.sql
      .exec<DominantCorrespondent>(
        `SELECT correspondent_key FROM inbound_admission_correspondent_window
         WHERE kind = ? AND starts_at = ?
         ORDER BY CASE WHEN ? = 'bytes' THEN bytes ELSE messages END DESC,
                  CASE WHEN ? = 'bytes' THEN messages ELSE bytes END DESC,
                  correspondent_key ASC
         LIMIT 1`,
        kind,
        startsAt,
        metric,
        metric,
      )
      .toArray()[0];
    if (row === undefined) return null;
    if (!isInboundAdmissionCorrespondentKey(row.correspondent_key)) {
      throw new Error("Inbound admission correspondent state is inconsistent.");
    }
    return row.correspondent_key;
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

  #addCorrespondentUsage(
    kind: CorrespondentWindow,
    startsAt: number,
    correspondentKey: string,
    bytes: number,
  ): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO inbound_admission_correspondent_window
         (kind, starts_at, correspondent_key, messages, bytes)
       VALUES (?, ?, ?, 1, ?)
       ON CONFLICT (kind, starts_at, correspondent_key) DO UPDATE SET
         messages = messages + 1,
         bytes = bytes + excluded.bytes`,
      kind,
      startsAt,
      correspondentKey,
      bytes,
    );
  }
}

interface Reservation {
  readonly correspondentKey: string;
  readonly rawSize: number;
  readonly limits: InboundAdmissionLimits;
  readonly rateStartsAt: number;
  readonly dayStartsAt: number;
}

function validatedReservation(input: {
  readonly tenantId: string;
  readonly correspondentKey: string;
  readonly rawSize: number;
  readonly receivedAt: string;
  readonly limits: InboundAdmissionLimits;
}): Reservation {
  if (input.tenantId.trim() === "") throw new Error("Inbound admission tenant is invalid.");
  if (!isInboundAdmissionCorrespondentKey(input.correspondentKey)) {
    throw new Error("Inbound admission correspondent identity is invalid.");
  }
  if (!Number.isSafeInteger(input.rawSize) || input.rawSize < 0) {
    throw new Error("Inbound admission size is invalid.");
  }
  const receivedAt = Date.parse(input.receivedAt);
  if (!Number.isSafeInteger(receivedAt)) {
    throw new Error("Inbound admission receipt time is invalid.");
  }
  const limits = input.limits;
  for (const limit of Object.values(limits)) {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new Error("Inbound admission limits are invalid.");
    }
  }
  if (
    limits.noveltyReserveMessagesPerDay > limits.tenantCardinalityMessagesPerDay ||
    limits.noveltyReserveBytesPerDay > limits.tenantQuotaBytesPerDay
  ) {
    throw new Error("Inbound admission novelty reserve is invalid.");
  }
  const rateWindowMs = INBOUND_COPY_ADMISSION_WINDOWS_SECONDS.rate * 1_000;
  const dayWindowMs = INBOUND_COPY_ADMISSION_WINDOWS_SECONDS.daily * 1_000;
  return {
    correspondentKey: input.correspondentKey,
    rawSize: input.rawSize,
    limits,
    rateStartsAt: Math.floor(receivedAt / rateWindowMs) * rateWindowMs,
    dayStartsAt: Math.floor(receivedAt / dayWindowMs) * dayWindowMs,
  };
}
