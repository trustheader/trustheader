export const INBOUND_MESSAGE_MAX_BYTES = 25 * 1024 * 1024;

/**
 * A daily capacity is expressed in message equivalents. Each equivalent is
 * intentionally much larger than the historical 26 KiB pairing so a normal
 * journal wrapper does not unexpectedly make bytes the tighter daily limit.
 */
export const INBOUND_COPY_ADMISSION_MESSAGE_EQUIVALENT_BYTES = 256 * 1024;
export const INBOUND_COPY_ADMISSION_NOVELTY_RESERVE_DIVISOR = 10;

/**
 * Deployment values are canonical declarations, not runtime fallbacks:
 * absent or malformed values fail closed. The byte budget is derived from the
 * cardinality capacity and the stated message-equivalent model below.
 */
export const INBOUND_COPY_ADMISSION_DEFAULTS = Object.freeze({
  tenantRateMessagesPerMinute: 60,
  tenantCardinalityMessagesPerDay: 10_000,
});

export const INBOUND_COPY_ADMISSION_CONFIG_KEYS = Object.freeze({
  tenantRateMessagesPerMinute: "INBOUND_COPY_TENANT_RATE_MESSAGES_PER_MINUTE",
  tenantCardinalityMessagesPerDay: "INBOUND_COPY_TENANT_CARDINALITY_MESSAGES_PER_DAY",
} as const);

export const INBOUND_COPY_ADMISSION_WINDOWS_SECONDS = Object.freeze({
  rate: 60,
  daily: 86_400,
});

export type InboundAdmissionConfigKey =
  (typeof INBOUND_COPY_ADMISSION_CONFIG_KEYS)[keyof typeof INBOUND_COPY_ADMISSION_CONFIG_KEYS];

export type InboundAdmissionConfigEnvironment = Partial<Record<InboundAdmissionConfigKey, string>>;

export interface InboundAdmissionLimits {
  readonly tenantRateMessagesPerMinute: number;
  readonly tenantCardinalityMessagesPerDay: number;
  readonly tenantQuotaBytesPerDay: number;
  readonly noveltyReserveMessagesPerDay: number;
  readonly noveltyReserveBytesPerDay: number;
}

type InboundAdmissionConfigurationResult =
  | { readonly valid: true; readonly limits: InboundAdmissionLimits }
  | {
      readonly valid: false;
      readonly reason: "configuration-unavailable" | "configuration-invalid";
      readonly key: InboundAdmissionConfigKey;
    };

/**
 * Reads the independent rate and daily message capacity. The daily byte cap
 * and its novelty reserve are derived from that capacity, never configured as
 * a second, silently divergent daily limit.
 */
export function readInboundAdmissionConfig(
  environment: InboundAdmissionConfigEnvironment,
): InboundAdmissionConfigurationResult {
  const rate = readPositiveInteger(
    environment[INBOUND_COPY_ADMISSION_CONFIG_KEYS.tenantRateMessagesPerMinute],
    INBOUND_COPY_ADMISSION_CONFIG_KEYS.tenantRateMessagesPerMinute,
  );
  if (!rate.valid) return rate;
  const cardinality = readPositiveInteger(
    environment[INBOUND_COPY_ADMISSION_CONFIG_KEYS.tenantCardinalityMessagesPerDay],
    INBOUND_COPY_ADMISSION_CONFIG_KEYS.tenantCardinalityMessagesPerDay,
  );
  if (!cardinality.valid) return cardinality;
  const tenantQuotaBytesPerDay =
    cardinality.value * INBOUND_COPY_ADMISSION_MESSAGE_EQUIVALENT_BYTES;
  const noveltyReserveMessagesPerDay = Math.max(
    1,
    Math.floor(cardinality.value / INBOUND_COPY_ADMISSION_NOVELTY_RESERVE_DIVISOR),
  );
  const noveltyReserveBytesPerDay =
    noveltyReserveMessagesPerDay * INBOUND_COPY_ADMISSION_MESSAGE_EQUIVALENT_BYTES;
  if (
    !Number.isSafeInteger(tenantQuotaBytesPerDay) ||
    !Number.isSafeInteger(noveltyReserveBytesPerDay)
  ) {
    return {
      valid: false,
      reason: "configuration-invalid",
      key: INBOUND_COPY_ADMISSION_CONFIG_KEYS.tenantCardinalityMessagesPerDay,
    };
  }
  return {
    valid: true,
    limits: {
      tenantRateMessagesPerMinute: rate.value,
      tenantCardinalityMessagesPerDay: cardinality.value,
      tenantQuotaBytesPerDay,
      noveltyReserveMessagesPerDay,
      noveltyReserveBytesPerDay,
    },
  };
}

function readPositiveInteger(
  value: string | undefined,
  key: InboundAdmissionConfigKey,
):
  | { readonly valid: true; readonly value: number }
  | {
      readonly valid: false;
      readonly reason: "configuration-unavailable" | "configuration-invalid";
      readonly key: InboundAdmissionConfigKey;
    } {
  if (value === undefined) return { valid: false, reason: "configuration-unavailable", key };
  if (!/^[1-9]\d*$/.test(value)) {
    return { valid: false, reason: "configuration-invalid", key };
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    return { valid: false, reason: "configuration-invalid", key };
  }
  return { valid: true, value: parsed };
}

export type InboundAdmissionRejection =
  | "feature-disabled"
  | "invalid-size"
  | "message-too-large"
  | "configuration-unavailable"
  | "configuration-invalid"
  | "correspondent-unavailable"
  | "policy-unavailable"
  | "quota-exhausted"
  | "rate-limited"
  | "cardinality-exhausted"
  | "fairness-reserved";

export type InboundAdmissionBound = "quota" | "rate" | "cardinality";

export interface InboundAdmissionDailyBudget {
  readonly messages: {
    readonly used: number;
    readonly limit: number;
    readonly remaining: number;
  };
  readonly bytes: {
    readonly used: number;
    readonly limit: number;
    readonly remaining: number;
  };
}

export type InboundAdmissionReservation =
  | { readonly decision: "admit"; readonly dailyBudget: InboundAdmissionDailyBudget }
  | {
      readonly decision: "reject";
      readonly reason:
        | "quota-exhausted"
        | "rate-limited"
        | "cardinality-exhausted"
        | "fairness-reserved";
      readonly bound: InboundAdmissionBound;
      readonly consumingCorrespondentKey: string | null;
      readonly dailyBudget: InboundAdmissionDailyBudget;
    };

export type InboundAdmissionResult =
  | { readonly admitted: true; readonly dailyBudget?: InboundAdmissionDailyBudget }
  | {
      readonly admitted: false;
      readonly reason: InboundAdmissionRejection;
      readonly bound?: InboundAdmissionBound;
      readonly consumingCorrespondentKey?: string | null;
      readonly dailyBudget?: InboundAdmissionDailyBudget;
    };

const correspondentKeyPattern = /^inbound-admission-v1:[0-9a-f]{64}$/u;

/** Wraps existing HMAC material in the versioned, non-address identity accepted by admission. */
export function inboundAdmissionCorrespondentKey(senderHmac: string): string {
  if (!/^[0-9a-f]{64}$/u.test(senderHmac)) {
    throw new Error("Inbound admission correspondent HMAC is invalid.");
  }
  return `inbound-admission-v1:${senderHmac}`;
}

export function isInboundAdmissionCorrespondentKey(value: unknown): value is string {
  return typeof value === "string" && correspondentKeyPattern.test(value);
}

export interface InboundAdmissionPolicy {
  reserve(input: {
    readonly tenantId: string;
    readonly correspondentKey: string;
    readonly rawSize: number;
    readonly receivedAt: string;
    readonly limits: InboundAdmissionLimits;
  }): Promise<InboundAdmissionReservation>;
}

/** Performs cheap raw-size protection before bounded identity extraction or state reservation. */
export async function admitInboundCopy(input: {
  readonly enabled: boolean;
  readonly tenantId: string;
  readonly correspondentKey?: string;
  readonly rawSize: number;
  readonly receivedAt: string;
  readonly config: InboundAdmissionConfigEnvironment;
  readonly policy?: InboundAdmissionPolicy;
}): Promise<InboundAdmissionResult> {
  if (!input.enabled) return { admitted: false, reason: "feature-disabled" };
  const configuration = readInboundAdmissionConfig(input.config);
  if (!configuration.valid) return { admitted: false, reason: configuration.reason };
  if (!Number.isSafeInteger(input.rawSize) || input.rawSize < 0) {
    return { admitted: false, reason: "invalid-size" };
  }
  if (input.rawSize > INBOUND_MESSAGE_MAX_BYTES) {
    return { admitted: false, reason: "message-too-large" };
  }
  if (input.rawSize > configuration.limits.tenantQuotaBytesPerDay) {
    return { admitted: false, reason: "quota-exhausted", bound: "quota" };
  }
  if (!isInboundAdmissionCorrespondentKey(input.correspondentKey)) {
    return { admitted: false, reason: "correspondent-unavailable" };
  }
  if (input.policy === undefined) return { admitted: false, reason: "policy-unavailable" };
  let reservation: InboundAdmissionReservation;
  try {
    reservation = await input.policy.reserve({
      tenantId: input.tenantId,
      correspondentKey: input.correspondentKey,
      rawSize: input.rawSize,
      receivedAt: input.receivedAt,
      limits: configuration.limits,
    });
  } catch {
    return { admitted: false, reason: "policy-unavailable" };
  }
  if (reservation.decision === "admit") {
    return {
      admitted: true,
      ...(reservation.dailyBudget === undefined ? {} : { dailyBudget: reservation.dailyBudget }),
    };
  }
  return {
    admitted: false,
    reason: reservation.reason,
    bound: reservation.bound,
    consumingCorrespondentKey: reservation.consumingCorrespondentKey,
    ...(reservation.dailyBudget === undefined ? {} : { dailyBudget: reservation.dailyBudget }),
  };
}
