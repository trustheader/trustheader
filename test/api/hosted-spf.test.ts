import { describe, expect, it, vi } from "vitest";

import { handle } from "../../src/api/modules/hosted-spf";
import {
  HostedSpfPublicationError,
  type HostedSpfService,
} from "../../src/features/hosted-spf/service";
import type { ApiHandlerDependencies } from "../../src/api/contract";

const accessEnvironment = {
  ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
  ACCESS_POLICY_AUD: "a".repeat(32),
};

describe("hosted SPF API", () => {
  it("binds publication to the authenticated tenant and identity", async () => {
    const publish = vi.fn(() => Promise.resolve(view()));
    const response = await handle(
      request("PUT", validBody()),
      dependencies({ publish } as unknown as HostedSpfService),
    );

    expect(response?.status).toBe(200);
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: "tenant-a",
        policyDomain: "example.invalid",
        operationId: "01J6Y2R7N9Q4B8C3D5F6G7H8JK",
        actor: "operator@example.invalid",
      }),
    );
  });

  it("requests automatic resolution without accepting caller-supplied ranges", async () => {
    const publish = vi.fn(async () => view());
    const preview = vi.fn(async () => ({
      policyDomain: "example.invalid",
      targetName: "h-0123456789abcdef01234567._spf.reports.example.invalid",
      txtValue: "v=spf1 ip4:8.8.8.0/24 -all",
      parentSpfBefore: "v=spf1 -all",
      parentSpfAfter: "v=spf1 include:h-0123456789abcdef01234567._spf.reports.example.invalid -all",
      sourceCidrs: ["8.8.8.0/24"],
      sourceCount: 1,
      packedLength: 27,
      ttl: 300 as const,
      lookupCountBefore: 0,
      lookupCountAfter: 1,
      voidLookupCount: 0,
      currentTxtValue: null,
      txtChanged: true,
      proposalDigest: "a".repeat(64),
    }));
    const context = dependencies({ publish, preview } as unknown as HostedSpfService);
    const previewResponse = await handle(
      request("PUT", { automatic: true, preview: true }),
      context,
    );
    expect(previewResponse?.status).toBe(200);
    await expect(previewResponse?.json()).resolves.toMatchObject({
      status: "ok",
      data: {
        preview: {
          policyDomain: "example.invalid",
          txtValue: "v=spf1 ip4:8.8.8.0/24 -all",
        },
      },
    });
    expect(preview).toHaveBeenCalledWith({
      tenantId: "tenant-a",
      policyDomain: "example.invalid",
      automatic: true,
    });
    expect(publish).not.toHaveBeenCalled();
    expect(
      (
        await handle(
          request("PUT", {
            operationId: validBody().operationId,
            automatic: true,
            expectedProposalDigest: "a".repeat(64),
          }),
          context,
        )
      )?.status,
    ).toBe(200);
    expect(
      (await handle(request("PUT", { ...validBody(), automatic: true }), context))?.status,
    ).toBe(400);
    expect((await handle(request("PUT", { ...validBody(), preview: true }), context))?.status).toBe(
      400,
    );
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({
        automatic: true,
        expectedProposalDigest: "a".repeat(64),
      }),
    );
  });
  it("rejects malformed and oversized bodies before publication", async () => {
    const publish = vi.fn();
    const context = dependencies({ publish } as unknown as HostedSpfService);
    const malformed = await handle(request("PUT", { ...validBody(), graphNodes: [{}] }), context);
    const oversized = await handle(
      new Request(url(), {
        method: "PUT",
        headers: headers({ "content-type": "application/json" }),
        body: JSON.stringify({ ...validBody(), parentSpfRecords: ["x".repeat(70_000)] }),
      }),
      context,
    );

    expect(malformed?.status).toBe(400);
    expect(oversized?.status).toBe(400);
    expect(publish).not.toHaveBeenCalled();
  });

  it("keeps conflict, unavailable, and absent states distinct", async () => {
    const conflict = await handle(
      request("PUT", validBody()),
      dependencies({
        publish: vi.fn(() => Promise.reject(new HostedSpfPublicationError("stale-current"))),
      } as unknown as HostedSpfService),
    );
    const unavailable = await handle(
      request("PUT", validBody()),
      dependencies({
        publish: vi.fn(() => Promise.reject(new HostedSpfPublicationError("unavailable"))),
      } as unknown as HostedSpfService),
    );
    const readBackUnavailable = await handle(
      request("PUT", validBody()),
      dependencies({
        publish: vi.fn(() =>
          Promise.reject(new HostedSpfPublicationError("read-back-unavailable")),
        ),
      } as unknown as HostedSpfService),
    );
    const absent = await handle(
      request("GET"),
      dependencies({ load: vi.fn(() => Promise.resolve(null)) } as unknown as HostedSpfService),
    );

    expect(conflict?.status).toBe(409);
    expect(unavailable?.status).toBe(503);
    expect(readBackUnavailable?.status).toBe(503);
    await expect(absent?.json()).resolves.toMatchObject({ data: { state: "absent" } });
  });

  it("authenticates before service access and stages exit without caller-selected DNS data", async () => {
    const stageExit = vi.fn(() =>
      Promise.resolve({ portableRecord: "v=spf1 -all", cleanupAfter: "2026-09-25T00:00:00.000Z" }),
    );
    const service = { stageExit } as unknown as HostedSpfService;
    const unauthenticated = await handle(
      new Request(url(), { method: "DELETE" }),
      dependencies(service),
    );
    const staged = await handle(request("DELETE"), dependencies(service));

    expect(unauthenticated?.status).toBe(401);
    expect(staged?.status).toBe(200);
    expect(stageExit).toHaveBeenCalledWith(
      "tenant-a",
      "example.invalid",
      "operator@example.invalid",
    );
  });

  it("fails closed when Access has no stable operator identity", async () => {
    const load = vi.fn();
    const context = {
      ...dependencies({ load } as unknown as HostedSpfService),
      accessVerification: {
        verifyToken: vi.fn(() => Promise.resolve({ sub: "opaque-subject" })),
      },
    } as ApiHandlerDependencies;

    const response = await handle(request("GET"), context);

    expect(response?.status).toBe(403);
    expect(load).not.toHaveBeenCalled();
  });
});

function dependencies(hostedSpf: HostedSpfService): ApiHandlerDependencies {
  return {
    accessEnvironment,
    accessVerification: {
      verifyToken: vi.fn(() => Promise.resolve({ email: "operator@example.invalid" })),
    },
    tenantId: "tenant-a",
    reports: {} as ApiHandlerDependencies["reports"],
    hostedSpf,
  } as ApiHandlerDependencies;
}

function request(method: string, body?: unknown): Request {
  return new Request(url(), {
    method,
    headers: headers(body === undefined ? {} : { "content-type": "application/json" }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function headers(extra: Record<string, string> = {}): HeadersInit {
  return { "cf-access-jwt-assertion": "verified-by-test-double", ...extra };
}

function url(): string {
  return "https://dashboard.example.invalid/api/v1/domains/example.invalid/hosted-spf";
}

function validBody() {
  return {
    operationId: "01J6Y2R7N9Q4B8C3D5F6G7H8JK",
    sourceCidrs: ["8.8.8.0/24"],
    parentSpfRecords: ["v=spf1 -all"],
    graphNodes: [{ domain: "example.invalid", records: ["v=spf1 -all"] }],
  };
}

function view() {
  return {
    policyDomain: "example.invalid",
    targetName: "h-0123456789abcdef01234567._spf.reports.example.invalid",
    status: "active" as const,
    failureCode: null,
    activeRevisionId: "01J6Y2R7N9Q4B8C3D5F6G7H8JK",
    txtValue: "v=spf1 ip4:8.8.8.0/24 -all",
    parentSpfAfter: "v=spf1 include:h-0123456789abcdef01234567._spf.reports.example.invalid -all",
    lastVerifiedAt: "2026-08-26T00:00:00.000Z",
  };
}
