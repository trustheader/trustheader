import { describe, expect, it, vi } from "vitest";
import type { AuthenticatedApiRateLimiterNamespace } from "../../src/api/rate-limit";
import { handleAppRequest } from "../../src/workers/app";

const issuer = "https://example-team.cloudflareaccess.com";
const audience = "a".repeat(32);

function allowRateLimiter(): AuthenticatedApiRateLimiterNamespace {
  return {
    getByName: vi.fn(() => ({
      admit: vi.fn(() => Promise.resolve({ admitted: true, retryAfterSeconds: 0 })),
    })),
  };
}

function roleOnlyDatabase(role: "admin" | "operator" | "viewer" | null, assignmentCount = 1) {
  const queries: string[] = [];
  const prepare = vi.fn((sql: string) => {
    queries.push(sql);
    if (!sql.includes("FROM identity_role")) {
      throw new Error(`Unexpected non-role query executed by viewer endpoint: ${sql}`);
    }
    return {
      bind() {
        return this;
      },
      first: async () => ({ role, assignment_count: assignmentCount }),
      all: async () => ({ results: [] }),
      run: async () => ({ success: true, meta: { changes: 0 } }),
    };
  });
  return { db: { prepare } as unknown as D1Database, queries };
}

function authenticatedRequest(path: string, method = "GET", body?: string): Request {
  return new Request(`https://dashboard.example.invalid${path}`, {
    method,
    headers: {
      "cf-access-jwt-assertion": "verified-by-test-double",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body }),
  });
}

function verifyEmail(email: string) {
  return {
    verifyToken: vi.fn(async () => ({
      aud: audience,
      iss: issuer,
      exp: Math.floor(Date.now() / 1000) + 60,
      sub: "user-1",
      email,
    })),
  };
}

describe("viewer identity API", () => {
  it("requires an authenticated Access request before touching role storage", async () => {
    const { db, queries } = roleOnlyDatabase("operator");
    const response = await handleAppRequest(
      new Request("https://dashboard.example.invalid/api/v1/viewer"),
      {
        ACCESS_TEAM_DOMAIN: issuer,
        ACCESS_POLICY_AUD: audience,
        DEFAULT_TENANT_ID: "tenant-a",
        DB: db,
        AUTHENTICATED_API_RATE_LIMITER: allowRateLimiter(),
      },
    );

    expect(response.status).toBe(401);
    expect(queries).toHaveLength(0);
  });

  it("returns verified caller identity and role with no-store caching and without overview queries", async () => {
    const { db, queries } = roleOnlyDatabase("operator");
    const response = await handleAppRequest(
      authenticatedRequest("/api/v1/viewer"),
      {
        ACCESS_TEAM_DOMAIN: issuer,
        ACCESS_POLICY_AUD: audience,
        ACCESS_ADMIN_IDENTITIES: "admin@example.invalid",
        DEFAULT_TENANT_ID: "tenant-a",
        DB: db,
        AUTHENTICATED_API_RATE_LIMITER: allowRateLimiter(),
      },
      verifyEmail("operator@example.invalid"),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      apiVersion: "v1",
      status: "ok",
      data: {
        viewer: {
          identity: "operator@example.invalid",
          role: "operator",
        },
      },
    });
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain("FROM identity_role");
  });

  it("resolves configured admins without querying role storage and defaults unknown users to viewer", async () => {
    const adminDb = roleOnlyDatabase("viewer");
    const adminResponse = await handleAppRequest(
      authenticatedRequest("/api/v1/viewer"),
      {
        ACCESS_TEAM_DOMAIN: issuer,
        ACCESS_POLICY_AUD: audience,
        ACCESS_ADMIN_IDENTITIES: "admin@example.invalid",
        DEFAULT_TENANT_ID: "tenant-a",
        DB: adminDb.db,
        AUTHENTICATED_API_RATE_LIMITER: allowRateLimiter(),
      },
      verifyEmail("admin@example.invalid"),
    );

    expect(adminResponse.status).toBe(200);
    await expect(adminResponse.json()).resolves.toEqual({
      apiVersion: "v1",
      status: "ok",
      data: {
        viewer: {
          identity: "admin@example.invalid",
          role: "admin",
        },
      },
    });
    expect(adminDb.queries).toHaveLength(0);

    const viewerDb = roleOnlyDatabase(null, 1);
    const viewerResponse = await handleAppRequest(
      authenticatedRequest("/api/v1/viewer"),
      {
        ACCESS_TEAM_DOMAIN: issuer,
        ACCESS_POLICY_AUD: audience,
        ACCESS_ADMIN_IDENTITIES: "admin@example.invalid",
        DEFAULT_TENANT_ID: "tenant-a",
        DB: viewerDb.db,
        AUTHENTICATED_API_RATE_LIMITER: allowRateLimiter(),
      },
      verifyEmail("reader@example.invalid"),
    );

    expect(viewerResponse.status).toBe(200);
    await expect(viewerResponse.json()).resolves.toEqual({
      apiVersion: "v1",
      status: "ok",
      data: {
        viewer: {
          identity: "reader@example.invalid",
          role: "viewer",
        },
      },
    });
  });

  it("rejects non-GET methods, query parameters, and request bodies", async () => {
    const { db } = roleOnlyDatabase("admin");
    const env = {
      ACCESS_TEAM_DOMAIN: issuer,
      ACCESS_POLICY_AUD: audience,
      ACCESS_ADMIN_IDENTITIES: "admin@example.invalid",
      DEFAULT_TENANT_ID: "tenant-a",
      DB: db,
      AUTHENTICATED_API_RATE_LIMITER: allowRateLimiter(),
    };
    const verification = verifyEmail("admin@example.invalid");

    const postResponse = await handleAppRequest(
      authenticatedRequest("/api/v1/viewer", "POST"),
      env,
      verification,
    );
    expect(postResponse.status).toBe(405);

    const queryResponse = await handleAppRequest(
      authenticatedRequest("/api/v1/viewer?extra=true"),
      env,
      verification,
    );
    expect(queryResponse.status).toBe(400);

    const bodyResponse = await handleAppRequest(
      authenticatedRequest("/api/v1/viewer", "GET", '{"ignored":true}'),
      env,
      verification,
    );
    expect(bodyResponse.status).toBe(400);
  });
});
