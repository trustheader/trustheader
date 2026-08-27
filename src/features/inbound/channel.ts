import { prepareTenantScoped, type TenantDatabase } from "../../data/tenant";

export type InboundProviderPath = "microsoft-365" | "google-workspace";
export type InboundReceiptVerificationState = "unverified" | "receipt-observed";

export interface InboundChannel {
  readonly addressToken: string;
  readonly optInState: "enabled" | "disabled";
  readonly providerPath: InboundProviderPath;
  readonly receiptVerificationState: InboundReceiptVerificationState;
  readonly enabledAt: string;
  readonly receiptObservedAt: string | null;
  readonly updatedAt: string;
}

export interface InboundChannelStore {
  load(tenantId: string): Promise<InboundChannel | null>;
  enable(tenantId: string, providerPath: InboundProviderPath): Promise<InboundChannel>;
  markReceiptObserved(tenantId: string, observedAt: string): Promise<void>;
}

export function inboundAddressFor(addressToken: string, reportingDomain: string): string {
  if (!/^[0-9a-f]{48}$/u.test(addressToken)) {
    throw new Error("inbound channel address token must be a 192-bit lowercase hexadecimal value");
  }
  const domain = normalizedDomain(reportingDomain);
  return `inbound-${addressToken}@${domain}`;
}

export function createD1InboundChannelStore(
  database: TenantDatabase,
  options: { readonly now?: () => Date; readonly randomToken?: () => string } = {},
): InboundChannelStore {
  const now = options.now ?? (() => new Date());
  const randomToken = options.randomToken ?? randomInboundAddressToken;

  return {
    async load(tenantId) {
      const row = await prepareTenantScoped(
        database,
        tenantId,
        `SELECT tenant_id, opt_in_state, address_token, provider_path,
                receipt_verification_state, enabled_at, receipt_observed_at, updated_at
           FROM inbound_channel
          WHERE tenant_id = ?`,
      ).first();
      return row === null ? null : inboundChannelFromRow(row, tenantId);
    },
    async enable(tenantId, providerPath) {
      const selectedProvider = requiredProviderPath(providerPath);
      const timestamp = now().toISOString();
      const token = requiredAddressToken(randomToken());
      await prepareTenantScoped(
        database,
        tenantId,
        `INSERT INTO inbound_channel (
            tenant_id, opt_in_state, address_token, provider_path,
            receipt_verification_state, enabled_at, receipt_observed_at, updated_at
          ) VALUES (?, 'enabled', ?, ?, 'unverified', ?, NULL, ?)
          ON CONFLICT (tenant_id) DO UPDATE SET
            opt_in_state = 'enabled',
            provider_path = excluded.provider_path,
            updated_at = excluded.updated_at`,
        [token, selectedProvider, timestamp, timestamp],
      ).run();
      const channel = await this.load(tenantId);
      if (channel === null) throw new Error("inbound channel did not persist");
      return channel;
    },
    async markReceiptObserved(tenantId, observedAt) {
      const timestamp = requiredTimestamp(observedAt);
      await prepareTenantScoped(
        database,
        tenantId,
        `UPDATE inbound_channel
            SET receipt_verification_state = 'receipt-observed',
                receipt_observed_at = ?2,
                updated_at = ?3
          WHERE tenant_id = ?1
            AND opt_in_state = 'enabled'
            AND receipt_verification_state = 'unverified'
            AND receipt_observed_at IS NULL`,
        [timestamp, timestamp],
      ).run();
    },
  };
}

export function randomInboundAddressToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function inboundChannelFromRow(row: unknown, tenantId: string): InboundChannel {
  if (row === null || typeof row !== "object" || Array.isArray(row)) {
    throw new Error("inbound channel row is invalid");
  }
  const record = row as Record<string, unknown>;
  if (record.tenant_id !== tenantId) throw new Error("inbound channel crossed tenant boundary");
  const optInState = record.opt_in_state;
  const receiptVerificationState = record.receipt_verification_state;
  const receiptObservedAt = record.receipt_observed_at;
  if (
    (optInState !== "enabled" && optInState !== "disabled") ||
    (receiptVerificationState !== "unverified" &&
      receiptVerificationState !== "receipt-observed") ||
    (receiptObservedAt !== null && typeof receiptObservedAt !== "string") ||
    typeof record.enabled_at !== "string" ||
    typeof record.updated_at !== "string"
  ) {
    throw new Error("inbound channel row has an invalid state");
  }
  return Object.freeze({
    addressToken: requiredAddressToken(record.address_token),
    optInState,
    providerPath: requiredProviderPath(record.provider_path),
    receiptVerificationState,
    enabledAt: requiredTimestamp(record.enabled_at),
    receiptObservedAt: receiptObservedAt === null ? null : requiredTimestamp(receiptObservedAt),
    updatedAt: requiredTimestamp(record.updated_at),
  });
}

function requiredProviderPath(value: unknown): InboundProviderPath {
  if (value === "microsoft-365" || value === "google-workspace") return value;
  throw new Error("inbound provider path is invalid");
}

function requiredAddressToken(value: unknown): string {
  if (typeof value === "string" && /^[0-9a-f]{48}$/u.test(value)) return value;
  throw new Error("inbound channel address token is invalid");
}

function requiredTimestamp(value: unknown): string {
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) {
    throw new Error("inbound channel timestamp is invalid");
  }
  return value;
}

function normalizedDomain(value: string): string {
  const domain = value.trim().toLowerCase();
  if (
    domain.length === 0 ||
    domain.length > 253 ||
    domain.split(".").some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))
  ) {
    throw new Error("reporting domain is invalid");
  }
  return domain;
}
