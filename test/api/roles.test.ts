import { describe, expect, it, vi } from "vitest";

import { handle } from "../../src/api/modules/roles";
import { attachAccessAuthorization, type IdentityRoleRepository } from "../../src/security/roles";

const accessEnvironment = {
  ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
  ACCESS_POLICY_AUD: "a".repeat(32),
};

describe("roles API", () => {
  it("lists the bootstrap-open state and durable assignments for an admin", async () => {
    const roles = repository();
    const response = await handle(request("/api/v1/roles"), dependencies("admin", roles));

    expect(response?.status).toBe(200);
    expect(roles.list).toHaveBeenCalledWith("tenant-a");
    await expect(response?.json()).resolves.toMatchObject({
      status: "ok",
      data: {
        authorizationBootstrapOpen: true,
        currentIdentity: { role: "admin", source: "bootstrap-open" },
      },
    });
  });

  it("persists and removes a role assignment with the current admin as actor", async () => {
    const roles = repository();
    const put = await handle(
      request("/api/v1/roles/automation-client", "PUT", { role: "viewer" }),
      dependencies("admin", roles),
    );
    vi.mocked(roles.list).mockResolvedValueOnce([
      {
        identityKey: "automation-client",
        role: "viewer",
        updatedAt: "2026-08-24T12:00:00.000Z",
        updatedBy: "admin@example.invalid",
      },
    ]);
    const remove = await handle(
      request("/api/v1/roles/automation-client", "DELETE"),
      dependencies("admin", roles),
    );

    expect(put?.status).toBe(200);
    expect(roles.set).toHaveBeenCalledWith(
      "tenant-a",
      "automation-client",
      "viewer",
      "admin@example.invalid",
      "2026-08-24T12:00:00.000Z",
      true,
    );
    expect(remove?.status).toBe(200);
    expect(roles.remove).toHaveBeenCalledWith("tenant-a", "automation-client", true);
  });

  it("allows a configured admin to grant the first automation role", async () => {
    const roles = repository();

    const response = await handle(
      request("/api/v1/roles/automation-client", "PUT", { role: "operator" }),
      dependencies("admin", roles, { configuredAdmin: true }),
    );

    expect(response?.status).toBe(200);
    expect(roles.set).toHaveBeenCalledWith(
      "tenant-a",
      "automation-client",
      "operator",
      "admin@example.invalid",
      "2026-08-24T12:00:00.000Z",
      false,
    );
  });

  it("denies operators and rejects malformed role input without writing", async () => {
    const roles = repository();
    const denied = await handle(request("/api/v1/roles"), dependencies("operator", roles));
    const malformed = await handle(
      request("/api/v1/roles/automation-client", "PUT", { role: "owner" }),
      dependencies("admin", roles),
    );

    expect(denied?.status).toBe(403);
    expect(malformed?.status).toBe(400);
    expect(roles.set).not.toHaveBeenCalled();
  });

  it("does not close bootstrap-open without first preserving a stored admin", async () => {
    const roles = repository();
    vi.mocked(roles.set).mockResolvedValueOnce(false);

    const response = await handle(
      request("/api/v1/roles/automation-client", "PUT", { role: "viewer" }),
      dependencies("admin", roles),
    );

    expect(response?.status).toBe(400);
    await expect(response?.json()).resolves.toMatchObject({
      error: { message: expect.stringContaining("at least one stored admin") },
    });
  });
});

function request(path: string, method = "GET", body?: unknown): Request {
  const serialized = body === undefined ? undefined : JSON.stringify(body);
  return new Request(`https://dashboard.example.invalid${path}`, {
    method,
    headers: {
      "cf-access-jwt-assertion": "verified-by-test-double",
      ...(serialized === undefined
        ? {}
        : { "content-type": "application/json", "content-length": String(serialized.length) }),
    },
    ...(serialized === undefined ? {} : { body: serialized }),
  });
}

function dependencies(
  role: "admin" | "operator",
  roles: IdentityRoleRepository,
  options: { configuredAdmin?: boolean } = {},
) {
  const authorization = {
    identityKey: `${role}@example.invalid`,
    role,
    source:
      role === "admin"
        ? options.configuredAdmin
          ? ("configured-admin" as const)
          : ("bootstrap-open" as const)
        : ("identity-role" as const),
    bootstrapOpen: role === "admin" && !options.configuredAdmin,
  };
  return {
    accessEnvironment: {
      ...accessEnvironment,
      ...(options.configuredAdmin ? { ACCESS_ADMIN_IDENTITIES: "admin@example.invalid" } : {}),
    },
    accessVerification: {
      verifyToken: vi.fn(() =>
        Promise.resolve(
          attachAccessAuthorization({ email: authorization.identityKey }, authorization),
        ),
      ),
    },
    tenantId: "tenant-a",
    reports: {},
    roles,
    now: () => new Date("2026-08-24T12:00:00.000Z"),
  } as never;
}

function repository(): IdentityRoleRepository {
  return {
    lookup: vi.fn(() => Promise.resolve({ role: null, assignmentCount: 0 })),
    list: vi.fn(() => Promise.resolve([])),
    set: vi.fn(() => Promise.resolve(true)),
    remove: vi.fn(() => Promise.resolve(true)),
  };
}
