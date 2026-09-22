import { describe, expect, it, vi } from "vitest";
import { handle } from "../../src/api/modules/audit";
import type { AuditEventStore } from "../../src/audit/recorder";
import { attachAccessAuthorization } from "../../src/security/roles";

describe("audit API", () => {
  it("offers only a bounded tenant-scoped filtered read", async () => {
    const list = vi.fn<AuditEventStore["list"]>(async () => ({ events: [], nextCursor: null }));
    const response = await handle(
      authenticatedRequest(
        "/api/v1/audit?actor=operator-key&method=PATCH&routePath=%2Fapi%2Fv1%2Fdomains%2F%3Adomain&outcome=200&limit=25",
      ),
      dependencies(list),
    );

    expect(response?.status).toBe(200);
    expect(list).toHaveBeenCalledWith("tenant-a", {
      actor: "operator-key",
      method: "PATCH",
      routePath: "/api/v1/domains/:domain",
      outcome: 200,
      limit: 25,
      cursor: null,
    });
  });

  it("rejects every mutation without calling storage", async () => {
    const list = vi.fn<AuditEventStore["list"]>(async () => ({ events: [], nextCursor: null }));
    const response = await handle(
      authenticatedRequest("/api/v1/audit", { method: "DELETE" }),
      dependencies(list),
    );

    expect(response?.status).toBe(405);
    expect(response?.headers.get("allow")).toBe("GET");
    expect(list).not.toHaveBeenCalled();
  });

  it("denies viewers without exposing tenant audit events", async () => {
    const list = vi.fn<AuditEventStore["list"]>(async () => ({ events: [], nextCursor: null }));
    const response = await handle(
      authenticatedRequest("/api/v1/audit"),
      dependencies(list, "viewer"),
    );

    expect(response?.status).toBe(403);
    expect(list).not.toHaveBeenCalled();
  });
});

function authenticatedRequest(path: string, init?: RequestInit): Request {
  return new Request(`https://app.example.invalid${path}`, {
    ...init,
    headers: { "cf-access-jwt-assertion": "valid", ...init?.headers },
  });
}

function dependencies(list: AuditEventStore["list"], role: "operator" | "viewer" = "operator") {
  const identityKey = `${role}@example.invalid`;
  return {
    accessEnvironment: {
      ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
      ACCESS_POLICY_AUD: "a".repeat(32),
    },
    accessVerification: {
      verifyToken: async () =>
        attachAccessAuthorization(
          { email: identityKey },
          { identityKey, role, source: "identity-role", bootstrapOpen: false },
        ),
    },
    tenantId: "tenant-a",
    reports: {} as never,
    audit: { append: vi.fn(), list },
  };
}
