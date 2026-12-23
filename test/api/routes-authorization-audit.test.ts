import { describe, expect, it, vi } from "vitest";

import { routeApiV1Request } from "../../src/api/routes";
import { attachAccessAuthorization } from "../../src/security/roles";
import type { ApiHandlerDependencies } from "../../src/api/contract";

const accessEnvironment = {
  ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
  ACCESS_POLICY_AUD: "a".repeat(32),
};

describe("API authorization-denial audit", () => {
  it.each([
    ["viewer", "scratch"],
    ["viewer", "teardown"],
    ["operator", "scratch"],
    ["operator", "teardown"],
    ["operator", "hosted-spf-fixture-teardown"],
  ] as const)("audits a denied %s proof DNS %s request without dispatch", async (role, action) => {
    const proofScratchWrite = vi.fn();
    const proofTeardown = vi.fn();
    const proofHostedSpfFixtureTeardown = vi.fn();
    const auditAppend = vi.fn(() => Promise.resolve());

    const response = await routeApiV1Request(
      request(action),
      dependencies(role, auditAppend, {
        proofScratchWrite,
        proofTeardown,
        proofHostedSpfFixtureTeardown,
      }),
    );

    expect(response.status).toBe(403);
    expect(proofScratchWrite).not.toHaveBeenCalled();
    expect(proofTeardown).not.toHaveBeenCalled();
    expect(proofHostedSpfFixtureTeardown).not.toHaveBeenCalled();
    expect(auditAppend).toHaveBeenCalledOnce();
    expect(auditAppend).toHaveBeenCalledWith(
      "tenant-a",
      expect.objectContaining({
        actor: `${role}@example.invalid`,
        method: "POST",
        routePath: `/api/v1/proof-dns/${action}`,
        pathParams: {},
        outcome: 403,
        at: expect.any(String),
      }),
    );
  });

  it("stays denied and does not dispatch when denial audit persistence fails", async () => {
    const proofScratchWrite = vi.fn();
    const proofTeardown = vi.fn();
    const proofHostedSpfFixtureTeardown = vi.fn();
    const auditAppend = vi.fn(() => Promise.reject(new Error("unavailable")));
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const response = await routeApiV1Request(
      request("scratch"),
      dependencies("viewer", auditAppend, {
        proofScratchWrite,
        proofTeardown,
        proofHostedSpfFixtureTeardown,
      }),
    );

    expect(response.status).toBe(403);
    expect(proofScratchWrite).not.toHaveBeenCalled();
    expect(proofTeardown).not.toHaveBeenCalled();
    expect(proofHostedSpfFixtureTeardown).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(
      JSON.stringify({
        event: "audit-record-failed",
        method: "POST",
        routePath: "/api/v1/proof-dns/scratch",
        outcome: 403,
      }),
    );
    error.mockRestore();
  });

  it("denies an operator relay GET before credential metadata is read", async () => {
    const list = vi.fn(() => Promise.resolve([]));
    const auditAppend = vi.fn(() => Promise.resolve());
    const response = await routeApiV1Request(
      new Request("https://dashboard.example.invalid/api/v1/relay", {
        headers: { "cf-access-jwt-assertion": "verified-by-test-double" },
      }),
      {
        ...dependencies("operator", auditAppend, {
          proofScratchWrite: vi.fn(),
          proofTeardown: vi.fn(),
          proofHostedSpfFixtureTeardown: vi.fn(),
        }),
        relayCredentials: { list } as never,
      },
    );

    expect(response.status).toBe(403);
    expect(list).not.toHaveBeenCalled();
  });

  it("uses an opaque audit descriptor for an unmatched denied route", async () => {
    const auditAppend = vi.fn(() => Promise.resolve());
    const response = await routeApiV1Request(
      new Request("https://dashboard.example.invalid/api/v1/attacker-controlled-value", {
        method: "POST",
        headers: { "cf-access-jwt-assertion": "verified-by-test-double" },
      }),
      dependencies("viewer", auditAppend, {
        proofScratchWrite: vi.fn(),
        proofTeardown: vi.fn(),
        proofHostedSpfFixtureTeardown: vi.fn(),
      }),
    );

    expect(response.status).toBe(403);
    expect(auditAppend).toHaveBeenCalledWith(
      "tenant-a",
      expect.objectContaining({ routePath: "/api/v1/unknown", pathParams: {} }),
    );
  });

  it("audits a denied parameterized route with malformed percent encoding", async () => {
    const auditAppend = vi.fn(() => Promise.resolve());
    const response = await routeApiV1Request(
      new Request("https://dashboard.example.invalid/api/v1/managed-records/%ZZ/restore", {
        method: "POST",
        headers: { "cf-access-jwt-assertion": "verified-by-test-double" },
      }),
      dependencies("viewer", auditAppend, {
        proofScratchWrite: vi.fn(),
        proofTeardown: vi.fn(),
        proofHostedSpfFixtureTeardown: vi.fn(),
      }),
    );

    expect(response.status).toBe(403);
    expect(auditAppend).toHaveBeenCalledWith(
      "tenant-a",
      expect.objectContaining({
        routePath: "/api/v1/managed-records/:recordKey/restore",
        pathParams: { recordKey: "%ZZ" },
        outcome: 403,
      }),
    );
  });
});

function request(action: "scratch" | "teardown" | "hosted-spf-fixture-teardown"): Request {
  return new Request(`https://dashboard.example.invalid/api/v1/proof-dns/${action}`, {
    method: "POST",
    headers: {
      "cf-access-jwt-assertion": "verified-by-test-double",
      "content-type": "application/json",
    },
    body: JSON.stringify(
      action === "scratch"
        ? { name: "fixture.example.invalid", type: "TXT", value: "proof" }
        : action === "teardown"
          ? { name: "fixture.example.invalid", type: "TXT" }
          : { policyDomain: "fixture.example.invalid" },
    ),
  });
}

function dependencies(
  role: "operator" | "viewer",
  auditAppend: ReturnType<typeof vi.fn>,
  proofDns: {
    proofScratchWrite: ReturnType<typeof vi.fn>;
    proofTeardown: ReturnType<typeof vi.fn>;
    proofHostedSpfFixtureTeardown: ReturnType<typeof vi.fn>;
  },
): ApiHandlerDependencies {
  const identityKey = `${role}@example.invalid`;
  return {
    accessEnvironment,
    accessVerification: {
      verifyToken: vi.fn(() =>
        Promise.resolve(
          attachAccessAuthorization(
            { email: identityKey },
            { identityKey, role, source: "identity-role", bootstrapOpen: false },
          ),
        ),
      ),
    },
    tenantId: "tenant-a",
    reports: {} as never,
    proofDns,
    audit: {
      append: auditAppend,
      list: vi.fn(() => Promise.resolve({ events: [], nextCursor: null })),
    },
  } as unknown as ApiHandlerDependencies;
}
