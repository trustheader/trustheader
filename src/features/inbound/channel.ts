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

export interface InboundReceivingRouteInput {
  readonly receivingDomain: string;
  readonly expectedMailboxDomains: readonly string[];
  readonly approvedGatewayDomains: readonly string[];
}

export interface InboundReceivingRoute extends InboundReceivingRouteInput {
  readonly updatedAt: string;
}

export interface InboundChannelStore {
  load(tenantId: string): Promise<InboundChannel | null>;
  loadReceivingRoute(tenantId: string): Promise<InboundReceivingRoute | null>;
  saveReceivingRoute(
    tenantId: string,
    route: InboundReceivingRouteInput,
  ): Promise<InboundReceivingRoute>;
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
    async loadReceivingRoute(tenantId) {
      const row = await prepareTenantScoped(
        database,
        tenantId,
        `SELECT route.tenant_id, route.receiving_domain, route.expected_mailbox_domains_json,
                route.approved_gateway_domains_json, route.updated_at
           FROM inbound_receiving_route AS route
           JOIN monitored_domain AS domain
             ON domain.tenant_id = route.tenant_id
            AND domain.domain = route.receiving_domain
            AND domain.is_active = 1
          WHERE route.tenant_id = ?`,
      ).first();
      return row === null ? null : inboundReceivingRouteFromRow(row, tenantId);
    },
    async saveReceivingRoute(tenantId, route) {
      const normalizedRoute = requiredInboundReceivingRoute(route);
      const updatedAt = now().toISOString();
      await prepareTenantScoped(
        database,
        tenantId,
        `INSERT INTO inbound_receiving_route (
            tenant_id, receiving_domain, expected_mailbox_domains_json,
            approved_gateway_domains_json, updated_at
          ) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT (tenant_id) DO UPDATE SET
            receiving_domain = excluded.receiving_domain,
            expected_mailbox_domains_json = excluded.expected_mailbox_domains_json,
            approved_gateway_domains_json = excluded.approved_gateway_domains_json,
            updated_at = excluded.updated_at`,
        [
          normalizedRoute.receivingDomain,
          JSON.stringify(normalizedRoute.expectedMailboxDomains),
          JSON.stringify(normalizedRoute.approvedGatewayDomains),
          updatedAt,
        ],
      ).run();
      return Object.freeze({ ...normalizedRoute, updatedAt });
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

export function inboundReceivingRouteInput(value: unknown): InboundReceivingRouteInput | null {
  try {
    return requiredInboundReceivingRoute(value);
  } catch {
    return null;
  }
}

function inboundReceivingRouteFromRow(row: unknown, tenantId: string): InboundReceivingRoute {
  if (row === null || typeof row !== "object" || Array.isArray(row)) {
    throw new Error("inbound receiving route row is invalid");
  }
  const record = row as Record<string, unknown>;
  if (record.tenant_id !== tenantId) {
    throw new Error("inbound receiving route crossed tenant boundary");
  }
  const route = requiredInboundReceivingRoute({
    receivingDomain: record.receiving_domain,
    expectedMailboxDomains: jsonDomainArray(record.expected_mailbox_domains_json),
    approvedGatewayDomains: jsonDomainArray(record.approved_gateway_domains_json),
  });
  return Object.freeze({ ...route, updatedAt: requiredTimestamp(record.updated_at) });
}

function requiredInboundReceivingRoute(value: unknown): InboundReceivingRouteInput {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("inbound receiving route is invalid");
  }
  const record = value as Record<string, unknown>;
  return Object.freeze({
    receivingDomain: normalizedDomain(requiredString(record.receivingDomain, "receiving domain")),
    expectedMailboxDomains: domainArray(record.expectedMailboxDomains, false),
    approvedGatewayDomains: domainArray(record.approvedGatewayDomains, true),
  });
}

function jsonDomainArray(value: unknown): unknown {
  if (typeof value !== "string") throw new Error("inbound receiving route domains are invalid");
  try {
    return JSON.parse(value);
  } catch {
    throw new Error("inbound receiving route domains are invalid");
  }
}

function domainArray(value: unknown, allowEmpty: boolean): readonly string[] {
  if (!Array.isArray(value) || value.length > 16 || (!allowEmpty && value.length === 0)) {
    throw new Error("inbound receiving route domains are invalid");
  }
  const domains = value.map((entry) => normalizedDomain(requiredString(entry, "domain")));
  if (new Set(domains).size !== domains.length) {
    throw new Error("inbound receiving route domains are duplicated");
  }
  return Object.freeze(domains);
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string") throw new Error(`${name} is invalid`);
  return value;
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
