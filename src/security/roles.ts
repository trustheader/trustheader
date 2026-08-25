import type { JWTPayload } from "jose";

import { prepareTenantScoped, resolveDefaultTenantId, type TenantDatabase } from "../data/tenant";

export const ACCESS_ROLES = ["admin", "operator", "viewer"] as const;
export type AccessRole = (typeof ACCESS_ROLES)[number];
export type AccessRoleSource =
  | "configured-admin"
  | "identity-role"
  | "default-viewer"
  | "bootstrap-open";

export interface AccessAuthorization {
  readonly identityKey: string;
  readonly role: AccessRole;
  readonly source: AccessRoleSource;
  readonly bootstrapOpen: boolean;
}

export interface IdentityRoleAssignment {
  readonly identityKey: string;
  readonly role: AccessRole;
  readonly updatedAt: string;
  readonly updatedBy: string;
}

export interface IdentityRoleLookup {
  readonly role: AccessRole | null;
  readonly assignmentCount: number;
}

export interface IdentityRoleRepository {
  lookup(tenantId: string, identityKey: string): Promise<IdentityRoleLookup>;
  list(tenantId: string): Promise<readonly IdentityRoleAssignment[]>;
  set(
    tenantId: string,
    identityKey: string,
    role: AccessRole,
    updatedBy: string,
    updatedAt: string,
    preserveStoredAdmin?: boolean,
  ): Promise<boolean>;
  remove(tenantId: string, identityKey: string, preserveStoredAdmin?: boolean): Promise<boolean>;
}

export interface RoleResolutionEnvironment {
  readonly tenantId: string;
  readonly adminIdentities?: string;
  readonly repository: IdentityRoleRepository;
}

export interface AccessRoleEnvironment {
  readonly ACCESS_ADMIN_IDENTITIES?: string;
  readonly DB?: TenantDatabase;
  readonly DEFAULT_TENANT_ID?: string;
}

const resolvedAuthorization = Symbol("resolved-access-authorization");
type AuthorizedPayload = JWTPayload & {
  readonly [resolvedAuthorization]?: AccessAuthorization;
};

export function identityKeyFromAccessPayload(payload: JWTPayload): string | null {
  const email = identityClaim(payload.email);
  if (email !== null) return email;
  return identityClaim(payload.common_name);
}

export function attachAccessAuthorization(
  payload: JWTPayload,
  authorization: AccessAuthorization,
): JWTPayload {
  const authorized: AuthorizedPayload = { ...payload };
  Object.defineProperty(authorized, resolvedAuthorization, {
    configurable: false,
    enumerable: false,
    value: Object.freeze({ ...authorization }),
    writable: false,
  });
  return authorized;
}

export function accessAuthorizationFromPayload(payload: JWTPayload): AccessAuthorization | null {
  return (payload as AuthorizedPayload)[resolvedAuthorization] ?? null;
}

export async function resolveAccessAuthorization(
  payload: JWTPayload,
  environment: RoleResolutionEnvironment,
): Promise<AccessAuthorization> {
  const identityKey = identityKeyFromAccessPayload(payload);
  if (identityKey === null) {
    throw new Error("Access identity has no supported identity key");
  }
  const tenantId = requiredIdentity(environment.tenantId);
  const configuredAdmins = configuredAdminIdentities(environment.adminIdentities);
  if (configuredAdmins.has(identityKey)) {
    return {
      identityKey,
      role: "admin",
      source: "configured-admin",
      bootstrapOpen: false,
    };
  }

  const lookup = await environment.repository.lookup(tenantId, identityKey);
  if (configuredAdmins.size === 0 && lookup.assignmentCount === 0) {
    return {
      identityKey,
      role: "admin",
      source: "bootstrap-open",
      bootstrapOpen: true,
    };
  }
  if (lookup.role !== null) {
    return {
      identityKey,
      role: lookup.role,
      source: "identity-role",
      bootstrapOpen: false,
    };
  }
  return {
    identityKey,
    role: "viewer",
    source: "default-viewer",
    bootstrapOpen: false,
  };
}

export async function authorizationStatus(
  environment: RoleResolutionEnvironment,
): Promise<{ readonly authorizationBootstrapOpen: boolean }> {
  const configuredAdmins = configuredAdminIdentities(environment.adminIdentities);
  if (configuredAdmins.size > 0) return { authorizationBootstrapOpen: false };
  const lookup = await environment.repository.lookup(requiredIdentity(environment.tenantId), "");
  return { authorizationBootstrapOpen: lookup.assignmentCount === 0 };
}

export function roleResolutionEnvironment(
  environment: AccessRoleEnvironment,
): RoleResolutionEnvironment | null {
  if (environment.DB === undefined) return null;
  return {
    tenantId: resolveDefaultTenantId(environment.DEFAULT_TENANT_ID),
    ...(environment.ACCESS_ADMIN_IDENTITIES === undefined
      ? {}
      : { adminIdentities: environment.ACCESS_ADMIN_IDENTITIES }),
    repository: createD1IdentityRoleRepository(environment.DB),
  };
}

export function configuredAdminIdentityList(value: string | undefined): readonly string[] {
  return [...configuredAdminIdentities(value)];
}

export function isAccessRole(value: unknown): value is AccessRole {
  return typeof value === "string" && (ACCESS_ROLES as readonly string[]).includes(value);
}

export function createD1IdentityRoleRepository(database: TenantDatabase): IdentityRoleRepository {
  return {
    async lookup(tenantId, identityKey) {
      const row = await prepareTenantScoped(
        database,
        tenantId,
        `
          SELECT
            (SELECT role FROM identity_role WHERE tenant_id = ? AND identity_key = ?) AS role,
            (SELECT COUNT(*) FROM identity_role WHERE tenant_id = ?) AS assignment_count
        `,
        [identityKey, tenantId],
      ).first();
      if (!isRecord(row)) return { role: null, assignmentCount: 0 };
      const role = isAccessRole(row.role) ? row.role : null;
      const assignmentCount = Number(row.assignment_count);
      if (!Number.isSafeInteger(assignmentCount) || assignmentCount < 0) {
        throw new Error("Identity role count is invalid");
      }
      return { role, assignmentCount };
    },
    async list(tenantId) {
      const result = await prepareTenantScoped(
        database,
        tenantId,
        `
          SELECT identity_key, role, updated_at, updated_by
          FROM identity_role
          WHERE tenant_id = ?
          ORDER BY identity_key ASC
        `,
      ).all();
      return result.results.map(identityRoleAssignment);
    },
    async set(tenantId, identityKey, role, updatedBy, updatedAt, preserveStoredAdmin = false) {
      const result = await prepareTenantScoped(
        database,
        tenantId,
        `
          INSERT INTO identity_role (
            tenant_id, identity_key, role, updated_at, updated_by
          )
          SELECT ?, ?, ?, ?, ?
          WHERE ? = 0
             OR ? = 'admin'
             OR EXISTS (
               SELECT 1 FROM identity_role
               WHERE tenant_id = ? AND role = 'admin'
             )
          ON CONFLICT (tenant_id, identity_key) DO UPDATE SET
            role = excluded.role,
            updated_at = excluded.updated_at,
            updated_by = excluded.updated_by
          WHERE ? = 0
             OR excluded.role = 'admin'
             OR identity_role.role <> 'admin'
             OR (
               SELECT COUNT(*) FROM identity_role
               WHERE tenant_id = ? AND role = 'admin'
             ) > 1
        `,
        [
          requiredIdentity(identityKey),
          role,
          updatedAt,
          requiredIdentity(updatedBy),
          preserveStoredAdmin ? 1 : 0,
          role,
          tenantId,
          preserveStoredAdmin ? 1 : 0,
          tenantId,
        ],
      ).run();
      return changes(result) > 0;
    },
    async remove(tenantId, identityKey, preserveStoredAdmin = false) {
      const result = await prepareTenantScoped(
        database,
        tenantId,
        `
          DELETE FROM identity_role
          WHERE tenant_id = ? AND identity_key = ?
            AND (
              ? = 0
              OR role <> 'admin'
              OR (
                SELECT COUNT(*) FROM identity_role
                WHERE tenant_id = ? AND role = 'admin'
              ) > 1
            )
        `,
        [requiredIdentity(identityKey), preserveStoredAdmin ? 1 : 0, tenantId],
      ).run();
      return changes(result) > 0;
    },
  };
}

function changes(result: unknown): number {
  if (!isRecord(result) || !isRecord(result.meta)) return 0;
  const value = Number(result.meta.changes);
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function identityRoleAssignment(value: unknown): IdentityRoleAssignment {
  if (
    !isRecord(value) ||
    typeof value.identity_key !== "string" ||
    !isAccessRole(value.role) ||
    typeof value.updated_at !== "string" ||
    typeof value.updated_by !== "string"
  ) {
    throw new Error("Identity role assignment is invalid");
  }
  return {
    identityKey: value.identity_key,
    role: value.role,
    updatedAt: value.updated_at,
    updatedBy: value.updated_by,
  };
}

function configuredAdminIdentities(value: string | undefined): ReadonlySet<string> {
  return new Set(
    (value ?? "")
      .split(",")
      .map((identity) => identity.trim())
      .filter((identity) => identity !== ""),
  );
}

function identityClaim(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const identity = value.trim();
  return identity === "" ? null : identity;
}

function requiredIdentity(value: string): string {
  const identity = value.trim();
  if (identity === "" || identity.length > 320 || containsControlCharacter(identity)) {
    throw new Error("Identity key is invalid");
  }
  return identity;
}

function containsControlCharacter(value: string): boolean {
  return [...value].some((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint < 32 || codePoint === 127;
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
