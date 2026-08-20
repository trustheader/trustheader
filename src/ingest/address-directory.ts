import type {
  IngestAddressDirectoryResult,
  IngestRecipientIdentity,
} from '../shared/types';
import {
  isDnsName,
  normalizeDomain,
  normalizeIngestRecipientIdentity,
} from './recipient-identity';

export interface IngestAddressDirectoryQuery {
  readonly sql: string;
  readonly params: readonly unknown[];
}

export interface IngestAddressDirectoryDatabase {
  all<T>(query: IngestAddressDirectoryQuery): Promise<readonly T[]>;
}

export interface IngestAddressDirectory {
  /** Always returns a typed outcome; storage failures become unavailable. */
  resolve(
    identity: IngestRecipientIdentity,
  ): Promise<IngestAddressDirectoryResult>;
}

export interface IngestAddressDirectoryRow {
  readonly tenant_id: string;
  readonly policy_domain: string;
  readonly ingest_mode: 'central' | 'per-zone';
  readonly address_kind: 'central-token' | 'per-zone-domain';
  readonly address_key: string;
  readonly state: 'active' | 'inactive' | 'removed';
}

const DIRECTORY_QUERY = `
  SELECT tenant_id, policy_domain, ingest_mode, address_kind, address_key, state
  FROM ingest_address
  WHERE address_kind = ? AND address_key = ?
`;

export function createIngestAddressDirectory(
  database: IngestAddressDirectoryDatabase,
): IngestAddressDirectory {
  return {
    async resolve(identity): Promise<IngestAddressDirectoryResult> {
      const normalizedIdentity = normalizeIngestRecipientIdentity(identity);
      if (normalizedIdentity === null) return { status: 'unknown' };

      const addressKind =
        normalizedIdentity.kind === 'central-token'
          ? 'central-token'
          : 'per-zone-domain';
      const addressKey =
        normalizedIdentity.kind === 'central-token'
          ? normalizedIdentity.reportToken
          : normalizedIdentity.recipientDomain;

      try {
        const rows = await database.all<unknown>({
          sql: DIRECTORY_QUERY,
          params: [addressKind, addressKey],
        });
        return classifyDirectoryRows(rows, normalizedIdentity);
      } catch (error: unknown) {
        if (error instanceof InvalidDirectoryRowError) {
          return { status: 'ambiguous' };
        }
        return {
          status: 'unavailable',
          detail: directoryErrorDetail(error),
        };
      }
    },
  };
}

export function createD1IngestAddressDirectory(
  database: D1Database,
): IngestAddressDirectory {
  return createIngestAddressDirectory({
    async all<T>(query: IngestAddressDirectoryQuery): Promise<readonly T[]> {
      const result = await database
        .prepare(query.sql)
        .bind(...query.params)
        .all<T>();
      return result.results;
    },
  });
}

export async function resolveIngestAddressDirectory(
  database: IngestAddressDirectoryDatabase,
  identity: IngestRecipientIdentity,
): Promise<IngestAddressDirectoryResult> {
  return createIngestAddressDirectory(database).resolve(identity);
}

function classifyDirectoryRows(
  values: readonly unknown[],
  identity: IngestRecipientIdentity,
): IngestAddressDirectoryResult {
  const rows = values.map((value) => normalizeDirectoryRow(value, identity));
  if (rows.length === 0) return { status: 'unknown' };

  const activeRows = rows.filter((row) => row.state === 'active');
  if (activeRows.length > 1) return { status: 'ambiguous' };
  const active = activeRows[0];
  if (active !== undefined) {
    return {
      status: 'resolved',
      tenantId: active.tenant_id,
      policyDomain: active.policy_domain,
      ingestMode: active.ingest_mode,
    };
  }

  const states = new Set(rows.map((row) => row.state));
  if (states.size === 1) {
    const state = rows[0]?.state;
    if (state === 'inactive' || state === 'removed') return { status: state };
  }
  // A mixed historical lifecycle or a malformed collision cannot be assigned
  // to one permanent outcome safely.
  return { status: 'ambiguous' };
}

function normalizeDirectoryRow(
  value: unknown,
  identity: IngestRecipientIdentity,
): IngestAddressDirectoryRow {
  if (!isRecord(value)) throw invalidDirectoryRow();
  const tenantId = nonEmptyText(value.tenant_id);
  const policyDomain =
    typeof value.policy_domain === 'string'
      ? normalizeDomain(value.policy_domain)
      : null;
  const ingestMode = value.ingest_mode;
  const addressKind = value.address_kind;
  const addressKey =
    typeof value.address_key === 'string'
      ? normalizeDomain(value.address_key)
      : null;
  const state = value.state;
  const expectedKind =
    identity.kind === 'central-token' ? 'central-token' : 'per-zone-domain';
  const expectedKey =
    identity.kind === 'central-token'
      ? identity.reportToken
      : identity.recipientDomain;

  if (tenantId === null || policyDomain === null || !isDnsName(policyDomain)) {
    throw invalidDirectoryRow();
  }
  if (ingestMode !== 'central' && ingestMode !== 'per-zone') {
    throw invalidDirectoryRow();
  }
  if (addressKind !== 'central-token' && addressKind !== 'per-zone-domain') {
    throw invalidDirectoryRow();
  }
  if (addressKind !== expectedKind || addressKey !== expectedKey) {
    throw invalidDirectoryRow();
  }
  if (state !== 'active' && state !== 'inactive' && state !== 'removed') {
    throw invalidDirectoryRow();
  }

  if (
    (addressKind === 'central-token' && ingestMode !== 'central') ||
    (addressKind === 'per-zone-domain' &&
      (ingestMode !== 'per-zone' || addressKey !== policyDomain))
  ) {
    throw invalidDirectoryRow();
  }

  return {
    tenant_id: tenantId,
    policy_domain: policyDomain,
    ingest_mode: ingestMode,
    address_kind: addressKind,
    address_key: addressKey,
    state,
  };
}

function nonEmptyText(value: unknown): string | null {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.trim() !== value
  ) {
    return null;
  }
  return value;
}

class InvalidDirectoryRowError extends Error {
  constructor() {
    super('address directory returned an invalid row');
    this.name = 'InvalidDirectoryRowError';
  }
}

function invalidDirectoryRow(): InvalidDirectoryRowError {
  return new InvalidDirectoryRowError();
}

function directoryErrorDetail(error: unknown): string {
  const detail =
    error instanceof Error && error.message.trim() !== ''
      ? error.message
      : 'address directory lookup failed';
  return detail.slice(0, 240);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
