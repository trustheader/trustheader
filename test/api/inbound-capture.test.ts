import { describe, expect, it, vi } from "vitest";

import { handle } from "../../src/api/modules/inbound-capture";
import { routeApiV1Request } from "../../src/api/routes";
import type {
  InboundCaptureWindowOpenResult,
  InboundCaptureWindowStore,
} from "../../src/features/inbound/capture-window";
import { attachAccessAuthorization } from "../../src/security/roles";

const accessEnvironment = {
  ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
  ACCESS_POLICY_AUD: "a".repeat(32),
};

describe("inbound capture window API", () => {
  it.each(["admin", "operator"] as const)(
    "allows %s to read and open the tenant window",
    async (role) => {
      const captureWindow = store();
      const opened = await handle(
        request("POST", { durationSeconds: 60 }),
        dependencies(role, captureWindow),
      );
      const status = await handle(request("GET"), dependencies(role, captureWindow));

      expect(opened?.status).toBe(200);
      expect(captureWindow.open).toHaveBeenCalledWith({
        tenantId: "tenant-a",
        openedBy: `${role}@example.invalid`,
        durationSeconds: 60,
        now: new Date("2026-09-08T12:00:00.000Z"),
      });
      expect(status?.status).toBe(200);
      expect(captureWindow.active).toHaveBeenCalledWith(
        "tenant-a",
        new Date("2026-09-08T12:00:00.000Z"),
      );
    },
  );

  it.each(["viewer", "unresolved"] as const)(
    "fails closed for %s without consulting window state",
    async (role) => {
      const captureWindow = store();

      const response = await handle(
        request("POST", { durationSeconds: 60 }),
        dependencies(role, captureWindow),
      );

      expect(response?.status).toBe(403);
      expect(captureWindow.open).not.toHaveBeenCalled();
      expect(captureWindow.active).not.toHaveBeenCalled();
    },
  );

  it.each([
    undefined,
    {},
    { durationSeconds: 0 },
    { durationSeconds: 1.5 },
    { durationSeconds: 3601 },
    { durationSeconds: 60, tenantId: "tenant-b" },
    { durationSeconds: 60, expiresAt: "2099-01-01T00:00:00.000Z" },
  ])("rejects hostile activation input without opening a window: %j", async (body) => {
    const captureWindow = store();
    const response = await handle(request("POST", body), dependencies("operator", captureWindow));

    expect(response?.status).toBe(400);
    expect(captureWindow.open).not.toHaveBeenCalled();
  });

  it("rejects duplicate JSON keys and cancels an over-limit streamed body", async () => {
    const captureWindow = store();
    const duplicate = await handle(
      new Request("https://dashboard.example.invalid/api/v1/inbound/capture-window", {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": "verified-by-test-double",
          "content-type": "application/json",
        },
        body: '{"durationSeconds":60,"durationSeconds":60}',
      }),
      dependencies("operator", captureWindow),
    );
    const cancel = vi.fn();
    const oversized = await handle(
      streamedRequest(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(1_025));
          },
          cancel,
        }),
      ),
      dependencies("operator", captureWindow),
    );

    expect(duplicate?.status).toBe(400);
    expect(oversized?.status).toBe(400);
    expect(cancel).toHaveBeenCalledOnce();
    expect(captureWindow.open).not.toHaveBeenCalled();
  });

  it("returns a conflict without extending or replacing the stored window", async () => {
    const captureWindow = store({ state: "conflict" });
    const response = await handle(
      request("POST", { durationSeconds: 60 }),
      dependencies("operator", captureWindow),
    );

    expect(response?.status).toBe(409);
    await expect(response?.json()).resolves.toMatchObject({ data: { state: "conflict" } });
  });

  it("keeps the authoritative opening ledger when generic audit persistence is unavailable", async () => {
    const ledger: unknown[] = [];
    const captureWindow = store();
    captureWindow.open = vi.fn(async (input): Promise<InboundCaptureWindowOpenResult> => {
      ledger.push(input);
      return {
        state: "active" as const,
        openedAt: "2026-09-08T12:00:00.000Z",
        expiresAt: "2026-09-08T12:01:00.000Z",
      };
    });
    const append = vi.fn(async () => {
      throw new Error("audit store unavailable");
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const response = await routeApiV1Request(request("POST", { durationSeconds: 60 }), {
        ...(dependencies("operator", captureWindow) as object),
        audit: { append, list: vi.fn(async () => ({ events: [], nextCursor: null })) },
      } as unknown as Parameters<typeof routeApiV1Request>[1]);

      expect(response.status).toBe(200);
      expect(ledger).toHaveLength(1);
      expect(append).toHaveBeenCalledOnce();
      expect(error).toHaveBeenCalledWith(
        JSON.stringify({
          event: "audit-record-failed",
          method: "POST",
          routePath: "/api/v1/inbound/capture-window",
          outcome: 200,
        }),
      );
    } finally {
      error.mockRestore();
    }
  });
});

function request(method: string, body?: unknown): Request {
  const serialized = body === undefined ? undefined : JSON.stringify(body);
  return new Request("https://dashboard.example.invalid/api/v1/inbound/capture-window", {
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

function streamedRequest(body: ReadableStream<Uint8Array>): Request {
  return new Request("https://dashboard.example.invalid/api/v1/inbound/capture-window", {
    method: "POST",
    headers: {
      "cf-access-jwt-assertion": "verified-by-test-double",
      "content-type": "application/json",
      "transfer-encoding": "chunked",
    },
    body,
    duplex: "half",
  } as RequestInit);
}

function dependencies(
  role: "admin" | "operator" | "viewer" | "unresolved",
  captureWindow: InboundCaptureWindowStore,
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
    captureWindow,
    now: () => new Date("2026-09-08T12:00:00.000Z"),
  } as never;
}

function store(
  opened: Awaited<ReturnType<InboundCaptureWindowStore["open"]>> = {
    state: "active",
    openedAt: "2026-09-08T12:00:00.000Z",
    expiresAt: "2026-09-08T12:01:00.000Z",
  },
): InboundCaptureWindowStore {
  return {
    active: vi.fn(async () => (opened.state === "active" ? opened : null)),
    open: vi.fn(async () => opened),
    allowsPersistence: vi.fn(async () => false),
    purgeRetainedBefore: vi.fn(async () => ({ deleted: 0, deferred: false })),
  };
}
