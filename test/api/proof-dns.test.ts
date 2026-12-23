import { describe, expect, it, vi } from "vitest";

import { handle, type ProofDnsApi } from "../../src/api/modules/proof-dns";
import type { ApiHandlerDependencies } from "../../src/api/contract";

describe("proof DNS API", () => {
  it("forwards a bounded scratch request through the tenant-fixed RPC binding", async () => {
    const proofScratchWrite = vi.fn(() => Promise.resolve({ status: "verified" as const }));
    const response = await handle(
      request("scratch", { name: "fixture.reports.example.invalid", type: "TXT", value: "proof" }),
      dependencies({
        proofScratchWrite,
        proofTeardown: vi.fn(),
        proofHostedSpfFixtureTeardown: vi.fn(),
      }),
    );

    expect(response?.status).toBe(200);
    expect(proofScratchWrite).toHaveBeenCalledWith({
      name: "fixture.reports.example.invalid",
      type: "TXT",
      value: "proof",
    });
    await expect(response?.json()).resolves.toMatchObject({
      data: { result: { status: "verified" } },
    });
  });

  it("rejects malformed input before RPC access", async () => {
    const proofScratchWrite = vi.fn();
    const context = dependencies({
      proofScratchWrite,
      proofTeardown: vi.fn(),
      proofHostedSpfFixtureTeardown: vi.fn(),
    });
    const extra = await handle(
      request("scratch", {
        name: "fixture.reports.example.invalid",
        type: "TXT",
        value: "proof",
        zone: "caller-selected",
      }),
      context,
    );
    const oversized = await handle(
      request("scratch", {
        name: "fixture.reports.example.invalid",
        type: "TXT",
        value: "x".repeat(5_000),
      }),
      context,
    );

    expect(extra?.status).toBe(400);
    expect(oversized?.status).toBe(400);
    expect(proofScratchWrite).not.toHaveBeenCalled();
  });

  it("authenticates and fails closed without the RPC binding", async () => {
    const unauthenticated = await handle(
      new Request(url("teardown"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "fixture.reports.example.invalid", type: "TXT" }),
      }),
      dependencies({
        proofScratchWrite: vi.fn(),
        proofTeardown: vi.fn(),
        proofHostedSpfFixtureTeardown: vi.fn(),
      }),
    );
    const unavailable = await handle(
      request("teardown", { name: "fixture.reports.example.invalid", type: "TXT" }),
      dependencies(undefined),
    );

    expect(unauthenticated?.status).toBe(401);
    expect(unavailable?.status).toBe(500);
  });

  it("forwards only a fixture policy domain for durable-target-derived teardown", async () => {
    const proofHostedSpfFixtureTeardown = vi.fn(() =>
      Promise.resolve({ status: "verified" as const }),
    );
    const response = await handle(
      request("hosted-spf-fixture-teardown", { policyDomain: "fixture.reports.example.invalid" }),
      dependencies({
        proofScratchWrite: vi.fn(),
        proofTeardown: vi.fn(),
        proofHostedSpfFixtureTeardown,
      }),
    );

    expect(response?.status).toBe(200);
    expect(proofHostedSpfFixtureTeardown).toHaveBeenCalledWith({
      policyDomain: "fixture.reports.example.invalid",
    });
  });

  it("fails closed when a deployed legacy proof binding lacks the new RPC method", async () => {
    const legacyBinding = {
      proofScratchWrite: vi.fn(),
      proofTeardown: vi.fn(),
    } as unknown as ProofDnsApi;
    const response = await handle(
      request("hosted-spf-fixture-teardown", { policyDomain: "fixture.reports.example.invalid" }),
      dependencies(legacyBinding),
    );

    expect(response?.status).toBe(500);
  });

  it("reports an unavailable hosted-SPF teardown stage without exposing implementation detail", async () => {
    const proofHostedSpfFixtureTeardown = vi.fn(() =>
      Promise.resolve({ status: "unavailable" as const, stage: "read-back" as const }),
    );
    const response = await handle(
      request("hosted-spf-fixture-teardown", { policyDomain: "fixture.reports.example.invalid" }),
      dependencies({
        proofScratchWrite: vi.fn(),
        proofTeardown: vi.fn(),
        proofHostedSpfFixtureTeardown,
      }),
    );

    expect(response?.status).toBe(503);
    await expect(response?.json()).resolves.toEqual({
      apiVersion: "v1",
      status: "error",
      error: {
        code: "internal-error",
        message: "Proof DNS operation is unavailable during read-back.",
      },
    });
  });

  it("does not echo an unrecognised unavailable stage", async () => {
    const proofDns = {
      proofScratchWrite: vi.fn(),
      proofTeardown: vi.fn(),
      proofHostedSpfFixtureTeardown: vi.fn(() =>
        Promise.resolve({ status: "unavailable", stage: "provider-response-detail" }),
      ),
    } as unknown as ProofDnsApi;
    const response = await handle(
      request("hosted-spf-fixture-teardown", { policyDomain: "fixture.reports.example.invalid" }),
      dependencies(proofDns),
    );

    expect(response?.status).toBe(503);
    await expect(response?.json()).resolves.toMatchObject({
      error: { code: "internal-error", message: "Proof DNS operation is unavailable" },
    });
  });
});

function dependencies(proofDns: ProofDnsApi | undefined): ApiHandlerDependencies {
  return {
    accessEnvironment: {
      ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
      ACCESS_POLICY_AUD: "a".repeat(32),
    },
    accessVerification: {
      verifyToken: vi.fn(() => Promise.resolve({ email: "admin@example.invalid" })),
    },
    tenantId: "tenant-a",
    reports: {} as ApiHandlerDependencies["reports"],
    ...(proofDns === undefined ? {} : { proofDns }),
  } as ApiHandlerDependencies;
}

function request(
  action: "scratch" | "teardown" | "hosted-spf-fixture-teardown",
  body: unknown,
): Request {
  return new Request(url(action), {
    method: "POST",
    headers: {
      "cf-access-jwt-assertion": "verified-by-test-double",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

function url(action: "scratch" | "teardown" | "hosted-spf-fixture-teardown"): string {
  return `https://dashboard.example.invalid/api/v1/proof-dns/${action}`;
}
