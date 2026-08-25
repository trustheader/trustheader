export const WEBHOOK_RETRY_DELAYS_MS = [0, 5_000, 10_000] as const;
export const MASKED_CUSTOM_HEADER_VALUE = "••••••••";

const MAX_CUSTOM_HEADERS = 8;
const MAX_HEADER_NAME_LENGTH = 64;
const MAX_HEADER_VALUE_LENGTH = 1_024;
const MAX_HEADER_BYTES = 4_096;
const headerNamePattern = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u;
const reservedHeaders = new Set([
  "connection",
  "content-length",
  "content-type",
  "host",
  "idempotency-key",
  "transfer-encoding",
  "x-trustheader-signature",
]);

export interface WebhookCustomHeader {
  readonly name: string;
  readonly value: string;
}

export interface MaskedWebhookCustomHeader {
  readonly name: string;
  readonly maskedValue: typeof MASKED_CUSTOM_HEADER_VALUE;
}

export type DeliveryIdentity =
  | { readonly eventId: number; readonly channelId: string }
  | { readonly digestId: string; readonly channelId: string }
  | { readonly testId: string; readonly channelId: string };

export function deliveryIdempotencyKey(identity: DeliveryIdentity): string {
  const channelId = requiredIdentityPart(identity.channelId, "channel ID");
  if ("eventId" in identity) {
    if (!Number.isSafeInteger(identity.eventId) || identity.eventId < 1) {
      throw new Error("delivery event ID is invalid");
    }
    return `event:${String(identity.eventId)}:channel:${channelId}`;
  }
  if ("digestId" in identity) {
    return `digest:${requiredIdentityPart(identity.digestId, "digest ID")}:channel:${channelId}`;
  }
  return `channel-test:${requiredIdentityPart(identity.testId, "test ID")}:channel:${channelId}`;
}

export function normalizeCustomHeaders(
  input: readonly WebhookCustomHeader[],
): readonly WebhookCustomHeader[] {
  if (!Array.isArray(input) || input.length > MAX_CUSTOM_HEADERS) {
    throw new Error("custom webhook headers exceed the maximum of 8");
  }
  const normalized: WebhookCustomHeader[] = [];
  const names = new Set<string>();
  let bytes = 0;
  for (const item of input) {
    if (item === null || typeof item !== "object") {
      throw new Error("custom webhook header is invalid");
    }
    const name = typeof item.name === "string" ? item.name.trim().toLowerCase() : "";
    const value = typeof item.value === "string" ? item.value.trim() : "";
    if (
      name === "" ||
      name.length > MAX_HEADER_NAME_LENGTH ||
      !headerNamePattern.test(name) ||
      value === "" ||
      value.length > MAX_HEADER_VALUE_LENGTH ||
      /[\r\n]/u.test(value)
    ) {
      throw new Error("custom webhook header is invalid");
    }
    if (reservedHeaders.has(name)) {
      throw new Error(`custom webhook header ${name} is reserved`);
    }
    if (names.has(name)) throw new Error(`custom webhook header ${name} is duplicated`);
    names.add(name);
    bytes += new TextEncoder().encode(`${name}:${value}`).byteLength;
    if (bytes > MAX_HEADER_BYTES) {
      throw new Error("custom webhook headers exceed the 4096-byte maximum");
    }
    normalized.push({ name, value });
  }
  return normalized.sort((left, right) => left.name.localeCompare(right.name));
}

export function maskedCustomHeaders(
  headers: readonly WebhookCustomHeader[],
): readonly MaskedWebhookCustomHeader[] {
  return normalizeCustomHeaders(headers).map(({ name }) => ({
    name,
    maskedValue: MASKED_CUSTOM_HEADER_VALUE,
  }));
}

export function serializeCustomHeaders(headers: readonly WebhookCustomHeader[]): string {
  return JSON.stringify(normalizeCustomHeaders(headers));
}

export function parseStoredCustomHeaders(value: string): readonly WebhookCustomHeader[] {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) throw new Error("not an array");
    return normalizeCustomHeaders(
      parsed.map((item) => {
        if (item === null || typeof item !== "object") {
          throw new Error("invalid item");
        }
        const record = item as Record<string, unknown>;
        return { name: record.name, value: record.value } as WebhookCustomHeader;
      }),
    );
  } catch {
    throw new Error("stored custom webhook headers are invalid");
  }
}

export function webhookRequestHeaders(input: {
  readonly idempotencyKey: string;
  readonly signature: string;
  readonly customHeaders: readonly WebhookCustomHeader[];
}): Headers {
  const headers = new Headers({
    "content-type": "application/json",
    "idempotency-key": requiredIdentityPart(input.idempotencyKey, "idempotency key"),
    "x-trustheader-signature": requiredIdentityPart(input.signature, "webhook signature"),
  });
  for (const { name, value } of normalizeCustomHeaders(input.customHeaders)) {
    headers.set(name, value);
  }
  return headers;
}

function requiredIdentityPart(value: string, label: string): string {
  const normalized = value.trim();
  if (normalized === "" || normalized.length > 160 || /[\r\n]/u.test(normalized)) {
    throw new Error(`delivery ${label} is invalid`);
  }
  return normalized;
}
