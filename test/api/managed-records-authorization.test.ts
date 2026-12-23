import { describe, expect, it, vi } from "vitest";

import { routeApiV1Request } from "../../src/api/routes";
import { attachAccessAuthorization } from "../../src/security/roles";
import type { ApiHandlerDependencies } from "../../src/api/contract";

const accessEnvironment = {
  ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
  ACCESS_POLICY_AUD: "a".repeat(32),
};

describe("managed-record restoration authorization and audit dispatch", () => {
  it("denies viewers before restoration and audits an operator mutation route", async () => {
    const restore = vi.fn(() => Promise.resolve({ status: "restored", restoredValue: "good" }));
    const auditAppend = vi.fn(() => Promise.resolve());
    const viewerResponse = await routeApiV1Request(
      request(),
      dependencies("viewer", restore, auditAppend),
    );

    expect(viewerResponse.status).toBe(403);
    expect(restore).not.toHaveBeenCalled();
    expect(auditAppend).toHaveBeenCalledWith(
      "tenant-a",
      expect.objectContaining({
        actor: "viewer@example.invalid",
        method: "POST",
        routePath: "/api/v1/managed-records/:recordKey/restore",
        pathParams: { recordKey: "managed-key" },
        outcome: 403,
      }),
    );
    auditAppend.mockClear();

    const operatorResponse = await routeApiV1Request(
      request(),
      dependencies("operator", restore, auditAppend),
    );

    expect(operatorResponse.status).toBe(200);
    expect(restore).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: "tenant-a",
        domain: "example.invalid",
        recordKey: "managed-key",
        actor: "operator@example.invalid",
        expectedCurrentValues: ["current"],
      }),
    );
    expect(auditAppend).toHaveBeenCalledWith(
      "tenant-a",
      expect.objectContaining({
        actor: "operator@example.invalid",
        method: "POST",
        routePath: "/api/v1/managed-records/:recordKey/restore",
        pathParams: { recordKey: "managed-key" },
        outcome: 200,
      }),
    );
  });
});

function request(): Request {
  return new Request(
    "https://dashboard.example.invalid/api/v1/managed-records/managed-key/restore?policyDomain=example.invalid",
    {
      method: "POST",
      headers: {
        "cf-access-jwt-assertion": "verified-by-test-double",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        confirm: true,
        expectedCurrentValues: ["current"],
        operationId: "01K3C000000000000000000001",
      }),
    },
  );
}

function dependencies(
  role: "operator" | "viewer",
  restore: ReturnType<typeof vi.fn>,
  auditAppend: ReturnType<typeof vi.fn>,
): ApiHandlerDependencies {
  const identityKey = `${role}@example.invalid`;
  return {
    accessEnvironment,
    accessVerification: {
      verifyToken: vi.fn(() =>
        Promise.resolve(
          attachAccessAuthorization(
            { email: identityKey },
            {
              identityKey,
              role,
              source: "identity-role",
              bootstrapOpen: false,
            },
          ),
        ),
      ),
    },
    tenantId: "tenant-a",
    reports: {} as never,
    managedRecords: { list: vi.fn(() => Promise.resolve([])), restore },
    audit: {
      append: auditAppend,
      list: vi.fn(() => Promise.resolve({ events: [], nextCursor: null })),
    },
  } as unknown as ApiHandlerDependencies;
}
