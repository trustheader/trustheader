import { describe, expect, it, vi } from "vitest";

import { handle } from "../../src/api/modules/inbound-capture-disposition";
import type {
  InboundCaptureDispositionResult,
  InboundCaptureDispositionStore,
} from "../../src/features/inbound/capture-disposition";
import { attachAccessAuthorization } from "../../src/security/roles";

const accessEnvironment = {
  ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
  ACCESS_POLICY_AUD: "a".repeat(32),
};

describe("inbound capture disposition API", () => {
  it.each(["admin", "operator"] as const)(
    "allows %s to read and dispose only the authenticated tenant's latest expired window",
    async (role) => {
      const captureDisposition = store();

      const read = await handle(request("GET"), dependencies(role, captureDisposition));
      const disposed = await handle(request("POST"), dependencies(role, captureDisposition));

      expect(read?.status).toBe(200);
      expect(disposed?.status).toBe(200);
      expect(captureDisposition.get).toHaveBeenCalledWith(
        "tenant-a",
        new Date("2026-09-08T12:16:00.000Z"),
      );
      expect(captureDisposition.dispose).toHaveBeenCalledWith({
        tenantId: "tenant-a",
        now: new Date("2026-09-08T12:16:00.000Z"),
      });
      await expect(disposed?.json()).resolves.toEqual({
        apiVersion: "v1",
        status: "ok",
        data: {
          disposition: {
            disposedAt: "2026-09-08T12:15:00.000Z",
            beforeCount: 2,
            deletedCount: 2,
            afterCount: 0,
          },
        },
      });
    },
  );

  it.each(["viewer", "unresolved"] as const)(
    "fails closed for %s before consulting the tenant's disposition",
    async (role) => {
      const captureDisposition = store();

      const response = await handle(request("POST"), dependencies(role, captureDisposition));

      expect(response?.status).toBe(403);
      expect(captureDisposition.get).not.toHaveBeenCalled();
      expect(captureDisposition.dispose).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["GET", "?tenantId=tenant-b", undefined],
    ["POST", "?before=1", undefined],
    ["POST", "", {}],
  ] as const)("rejects input on %s", async (method, search, body) => {
    const captureDisposition = store();

    const response = await handle(
      request(method, search, body),
      dependencies("operator", captureDisposition),
    );

    expect(response?.status).toBe(400);
    expect(captureDisposition.get).not.toHaveBeenCalled();
    expect(captureDisposition.dispose).not.toHaveBeenCalled();
  });

  it("refuses disposal while a newer active window exists", async () => {
    const captureDisposition = store({ state: "active" });

    const response = await handle(request("POST"), dependencies("operator", captureDisposition));

    expect(response?.status).toBe(409);
    await expect(response?.json()).resolves.toMatchObject({
      status: "error",
      error: { code: "invalid-request", message: "Capture window is still active" },
    });
  });

  it("returns not found when the tenant has no expired window", async () => {
    const captureDisposition = store({ state: "missing" });

    const response = await handle(request("POST"), dependencies("operator", captureDisposition));

    expect(response?.status).toBe(404);
  });

  it("refuses an over-cap cohort without calling a different tenant or window", async () => {
    const captureDisposition = store({ state: "cohort-too-large" });

    const response = await handle(request("POST"), dependencies("operator", captureDisposition));

    expect(response?.status).toBe(409);
    expect(captureDisposition.dispose).toHaveBeenCalledWith({
      tenantId: "tenant-a",
      now: new Date("2026-09-08T12:16:00.000Z"),
    });
  });

  it("returns a durable null disposition without exposing activation or capture content", async () => {
    const captureDisposition = store();
    captureDisposition.get = vi.fn(async () => null);

    const response = await handle(request("GET"), dependencies("operator", captureDisposition));

    await expect(response?.json()).resolves.toEqual({
      apiVersion: "v1",
      status: "ok",
      data: { disposition: null },
    });
  });
});

function request(method: string, search = "", body?: unknown): Request {
  const serialized = body === undefined ? undefined : JSON.stringify(body);
  return new Request(
    `https://dashboard.example.invalid/api/v1/inbound/capture-disposition${search}`,
    {
      method,
      headers: {
        "cf-access-jwt-assertion": "verified-by-test-double",
        ...(serialized === undefined
          ? {}
          : { "content-type": "application/json", "content-length": String(serialized.length) }),
      },
      ...(serialized === undefined ? {} : { body: serialized }),
    },
  );
}

function dependencies(
  role: "admin" | "operator" | "viewer" | "unresolved",
  captureDisposition: InboundCaptureDispositionStore,
) {
  return {
    accessEnvironment,
    accessVerification: {
      verifyToken: vi.fn(async () => {
        if (role === "unresolved") return { email: "unresolved@example.invalid" };
        return attachAccessAuthorization(
          { email: `${role}@example.invalid` },
          {
            identityKey: `${role}@example.invalid`,
            role,
            source: "identity-role",
            bootstrapOpen: false,
          },
        );
      }),
    },
    tenantId: "tenant-a",
    reports: {},
    captureDisposition,
    now: () => new Date("2026-09-08T12:16:00.000Z"),
  } as never;
}

function store(
  result: InboundCaptureDispositionResult = {
    state: "disposed",
    disposition: {
      disposedAt: "2026-09-08T12:15:00.000Z",
      beforeCount: 2,
      deletedCount: 2,
      afterCount: 0,
    },
  },
): InboundCaptureDispositionStore {
  return {
    get: vi.fn(async () => (result.state === "disposed" ? result.disposition : null)),
    dispose: vi.fn(async () => result),
  };
}
