import { normalizeIngestRecipientIdentity } from "../recipient-identity";
import type {
  DurableInboxAuthority,
  DurableInboxDirectoryAdapter,
  DurableInboxDirectoryResult,
} from "./state-machine";
import type { IngestRecipientIdentity } from "../../shared/types";

interface AuthorityRow {
  readonly tenant_id: string;
  readonly policy_domain: string;
  readonly ingest_mode: "central" | "per-zone";
  readonly address_kind: "central-token" | "per-zone-domain";
  readonly address_key: string;
  readonly state: "active" | "inactive" | "removed";
  readonly updated_at: string;
}

export interface DurableInboxAuthorityDatabase {
  all(sql: string, params: readonly unknown[]): Promise<readonly unknown[]>;
}

export function createDurableInboxAuthorityDirectory(
  database: DurableInboxAuthorityDatabase,
): DurableInboxDirectoryAdapter {
  return {
    async resolveExact(identity): Promise<DurableInboxDirectoryResult> {
      const normalized = normalizeIngestRecipientIdentity(identity);
      if (normalized === null) return { status: "unknown" };
      const key = authorityLookupKey(normalized);
      try {
        const values = await database.all(
          `SELECT tenant_id, policy_domain, ingest_mode, address_kind, address_key, state, updated_at
             FROM ingest_address
            WHERE address_kind = ? AND address_key = ?`,
          [normalized.kind, key],
        );
        return classifyRows(values, normalized, key);
      } catch {
        return { status: "unavailable" };
      }
    },
  };
}

export function createD1DurableInboxAuthorityDirectory(
  database: D1Database,
): DurableInboxDirectoryAdapter {
  return createDurableInboxAuthorityDirectory({
    async all(sql: string, params: readonly unknown[]): Promise<readonly unknown[]> {
      const result = await database
        .prepare(sql)
        .bind(...params)
        .all<unknown>();
      return result.results;
    },
  });
}

function classifyRows(
  values: readonly unknown[],
  identity: IngestRecipientIdentity,
  expectedKey: string,
): Promise<DurableInboxDirectoryResult> {
  const rows = values.map((value) => authorityRow(value, identity, expectedKey));
  if (rows.length === 0) return Promise.resolve({ status: "unknown" });
  const active = rows.filter((row) => row.state === "active");
  if (active.length !== 1) {
    if (active.length > 1) return Promise.resolve({ status: "ambiguous" });
    const states = new Set(rows.map((row) => row.state));
    if (states.size === 1) {
      const status = rows[0]?.state;
      if (status === "inactive" || status === "removed") return Promise.resolve({ status });
    }
    return Promise.resolve({ status: "ambiguous" });
  }
  const row = active[0];
  if (row === undefined) return Promise.resolve({ status: "ambiguous" });
  return authorityFor(row, identity);
}

async function authorityFor(
  row: AuthorityRow,
  identity: IngestRecipientIdentity,
): Promise<{ readonly status: "resolved"; readonly authority: DurableInboxAuthority }> {
  const recipientId =
    identity.kind === "central-token"
      ? `central-token:${identity.reportToken}`
      : `per-zone-domain:${identity.recipientDomain}`;
  const revisionInput = [
    "ingest-address-v1",
    row.tenant_id,
    row.policy_domain,
    row.ingest_mode,
    row.address_kind,
    row.address_key,
    row.state,
    row.updated_at,
  ]
    .map((part) => `${String(new TextEncoder().encode(part).byteLength)}:${part}`)
    .join("|");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(revisionInput));
  const revision = `ingest-address-v1:${Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("")}`;
  return {
    status: "resolved",
    authority: { tenantId: row.tenant_id, recipientId, revision },
  };
}

function authorityRow(
  value: unknown,
  identity: IngestRecipientIdentity,
  expectedKey: string,
): AuthorityRow {
  if (!isRecord(value)) throw new Error("invalid authority row");
  const row = value as Partial<Record<keyof AuthorityRow, unknown>>;
  if (
    !boundedText(row.tenant_id, 256) ||
    !boundedText(row.policy_domain, 253) ||
    (row.ingest_mode !== "central" && row.ingest_mode !== "per-zone") ||
    row.address_kind !== identity.kind ||
    row.address_key !== expectedKey ||
    (row.state !== "active" && row.state !== "inactive" && row.state !== "removed") ||
    !boundedText(row.updated_at, 64)
  ) {
    throw new Error("invalid authority row");
  }
  if (
    (identity.kind === "central-token" && row.ingest_mode !== "central") ||
    (identity.kind === "per-zone-domain" &&
      (row.ingest_mode !== "per-zone" || row.policy_domain !== identity.recipientDomain))
  ) {
    throw new Error("invalid authority row");
  }
  return row as AuthorityRow;
}

function authorityLookupKey(identity: IngestRecipientIdentity): string {
  return identity.kind === "central-token" ? identity.reportToken : identity.recipientDomain;
}

function boundedText(value: unknown, maximum: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= maximum &&
    value.trim() === value &&
    !value.includes("\u0000")
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
