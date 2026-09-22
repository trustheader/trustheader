import { prepareTenantScoped, type TenantDatabase } from "../../data/tenant";

export type InboundProviderPath = "microsoft-365" | "google-workspace";
export type InboundReceiptVerificationState = "unverified" | "receipt-observed";

const MICROSOFT_365_MAILBOX_MX_SUFFIXES = Object.freeze(["mail.protection.outlook.com"]);

export interface InboundChannel {
  readonly channelId: string;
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
  readonly channelId: string;
  readonly updatedAt: string;
}

export interface InboundChannelEnableOptions {
  readonly createAdditional?: boolean;
  readonly channelId?: string;
}

export class InboundChannelConflictError extends Error {
  constructor() {
    super("inbound channel selection is ambiguous");
  }
}

export class InboundChannelNotFoundError extends Error {
  constructor() {
    super("inbound channel was not found for this tenant");
  }
}

export interface InboundChannelStore {
  /** Compatibility singleton: null unless exactly one v2 channel exists. */
  load(tenantId: string): Promise<InboundChannel | null>;
  list(tenantId: string): Promise<readonly InboundChannel[]>;
  loadReceivingRoute(tenantId: string, channelId: string): Promise<InboundReceivingRoute | null>;
  listReceivingRoutes(tenantId: string): Promise<readonly InboundReceivingRoute[]>;
  saveReceivingRoute(
    tenantId: string,
    channelId: string,
    route: InboundReceivingRouteInput,
  ): Promise<InboundReceivingRoute>;
  enable(
    tenantId: string,
    providerPath: InboundProviderPath,
    options?: InboundChannelEnableOptions,
  ): Promise<InboundChannel>;
  markReceiptObserved(tenantId: string, channelId: string, observedAt: string): Promise<void>;
}

export function inboundAddressFor(addressToken: string, reportingDomain: string): string {
  if (!/^[0-9a-f]{48}$/u.test(addressToken)) {
    throw new Error("inbound channel address token must be a 192-bit lowercase hexadecimal value");
  }
  return `inbound-${addressToken}@${normalizedDomain(reportingDomain)}`;
}

export function createD1InboundChannelStore(
  database: TenantDatabase,
  options: {
    readonly now?: () => Date;
    readonly randomToken?: () => string;
    readonly randomChannelId?: () => string;
  } = {},
): InboundChannelStore {
  const now = options.now ?? (() => new Date());
  const randomToken = options.randomToken ?? randomInboundAddressToken;
  const randomChannelId = options.randomChannelId ?? randomInboundChannelId;

  const list = async (tenantId: string): Promise<readonly InboundChannel[]> => {
    const rows = await prepareTenantScoped(
      database,
      tenantId,
      `SELECT tenant_id, channel_id, opt_in_state, address_token, provider_path,
              receipt_verification_state, enabled_at, receipt_observed_at, updated_at
         FROM inbound_channel_v2
        WHERE tenant_id = ?
        ORDER BY enabled_at ASC, channel_id ASC`,
    ).all();
    return Object.freeze(rows.results.map((row) => inboundChannelFromRow(row, tenantId)));
  };

  const loadChannel = async (
    tenantId: string,
    channelId: string,
  ): Promise<InboundChannel | null> => {
    const id = requiredChannelId(channelId);
    const row = await prepareTenantScoped(
      database,
      tenantId,
      `SELECT tenant_id, channel_id, opt_in_state, address_token, provider_path,
              receipt_verification_state, enabled_at, receipt_observed_at, updated_at
         FROM inbound_channel_v2
        WHERE tenant_id = ? AND channel_id = ?`,
      [id],
    ).first();
    return row === null ? null : inboundChannelFromRow(row, tenantId);
  };

  const updateChannel = async (
    tenantId: string,
    channelId: string,
    providerPath: InboundProviderPath,
    updatedAt: string,
  ): Promise<InboundChannel> => {
    const unchangedProviderUpdate = prepareTenantScoped(
      database,
      tenantId,
      `UPDATE inbound_channel_v2
          SET opt_in_state = 'enabled', provider_path = ?2, updated_at = ?3
        WHERE tenant_id = ?1 AND channel_id = ?4 AND provider_path = ?2`,
      [providerPath, updatedAt, channelId],
    );
    if (mutationChanges(await unchangedProviderUpdate.run()) === 1) {
      const updated = await loadChannel(tenantId, channelId);
      if (updated === null) throw new Error("inbound channel did not persist");
      return updated;
    }
    const clearProviderBoundRoute = prepareTenantScoped(
      database,
      tenantId,
      `DELETE FROM inbound_receiving_route_v2
        WHERE tenant_id = ?1 AND channel_id = ?2
          AND EXISTS (
            SELECT 1
              FROM inbound_channel_v2
             WHERE tenant_id = ?1 AND channel_id = ?2 AND provider_path <> ?3
          )`,
      [channelId, providerPath],
    );
    const update = prepareTenantScoped(
      database,
      tenantId,
      `UPDATE inbound_channel_v2
          SET opt_in_state = 'enabled', provider_path = ?2, updated_at = ?3
        WHERE tenant_id = ?1 AND channel_id = ?4`,
      [providerPath, updatedAt, channelId],
    );
    if (database.batch === undefined) {
      throw new Error("Inbound channel provider changes require atomic D1 batch support.");
    }
    await database.batch([clearProviderBoundRoute, update]);
    const updated = await loadChannel(tenantId, channelId);
    if (updated === null) throw new Error("inbound channel did not persist");
    return updated;
  };

  const enable = async (
    tenantId: string,
    providerPath: InboundProviderPath,
    enableOptions: InboundChannelEnableOptions = {},
  ): Promise<InboundChannel> => {
    const selectedProvider = requiredProviderPath(providerPath);
    const requestedId =
      enableOptions.channelId === undefined
        ? undefined
        : requiredChannelId(enableOptions.channelId);
    if (enableOptions.createAdditional === true && requestedId !== undefined) {
      throw new Error("inbound channel enable options are invalid");
    }
    const channels = await list(tenantId);
    const timestamp = now().toISOString();
    if (requestedId !== undefined) {
      if (!channels.some((channel) => channel.channelId === requestedId)) {
        throw new InboundChannelNotFoundError();
      }
      return updateChannel(tenantId, requestedId, selectedProvider, timestamp);
    }
    if (channels.length > 1 && enableOptions.createAdditional !== true) {
      throw new InboundChannelConflictError();
    }
    if (channels.length === 1 && enableOptions.createAdditional !== true) {
      const existing = channels[0];
      if (existing === undefined) throw new Error("inbound channel was unavailable");
      return updateChannel(tenantId, existing.channelId, selectedProvider, timestamp);
    }
    const token = requiredAddressToken(randomToken());
    const channelId = requiredChannelId(randomChannelId());
    await prepareTenantScoped(
      database,
      tenantId,
      `INSERT INTO inbound_channel_v2 (
          tenant_id, channel_id, opt_in_state, address_token, provider_path,
          receipt_verification_state, enabled_at, receipt_observed_at, updated_at
        )
        SELECT ?1, ?2, 'enabled', ?3, ?4, 'unverified', ?5, NULL, ?5
         WHERE ?6 = 1 OR NOT EXISTS (
           SELECT 1 FROM inbound_channel_v2 WHERE tenant_id = ?1
         )`,
      [
        channelId,
        token,
        selectedProvider,
        timestamp,
        enableOptions.createAdditional === true ? 1 : 0,
      ],
    ).run();
    const created = await loadChannel(tenantId, channelId);
    if (created !== null) return created;
    if (enableOptions.createAdditional === true) {
      throw new Error("inbound channel did not persist");
    }
    const concurrentChannels = await list(tenantId);
    if (concurrentChannels.length !== 1) throw new InboundChannelConflictError();
    const concurrentChannel = concurrentChannels[0];
    if (concurrentChannel === undefined) throw new InboundChannelConflictError();
    return updateChannel(tenantId, concurrentChannel.channelId, selectedProvider, timestamp);
  };

  return {
    async load(tenantId) {
      const channels = await list(tenantId);
      return channels.length === 1 ? (channels[0] ?? null) : null;
    },
    list,
    async loadReceivingRoute(tenantId, channelId) {
      const id = requiredChannelId(channelId);
      const row = await prepareTenantScoped(
        database,
        tenantId,
        `SELECT route.tenant_id, route.channel_id, route.receiving_domain,
                route.expected_mailbox_domains_json, route.approved_gateway_domains_json,
                route.updated_at, channel.provider_path
           FROM inbound_receiving_route_v2 AS route
           JOIN inbound_channel_v2 AS channel
             ON channel.tenant_id = route.tenant_id
            AND channel.channel_id = route.channel_id
            AND channel.opt_in_state = 'enabled'
           JOIN monitored_domain AS domain
             ON domain.tenant_id = route.tenant_id
            AND domain.domain = route.receiving_domain
            AND domain.is_active = 1
          WHERE route.tenant_id = ? AND route.channel_id = ?`,
        [id],
      ).first();
      return row === null ? null : inboundReceivingRouteFromRow(row, tenantId, id);
    },
    async listReceivingRoutes(tenantId) {
      const rows = await prepareTenantScoped(
        database,
        tenantId,
        `SELECT route.tenant_id, route.channel_id, route.receiving_domain,
                route.expected_mailbox_domains_json, route.approved_gateway_domains_json,
                route.updated_at, channel.provider_path
           FROM inbound_receiving_route_v2 AS route
           JOIN inbound_channel_v2 AS channel
             ON channel.tenant_id = route.tenant_id
            AND channel.channel_id = route.channel_id
           JOIN monitored_domain AS domain
             ON domain.tenant_id = route.tenant_id
            AND domain.domain = route.receiving_domain
            AND domain.is_active = 1
          WHERE route.tenant_id = ?
          ORDER BY route.updated_at ASC, route.channel_id ASC`,
      ).all();
      return Object.freeze(
        rows.results.map((row) => inboundReceivingRouteFromRow(row, tenantId, "required")),
      );
    },
    async saveReceivingRoute(tenantId, channelId, route) {
      const id = requiredChannelId(channelId);
      const input = requiredInboundReceivingRoute(route);
      const updatedAt = now().toISOString();
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const channel = await loadChannel(tenantId, id);
        if (channel === null) throw new InboundChannelNotFoundError();
        const normalizedRoute = receivingRouteForProvider(channel.providerPath, input);
        const result = await prepareTenantScoped(
          database,
          tenantId,
          `INSERT INTO inbound_receiving_route_v2 (
              tenant_id, channel_id, receiving_domain, expected_mailbox_domains_json,
              approved_gateway_domains_json, updated_at
            ) SELECT ?1, ?2, ?3, ?4, ?5, ?6
              WHERE EXISTS (
                SELECT 1
                  FROM inbound_channel_v2
                 WHERE tenant_id = ?1 AND channel_id = ?2 AND provider_path = ?7
              )
            ON CONFLICT (tenant_id, channel_id) DO UPDATE SET
              receiving_domain = excluded.receiving_domain,
              expected_mailbox_domains_json = excluded.expected_mailbox_domains_json,
              approved_gateway_domains_json = excluded.approved_gateway_domains_json,
              updated_at = excluded.updated_at`,
          [
            id,
            normalizedRoute.receivingDomain,
            JSON.stringify(normalizedRoute.expectedMailboxDomains),
            JSON.stringify(normalizedRoute.approvedGatewayDomains),
            updatedAt,
            channel.providerPath,
          ],
        ).run();
        if (mutationChanges(result) === 1) {
          return Object.freeze({ ...normalizedRoute, channelId: id, updatedAt });
        }
      }
      throw new Error("inbound receiving route changed while saving");
    },
    enable,
    async markReceiptObserved(tenantId, channelId, observedAt) {
      const id = requiredChannelId(channelId);
      const timestamp = requiredTimestamp(observedAt);
      await prepareTenantScoped(
        database,
        tenantId,
        `UPDATE inbound_channel_v2
            SET receipt_verification_state = 'receipt-observed',
                receipt_observed_at = ?2,
                updated_at = ?3
          WHERE tenant_id = ?1
            AND channel_id = ?4
            AND opt_in_state = 'enabled'
            AND receipt_verification_state = 'unverified'
            AND receipt_observed_at IS NULL`,
        [timestamp, timestamp, id],
      ).run();
    },
  };
}

export function randomInboundAddressToken(): string {
  return randomHex(24);
}

export function randomInboundChannelId(): string {
  return randomHex(16);
}

function randomHex(bytes: number): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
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
    channelId: requiredChannelId(record.channel_id),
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

function inboundReceivingRouteFromRow(
  row: unknown,
  tenantId: string,
  expectedChannelId: string | "required",
): InboundReceivingRoute {
  if (row === null || typeof row !== "object" || Array.isArray(row)) {
    throw new Error("inbound receiving route row is invalid");
  }
  const record = row as Record<string, unknown>;
  if (record.tenant_id !== tenantId)
    throw new Error("inbound receiving route crossed tenant boundary");
  const channelId = requiredChannelId(record.channel_id);
  if (expectedChannelId !== "required" && channelId !== expectedChannelId) {
    throw new Error("inbound receiving route channel mismatch");
  }
  const route = requiredInboundReceivingRoute({
    receivingDomain: record.receiving_domain,
    expectedMailboxDomains: jsonDomainArray(record.expected_mailbox_domains_json),
    approvedGatewayDomains: jsonDomainArray(record.approved_gateway_domains_json),
  });
  const providerPath = requiredProviderPath(record.provider_path);
  return Object.freeze({
    ...receivingRouteForProvider(providerPath, route),
    channelId,
    updatedAt: requiredTimestamp(record.updated_at),
  });
}

function receivingRouteForProvider(
  providerPath: InboundProviderPath,
  route: InboundReceivingRouteInput,
): InboundReceivingRouteInput {
  if (providerPath !== "microsoft-365") return route;
  return Object.freeze({
    ...route,
    expectedMailboxDomains: MICROSOFT_365_MAILBOX_MX_SUFFIXES,
  });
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
  if (new Set(domains).size !== domains.length)
    throw new Error("inbound receiving route domains are duplicated");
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

export function isInboundChannelId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{32}$/u.test(value);
}

function requiredChannelId(value: unknown): string {
  if (isInboundChannelId(value)) return value;
  throw new Error("inbound channel id is invalid");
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

function mutationChanges(value: unknown): number {
  if (
    value === null ||
    typeof value !== "object" ||
    !("meta" in value) ||
    value.meta === null ||
    typeof value.meta !== "object" ||
    !("changes" in value.meta) ||
    typeof value.meta.changes !== "number"
  ) {
    return 0;
  }
  return value.meta.changes;
}

function normalizedDomain(value: string): string {
  const domain = value.trim().toLowerCase();
  if (
    domain.length === 0 ||
    domain.length > 253 ||
    domain.endsWith(".") ||
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/u.test(
      domain,
    )
  ) {
    throw new Error("inbound receiving route domain is invalid");
  }
  return domain;
}
