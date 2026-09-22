import { describe, expect, it } from "vitest";

import type { TenantDatabase, TenantStatement } from "../../src/data/tenant";
import { authenticateAccessRequest } from "../../src/security/access";
import { accessAuthorizationFromPayload } from "../../src/security/roles";

function roleDatabase(fails = false): TenantDatabase {
  const statement: TenantStatement = {
    bind: () => statement,
    first: async () => {
      if (fails) throw new Error("role storage unavailable");
      return { role: "operator", assignment_count: 1 };
    },
    all: async () => ({ results: [] }),
    run: async () => undefined,
  };
  return { prepare: () => statement };
}

function request(path = "/api/v1/inbound/capture-disposition") {
  return new Request(`https://app.example.invalid${path}`, {
    headers: { "cf-access-jwt-assertion": "fixture-token" },
  });
}

const environment = {
  ACCESS_TEAM_DOMAIN: "https://example-team.cloudflareaccess.com",
  ACCESS_POLICY_AUD: "f".repeat(64),
  DEFAULT_TENANT_ID: "fixture-tenant",
};
const verification = { verifyToken: async () => ({ common_name: "fixture-operator" }) };

describe("capture disposition resolves the established Access role", () => {
  it("attaches a stored operator role to the exact GET status path", async () => {
    const payload = await authenticateAccessRequest(
      request(),
      { ...environment, DB: roleDatabase() },
      verification,
    );
    expect(accessAuthorizationFromPayload(payload)).toMatchObject({
      role: "operator",
      source: "identity-role",
      bootstrapOpen: false,
    });
  });

  it("fails closed when the status role lookup fails", async () => {
    await expect(
      authenticateAccessRequest(
        request(),
        { ...environment, DB: roleDatabase(true) },
        verification,
      ),
    ).rejects.toThrow("role storage unavailable");
  });

  it("preserves ordinary GET authentication for a neighboring path", async () => {
    const payload = await authenticateAccessRequest(
      request("/api/v1/inbound/capture-disposition-extra"),
      { ...environment, DB: roleDatabase(true) },
      verification,
    );
    expect(accessAuthorizationFromPayload(payload)).toBeNull();
  });
});
