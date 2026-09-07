export const INBOUND_MESSAGE_MAX_BYTES = 25 * 1024 * 1024;

/**
 * These windows are intentionally fixed while inbound analysis is opt-in. The
 * numeric values are deployment vars so an operator can tighten or widen the
 * policy without changing the admission code or enabling the feature. They
 * are canonical declarations, not a runtime fallback: missing or malformed
 * deployment values fail closed.
 */
export const INBOUND_COPY_ADMISSION_DEFAULTS = Object.freeze({
  tenantQuotaBytesPerDay: 256 * 1024 * 1024,
  tenantRateMessagesPerMinute: 60,
  tenantCardinalityMessagesPerDay: 10_000,
});

export const INBOUND_COPY_ADMISSION_CONFIG_KEYS = Object.freeze({
  tenantQuotaBytesPerDay: "INBOUND_COPY_TENANT_QUOTA_BYTES_PER_DAY",
  tenantRateMessagesPerMinute: "INBOUND_COPY_TENANT_RATE_MESSAGES_PER_MINUTE",
  tenantCardinalityMessagesPerDay: "INBOUND_COPY_TENANT_CARDINALITY_MESSAGES_PER_DAY",
} as const);

export const INBOUND_COPY_ADMISSION_WINDOWS_SECONDS = Object.freeze({
  quota: 86_400,
  rate: 60,
  cardinality: 86_400,
});

export type InboundAdmissionConfigKey =
  (typeof INBOUND_COPY_ADMISSION_CONFIG_KEYS)[keyof typeof INBOUND_COPY_ADMISSION_CONFIG_KEYS];

export type InboundAdmissionConfigEnvironment = Partial<Record<InboundAdmissionConfigKey, string>>;

export interface InboundAdmissionLimits {
  readonly tenantQuotaBytesPerDay: number;
  readonly tenantRateMessagesPerMinute: number;
  readonly tenantCardinalityMessagesPerDay: number;
}

type InboundAdmissionConfigurationResult =
  | { readonly valid: true; readonly limits: InboundAdmissionLimits }
  | {
      readonly valid: false;
      readonly reason: "configuration-unavailable" | "configuration-invalid";
      readonly key: InboundAdmissionConfigKey;
    };

/** Reads all inbound limits together so no caller can accidentally omit one dimension. */
export function readInboundAdmissionConfig(
  environment: InboundAdmissionConfigEnvironment,
): InboundAdmissionConfigurationResult {
  const quota = readPositiveInteger(
    environment[INBOUND_COPY_ADMISSION_CONFIG_KEYS.tenantQuotaBytesPerDay],
    INBOUND_COPY_ADMISSION_CONFIG_KEYS.tenantQuotaBytesPerDay,
  );
  if (!quota.valid) return quota;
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
  return {
    valid: true,
    limits: {
      tenantQuotaBytesPerDay: quota.value,
      tenantRateMessagesPerMinute: rate.value,
      tenantCardinalityMessagesPerDay: cardinality.value,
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
  | "policy-unavailable"
  | "quota-exhausted"
  | "rate-limited"
  | "cardinality-exhausted";

export type InboundAdmissionResult =
  | { readonly admitted: true }
  | { readonly admitted: false; readonly reason: InboundAdmissionRejection };

export interface InboundAdmissionPolicy {
  reserve(input: {
    readonly tenantId: string;
    readonly rawSize: number;
    readonly receivedAt: string;
    readonly limits: InboundAdmissionLimits;
  }): Promise<"admit" | "quota-exhausted" | "rate-limited" | "cardinality-exhausted">;
}

/** Performs every cheap edge check before the message stream is read. */
export async function admitInboundCopy(input: {
  readonly enabled: boolean;
  readonly tenantId: string;
  readonly rawSize: number;
  readonly receivedAt: string;
  readonly config: InboundAdmissionConfigEnvironment;
  readonly policy?: InboundAdmissionPolicy;
}): Promise<InboundAdmissionResult> {
  if (!input.enabled) return { admitted: false, reason: "feature-disabled" };
  const configuration = readInboundAdmissionConfig(input.config);
  if (!configuration.valid) {
    return { admitted: false, reason: configuration.reason };
  }
  if (!Number.isSafeInteger(input.rawSize) || input.rawSize < 0) {
    return { admitted: false, reason: "invalid-size" };
  }
  if (input.rawSize > INBOUND_MESSAGE_MAX_BYTES) {
    return { admitted: false, reason: "message-too-large" };
  }
  if (input.rawSize > configuration.limits.tenantQuotaBytesPerDay) {
    return { admitted: false, reason: "quota-exhausted" };
  }
  if (input.policy === undefined) return { admitted: false, reason: "policy-unavailable" };
  let reservation: Awaited<ReturnType<InboundAdmissionPolicy["reserve"]>>;
  try {
    reservation = await input.policy.reserve({
      tenantId: input.tenantId,
      rawSize: input.rawSize,
      receivedAt: input.receivedAt,
      limits: configuration.limits,
    });
  } catch {
    return { admitted: false, reason: "policy-unavailable" };
  }
  if (reservation === "admit") return { admitted: true };
  if (
    reservation === "quota-exhausted" ||
    reservation === "rate-limited" ||
    reservation === "cardinality-exhausted"
  ) {
    return { admitted: false, reason: reservation };
  }
  return { admitted: false, reason: "policy-unavailable" };
}
