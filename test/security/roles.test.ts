import { describe, expect, it, vi } from "vitest";

import {
  attachAccessAuthorization,
  authorizationStatus,
  type IdentityRoleRepository,
  identityKeyFromAccessPayload,
  normalizeIdentityKey,
  resolveAccessAuthorization,
} from "../../src/security/roles";

describe("Access role resolution", () => {
  it("uses email for users and common_name for service tokens", () => {
    expect(identityKeyFromAccessPayload({ email: " user@example.invalid ", sub: "opaque" })).toBe(
      "user@example.invalid",
    );
    expect(identityKeyFromAccessPayload({ common_name: " automation-client ", sub: "" })).toBe(
      "automation-client",
    );
    expect(identityKeyFromAccessPayload({ sub: "opaque-only" })).toBeNull();
  });

  it("is bootstrap-open only when both the configured admin list and role table are empty", async () => {
    const empty = repository({ role: null, assignmentCount: 0 });
    const configured = repository({ role: null, assignmentCount: 0 });
    const populated = repository({ role: null, assignmentCount: 1 });

    await expect(
      resolveAccessAuthorization({ email: "user@example.invalid" }, environment(empty)),
    ).resolves.toMatchObject({ role: "admin", bootstrapOpen: true });
    await expect(
      resolveAccessAuthorization(
        { email: "user@example.invalid" },
        environment(configured, "other@example.invalid"),
      ),
    ).resolves.toMatchObject({ role: "viewer", bootstrapOpen: false });
    await expect(
      resolveAccessAuthorization({ email: "user@example.invalid" }, environment(populated)),
    ).resolves.toMatchObject({ role: "viewer", bootstrapOpen: false });
  });

  it("resolves configured admins before durable role rows", async () => {
    const roles = repository({ role: "viewer", assignmentCount: 1 });

    await expect(
      resolveAccessAuthorization(
        { email: "admin@example.invalid" },
        environment(roles, " admin@example.invalid , automation-client "),
      ),
    ).resolves.toMatchObject({
      identityKey: "admin@example.invalid",
      role: "admin",
      source: "configured-admin",
      bootstrapOpen: false,
    });
    expect(roles.lookup).not.toHaveBeenCalled();
  });

  it("resolves a persisted viewer role for a service token", async () => {
    const roles = repository({ role: "viewer", assignmentCount: 1 });

    const resolution = await resolveAccessAuthorization(
      { common_name: "automation-client", sub: "" },
      environment(roles),
    );

    expect(resolution).toMatchObject({
      identityKey: "automation-client",
      role: "viewer",
      source: "identity-role",
      bootstrapOpen: false,
    });
    expect(attachAccessAuthorization({ common_name: "automation-client" }, resolution)).toEqual(
      expect.objectContaining({ common_name: "automation-client" }),
    );
  });

  it("reports bootstrap status without requiring an identity", async () => {
    await expect(
      authorizationStatus(environment(repository({ role: null, assignmentCount: 0 }))),
    ).resolves.toEqual({
      authorizationBootstrapOpen: true,
    });
  });

  it("normalizes email identity keys to lowercase on read and admin bootstrap while keeping service-token case", async () => {
    expect(normalizeIdentityKey(" Mixed.Case@Example.INVALID ")).toBe("mixed.case@example.invalid");
    expect(normalizeIdentityKey(" Service-Token-Name ")).toBe("Service-Token-Name");
    expect(identityKeyFromAccessPayload({ email: " Admin@Example.INVALID ", sub: "opaque" })).toBe(
      "admin@example.invalid",
    );

    const roles = repository({ role: "viewer", assignmentCount: 1 });
    await expect(
      resolveAccessAuthorization(
        { email: "ADMIN@Example.Invalid" },
        environment(roles, "admin@example.invalid"),
      ),
    ).resolves.toMatchObject({
      identityKey: "admin@example.invalid",
      role: "admin",
      source: "configured-admin",
    });
    expect(roles.lookup).not.toHaveBeenCalled();
  });
});

function repository(result: {
  role: "admin" | "operator" | "viewer" | null;
  assignmentCount: number;
}) {
  return {
    lookup: vi.fn(() => Promise.resolve(result)),
    list: vi.fn(() => Promise.resolve([])),
    set: vi.fn(() => Promise.resolve(true)),
    remove: vi.fn(() => Promise.resolve(false)),
  } satisfies IdentityRoleRepository;
}

function environment(repository: IdentityRoleRepository, adminIdentities = "") {
  return {
    tenantId: "tenant-a",
    adminIdentities,
    repository,
  };
}
