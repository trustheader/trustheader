export const INBOUND_MESSAGE_MAX_BYTES = 25 * 1024 * 1024;

export type InboundAdmissionRejection =
  | "feature-disabled"
  | "invalid-size"
  | "message-too-large"
  | "policy-unavailable"
  | "quota-exhausted"
  | "rate-limited";

export type InboundAdmissionResult =
  | { readonly admitted: true }
  | { readonly admitted: false; readonly reason: InboundAdmissionRejection };

export interface InboundAdmissionPolicy {
  reserve(input: {
    readonly tenantId: string;
    readonly rawSize: number;
    readonly receivedAt: string;
  }): Promise<"admit" | "quota-exhausted" | "rate-limited">;
}

/** Performs every cheap edge check before the message stream is read. */
export async function admitInboundCopy(input: {
  readonly enabled: boolean;
  readonly tenantId: string;
  readonly rawSize: number;
  readonly receivedAt: string;
  readonly policy?: InboundAdmissionPolicy;
}): Promise<InboundAdmissionResult> {
  if (!input.enabled) return { admitted: false, reason: "feature-disabled" };
  if (!Number.isSafeInteger(input.rawSize) || input.rawSize < 0) {
    return { admitted: false, reason: "invalid-size" };
  }
  if (input.rawSize > INBOUND_MESSAGE_MAX_BYTES) {
    return { admitted: false, reason: "message-too-large" };
  }
  if (input.policy === undefined) return { admitted: false, reason: "policy-unavailable" };
  let reservation: Awaited<ReturnType<InboundAdmissionPolicy["reserve"]>>;
  try {
    reservation = await input.policy.reserve({
      tenantId: input.tenantId,
      rawSize: input.rawSize,
      receivedAt: input.receivedAt,
    });
  } catch {
    return { admitted: false, reason: "policy-unavailable" };
  }
  return reservation === "admit" ? { admitted: true } : { admitted: false, reason: reservation };
}
