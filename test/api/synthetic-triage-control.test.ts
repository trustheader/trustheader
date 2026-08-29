import { describe, expect, it, vi } from "vitest";

import {
  handleSyntheticTriageControlRequest,
  SYNTHETIC_TRIAGE_CONTROL_PATH,
  type SyntheticTriageControlHandlerDependencies,
} from "../../src/api/synthetic-triage-control";

const OBJECT_KEY = "raw/dmarc-aggregate/2026-08-29/01K3VTEST00000000000000000.xml";
const RESOLVED_AT = "2026-08-29T12:00:00.000Z";
const accessEnvironment = {
  ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
  ACCESS_POLICY_AUD: "a".repeat(32),
};

describe("synthetic triage control API", () => {
  it("authenticates before reading or resolving the tenant-owned key", async () => {
    const resolve = vi.fn();
    const response = await handleSyntheticTriageControlRequest(
      request({ objectKey: OBJECT_KEY }, false),
      dependencies(resolve),
    );

    expect(response.status).toBe(401);
    expect(resolve).not.toHaveBeenCalled();
  });

  it("accepts only the unique archive object key and returns both resolved rows", async () => {
    const resolve = vi.fn(() =>
      Promise.resolve({
        status: "resolved" as const,
        reason: "deployed-browser-synthetic-control" as const,
        rows: resolvedRows(),
      }),
    );
    const response = await handleSyntheticTriageControlRequest(request(), dependencies(resolve));

    expect(response.status).toBe(200);
    expect(resolve).toHaveBeenCalledWith({
      tenantId: "tenant-a",
      r2Key: OBJECT_KEY,
      resolvedAt: RESOLVED_AT,
    });
    await expect(response.json()).resolves.toMatchObject({
      status: "ok",
      data: {
        resolution: {
          status: "resolved",
          objectKey: OBJECT_KEY,
          reason: "deployed-browser-synthetic-control",
          rows: resolvedRows(),
        },
      },
    });
  });

  it("returns the same not-found envelope for absent, wrong-cardinality, and foreign keys", async () => {
    const resolve = vi.fn(() => Promise.resolve({ status: "cardinality-mismatch" as const }));
    const response = await handleSyntheticTriageControlRequest(request(), dependencies(resolve));

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({
      status: "error",
      error: { code: "resource-not-found" },
    });
  });

  it("rejects extra body keys and non-archive object keys without touching storage", async () => {
    const resolve = vi.fn();
    const malformed = await handleSyntheticTriageControlRequest(
      request({ objectKey: "not-an-archive-key" }),
      dependencies(resolve),
    );
    const expanded = await handleSyntheticTriageControlRequest(
      request({ objectKey: OBJECT_KEY, reason: "operator-choice" }),
      dependencies(resolve),
    );

    expect(malformed.status).toBe(400);
    expect(expanded.status).toBe(400);
    expect(resolve).not.toHaveBeenCalled();
  });

  it("returns the explicit matching-state idempotent result", async () => {
    const resolve = vi.fn(() =>
      Promise.resolve({
        status: "already-resolved" as const,
        reason: "deployed-browser-synthetic-control" as const,
        rows: resolvedRows(),
      }),
    );
    const response = await handleSyntheticTriageControlRequest(request(), dependencies(resolve));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      data: { resolution: { status: "already-resolved", rows: resolvedRows() } },
    });
  });
});

function request(
  body: Record<string, unknown> = { objectKey: OBJECT_KEY },
  authenticated = true,
): Request {
  return new Request(`https://dashboard.example.invalid${SYNTHETIC_TRIAGE_CONTROL_PATH}`, {
    method: "POST",
    headers: {
      ...(authenticated ? { "cf-access-jwt-assertion": "synthetic-access-token" } : {}),
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

function dependencies(
  resolve: ReturnType<typeof vi.fn>,
): SyntheticTriageControlHandlerDependencies {
  return {
    accessEnvironment,
    accessVerification: {
      verifyToken: vi.fn(() => Promise.resolve({ sub: "operator" })),
    },
    tenantId: "tenant-a",
    triageControls: { resolve },
    now: () => new Date(RESOLVED_AT),
  } as never;
}

function resolvedRows() {
  return [
    {
      kind: "processing-failure",
      attachmentIndex: 0,
      errorCode: "broken-invariant",
      status: "resolved",
      resolvedAt: RESOLVED_AT,
    },
    {
      kind: "dead-letter",
      attachmentIndex: -1,
      errorCode: "broken-invariant",
      status: "resolved",
      resolvedAt: RESOLVED_AT,
    },
  ];
}
