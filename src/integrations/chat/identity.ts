import type { TenantDatabase } from "../../data/tenant";
import type { AccessRole } from "../../security/roles";
import { configuredAdminIdentityList, createD1IdentityRoleRepository } from "../../security/roles";
import type { ChatIdentityCapability, ChatIdentityResolution, ChatPlatform } from "./types";

export type ChatIdentityState = "active" | "revoked";

export interface ChatIdentityMapping {
  readonly tenantId: string;
  readonly platform: ChatPlatform;
  readonly installationId: string;
  readonly userId: string;
  readonly accessEmail: string;
  readonly mappedBy: string;
  readonly state: ChatIdentityState;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ChatIdentityLookup {
  readonly platform: ChatPlatform;
  readonly installationId: string;
  readonly userId: string;
}

export interface ChatIdentityMappingInput extends ChatIdentityLookup {
  readonly tenantId: string;
  readonly accessEmail: string;
  readonly mappedBy: string;
  readonly state?: ChatIdentityState;
  readonly at?: string;
}

export interface ChatIdentityMappingStore {
  resolve(input: ChatIdentityLookup): Promise<ChatIdentityMapping | null>;
  map(input: ChatIdentityMappingInput): Promise<ChatIdentityMapping>;
  revoke(
    input: ChatIdentityLookup & { readonly tenantId: string; readonly at?: string },
  ): Promise<boolean>;
}

export interface ChatAccessRoleResolver {
  resolve(input: { readonly tenantId: string; readonly accessEmail: string }): Promise<AccessRole>;
}

interface ChatIdentityRow {
  readonly tenant_id: string;
  readonly platform: string;
  readonly installation_id: string;
  readonly user_id: string;
  readonly access_email: string;
  readonly mapped_by: string;
  readonly state: string;
  readonly created_at: string;
  readonly updated_at: string;
}

const CHAT_IDENTITY_LOOKUP = `
  SELECT tenant_id, platform, installation_id, user_id, access_email,
         mapped_by, state, created_at, updated_at
    FROM chat_identity
   WHERE platform = ? AND installation_id = ? AND user_id = ?
   ORDER BY tenant_id
   LIMIT 2
`;

/**
 * The lookup is intentionally pre-tenant: the verified external identity is
 * the key that selects the tenant. The unique constraint makes a second
 * tenant mapping impossible, while LIMIT 2 keeps a damaged database
 * fail-closed rather than returning an arbitrary row.
 */
export function createD1ChatIdentityStore(
  database: TenantDatabase,
  options: { readonly now?: () => Date } = {},
): ChatIdentityMappingStore {
  const now = options.now ?? (() => new Date());

  return {
    async resolve(input) {
      const key = normalizedLookup(input);
      const result = await database
        .prepare(CHAT_IDENTITY_LOOKUP)
        .bind(key.platform, key.installationId, key.userId)
        .all();
      const rows = result.results as ChatIdentityRow[];
      if (rows.length !== 1) return null;
      const row = rows[0];
      if (row === undefined) return null;
      return mappingFromRow(row, key);
    },

    async map(input) {
      const mapping = normalizedInput(input, now);
      await database
        .prepare(
          `INSERT INTO chat_identity (
             tenant_id, platform, installation_id, user_id, access_email,
             mapped_by, state, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (platform, installation_id, user_id) DO UPDATE SET
             access_email = excluded.access_email,
             mapped_by = excluded.mapped_by,
             state = excluded.state,
             updated_at = excluded.updated_at
           WHERE chat_identity.tenant_id = excluded.tenant_id`,
        )
        .bind(
          mapping.tenantId,
          mapping.platform,
          mapping.installationId,
          mapping.userId,
          mapping.accessEmail,
          mapping.mappedBy,
          mapping.state,
          mapping.createdAt,
          mapping.updatedAt,
        )
        .run();

      const persisted = await readMapping(database, mapping);
      if (persisted === null) {
        throw new Error("chat identity mapping did not persist");
      }
      if (persisted.tenantId !== mapping.tenantId) {
        throw new Error("chat identity is mapped to another tenant");
      }
      return persisted;
    },

    async revoke(input) {
      const key = normalizedLookup(input);
      const tenantId = requiredText(input.tenantId, 320, "chat identity tenant");
      const at = canonicalTimestamp(input.at ?? now().toISOString(), "chat identity timestamp");
      const result = await database
        .prepare(
          `UPDATE chat_identity
              SET state = 'revoked', updated_at = ?
            WHERE tenant_id = ? AND platform = ? AND installation_id = ?
              AND user_id = ? AND state = 'active'`,
        )
        .bind(at, tenantId, key.platform, key.installationId, key.userId)
        .run();
      const metadata = result as { meta?: { changes?: number } };
      return metadata.meta?.changes === 1;
    },
  };
}

/**
 * Converts the durable mapping into the callback capability. Role lookup is
 * deliberately separate: chat never gets a second role assignment and never
 * inherits the authenticated application's bootstrap-open behaviour.
 */
export function createMappedChatIdentityCapability(
  mappings: Pick<ChatIdentityMappingStore, "resolve">,
  roles: ChatAccessRoleResolver,
): ChatIdentityCapability {
  return {
    async resolve(input): Promise<ChatIdentityResolution | null> {
      const mapping = await mappings.resolve(input);
      if (mapping === null || mapping.state !== "active") return null;
      const role = await roles.resolve({
        tenantId: mapping.tenantId,
        accessEmail: mapping.accessEmail,
      });
      if (role !== "admin" && role !== "operator" && role !== "viewer") {
        throw new Error("chat identity role is invalid");
      }
      return {
        tenantId: mapping.tenantId,
        accessEmail: mapping.accessEmail,
        role,
      };
    },
  };
}

/**
 * D1 composition for the later root wiring pass. A mapped email with no
 * explicit role is a viewer, matching the normal Access default while still
 * refusing the application's bootstrap-open exception for chat.
 */
export function createD1ChatIdentityCapability(
  database: TenantDatabase,
  options: { readonly adminIdentities?: string } = {},
): ChatIdentityCapability {
  const mappings = createD1ChatIdentityStore(database);
  const roles = createD1IdentityRoleRepository(database);
  const configuredAdmins = new Set(configuredAdminIdentityList(options.adminIdentities));
  return createMappedChatIdentityCapability(mappings, {
    async resolve(input) {
      if (configuredAdmins.has(input.accessEmail)) return "admin";
      const lookup = await roles.lookup(input.tenantId, input.accessEmail);
      return lookup.role ?? "viewer";
    },
  });
}

async function readMapping(
  database: TenantDatabase,
  input: ChatIdentityMappingInput & {
    readonly state: ChatIdentityState;
    readonly createdAt: string;
    readonly updatedAt: string;
  },
): Promise<ChatIdentityMapping | null> {
  const result = await database
    .prepare(
      `SELECT tenant_id, platform, installation_id, user_id, access_email,
              mapped_by, state, created_at, updated_at
         FROM chat_identity
        WHERE platform = ? AND installation_id = ? AND user_id = ?
        LIMIT 2`,
    )
    .bind(input.platform, input.installationId, input.userId)
    .all();
  const rows = result.results as ChatIdentityRow[];
  if (rows.length !== 1) return null;
  const row = rows[0];
  return row === undefined ? null : mappingFromRow(row, input);
}

function normalizedLookup(input: ChatIdentityLookup): ChatIdentityLookup {
  return {
    platform: platform(input.platform),
    installationId: requiredText(input.installationId, 256, "chat installation"),
    userId: requiredText(input.userId, 256, "chat user"),
  };
}

function normalizedInput(
  input: ChatIdentityMappingInput,
  now: () => Date,
): ChatIdentityMappingInput & {
  readonly state: ChatIdentityState;
  readonly createdAt: string;
  readonly updatedAt: string;
} {
  const key = normalizedLookup(input);
  const tenantId = requiredText(input.tenantId, 320, "chat identity tenant");
  const accessEmail = requiredText(input.accessEmail, 320, "chat access email");
  if (!/^[^\s@]+@[^\s@]+$/u.test(accessEmail)) {
    throw new Error("chat access email is invalid");
  }
  const mappedBy = requiredText(input.mappedBy, 512, "chat identity mapped-by");
  const state = input.state ?? "active";
  if (state !== "active" && state !== "revoked") {
    throw new Error("chat identity state is invalid");
  }
  const at = canonicalTimestamp(input.at ?? now().toISOString(), "chat identity timestamp");
  return {
    ...key,
    tenantId,
    accessEmail,
    mappedBy,
    state,
    createdAt: at,
    updatedAt: at,
  };
}

function mappingFromRow(row: ChatIdentityRow, expected: ChatIdentityLookup): ChatIdentityMapping {
  if (
    typeof row.tenant_id !== "string" ||
    row.platform !== expected.platform ||
    row.installation_id !== expected.installationId ||
    row.user_id !== expected.userId ||
    typeof row.access_email !== "string" ||
    typeof row.mapped_by !== "string" ||
    (row.state !== "active" && row.state !== "revoked") ||
    typeof row.created_at !== "string" ||
    typeof row.updated_at !== "string"
  ) {
    throw new Error("chat identity mapping row is invalid");
  }
  if (!/^[^\s@]+@[^\s@]+$/u.test(row.access_email)) {
    throw new Error("chat access email is invalid");
  }
  return Object.freeze({
    tenantId: requiredText(row.tenant_id, 320, "chat identity tenant"),
    platform: platform(row.platform),
    installationId: requiredText(row.installation_id, 256, "chat installation"),
    userId: requiredText(row.user_id, 256, "chat user"),
    accessEmail: requiredText(row.access_email, 320, "chat access email"),
    mappedBy: requiredText(row.mapped_by, 512, "chat identity mapped-by"),
    state: row.state,
    createdAt: canonicalTimestamp(row.created_at, "chat identity created-at"),
    updatedAt: canonicalTimestamp(row.updated_at, "chat identity updated-at"),
  });
}

function platform(value: unknown): ChatPlatform {
  if (value === "slack" || value === "teams") return value;
  throw new Error("chat platform is invalid");
}

function requiredText(value: unknown, maximum: number, label: string): string {
  if (typeof value !== "string") throw new Error(`${label} is invalid`);
  const normalized = value.trim();
  if (
    normalized.length === 0 ||
    normalized.length > maximum ||
    [...normalized].some((character) => (character.codePointAt(0) ?? 0) < 32)
  ) {
    throw new Error(`${label} is invalid`);
  }
  return normalized;
}

function canonicalTimestamp(value: string, label: string): string {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)) {
    throw new Error(`${label} is invalid`);
  }
  const date = new Date(value);
  if (Number.isNaN(date.valueOf()) || date.toISOString() !== value) {
    throw new Error(`${label} is invalid`);
  }
  return value;
}
