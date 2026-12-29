import { describe, expect, it, vi } from "vitest";

import type { ApiHandlerDependencies } from "../../src/api/contract";
import type { AuthenticatedApiRateLimiterNamespace } from "../../src/api/rate-limit";
import { routeApiV1Request } from "../../src/api/routes";
import { attachAccessAuthorization } from "../../src/security/roles";
import { handleAppRequest } from "../../src/workers/app";

const accessEnvironment = {
  ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
  ACCESS_POLICY_AUD: "a".repeat(32),
  ACCESS_ADMIN_IDENTITIES: "admin@example.invalid",
};

const DASHBOARD_ORIGIN = "https://dashboard.example.invalid";

function adminIdentity(
  claims: Record<string, unknown> = { email: "admin@example.invalid", sub: "user-1" },
) {
  return attachAccessAuthorization(claims, {
    identityKey:
      typeof claims.email === "string"
        ? claims.email
        : typeof claims.common_name === "string"
          ? claims.common_name
          : "admin@example.invalid",
    role: "admin",
    source: "configured-admin",
    bootstrapOpen: false,
  });
}

function createDependencies(options?: { readonly identityClaims?: Record<string, unknown> }) {
  const enqueueSubject = vi.fn(() => Promise.resolve({ state: "queued" as const }));
  const updateRule = vi.fn(() => Promise.resolve({ id: 1, enabled: true }));
  const setRole = vi.fn(() => Promise.resolve(true));
  const removeRole = vi.fn(() => Promise.resolve(true));
  const listReports = vi.fn(() => Promise.resolve([]));
  const auditAppend = vi.fn(() => Promise.resolve());
  const identity = adminIdentity(options?.identityClaims);

  const dependencies = {
    accessEnvironment,
    accessVerification: {
      verifyToken: vi.fn(() => Promise.resolve(identity)),
    },
    tenantId: "tenant-a",
    reports: {
      listReports,
      findReport: vi.fn(() => Promise.resolve(null)),
    },
    coordinator: { enqueueSubject },
    alerts: { updateRule },
    roles: {
      lookup: vi.fn(() => Promise.resolve({ role: "operator", assignmentCount: 1 })),
      list: vi.fn(() =>
        Promise.resolve([
          {
            identityKey: "operator@example.invalid",
            role: "operator" as const,
            updatedAt: "2026-01-01T00:00:00.000Z",
            updatedBy: "admin@example.invalid",
          },
        ]),
      ),
      set: setRole,
      remove: removeRole,
    },
    audit: {
      append: auditAppend,
      list: vi.fn(() => Promise.resolve({ events: [], nextCursor: null })),
    },
  } as unknown as ApiHandlerDependencies;

  return {
    dependencies,
    enqueueSubject,
    updateRule,
    setRole,
    removeRole,
    listReports,
    auditAppend,
  };
}

function postAssessmentRequest(
  extraHeaders: Record<string, string> = {},
  origin = DASHBOARD_ORIGIN,
): Request {
  return new Request(`${origin}/api/v1/assessments`, {
    method: "POST",
    headers: {
      "cf-access-jwt-assertion": "verified-by-test-double",
      "content-type": "application/json",
      ...extraHeaders,
    },
    body: JSON.stringify({ policyDomain: "example.invalid" }),
  });
}

function allowRateLimiter(): AuthenticatedApiRateLimiterNamespace {
  return {
    getByName: vi.fn(() => ({
      admit: vi.fn(() => Promise.resolve({ admitted: true, retryAfterSeconds: 0 })),
    })),
  };
}

describe("API v1 shared request-origin guard", () => {
  it.each([
    ["Sec-Fetch-Site: cross-site without Origin", { "sec-fetch-site": "cross-site" }],
    [
      "Sec-Fetch-Site: cross-site even with matching Origin",
      { "sec-fetch-site": "cross-site", origin: DASHBOARD_ORIGIN },
    ],
    [
      "Sec-Fetch-Site: cross-site with mismatched Origin",
      { "sec-fetch-site": "cross-site", origin: "https://other.example.invalid" },
    ],
    ["Sec-Fetch-Site: same-site", { "sec-fetch-site": "same-site" }],
    ["Sec-Fetch-Site: none", { "sec-fetch-site": "none" }],
    ["blank Sec-Fetch-Site", { "sec-fetch-site": "" }],
    ["multi-value Sec-Fetch-Site", { "sec-fetch-site": "same-origin, cross-site" }],
    ["mismatched Origin without Sec-Fetch-Site", { origin: "https://other.example.invalid" }],
    [
      "mismatched Origin with Sec-Fetch-Site: same-origin",
      { origin: "https://other.example.invalid", "sec-fetch-site": "same-origin" },
    ],
    ["opaque null Origin", { origin: "null" }],
    ["scheme mismatch Origin", { origin: "http://dashboard.example.invalid" }],
    ["port mismatch Origin", { origin: "https://dashboard.example.invalid:8443" }],
    ["subdomain mismatch Origin", { origin: "https://sub.dashboard.example.invalid" }],
    ["Origin with trailing slash", { origin: `${DASHBOARD_ORIGIN}/` }],
    ["Origin with path", { origin: `${DASHBOARD_ORIGIN}/api/v1/assessments` }],
    ["Origin with userinfo", { origin: "https://user@dashboard.example.invalid" }],
    ["blank Origin", { origin: "" }],
    [
      "comma-separated Origin list",
      { origin: `${DASHBOARD_ORIGIN}, https://other.example.invalid` },
    ],
  ])("rejects POST mutation with %s", async (_label, headers) => {
    const fixture = createDependencies();

    const response = await routeApiV1Request(postAssessmentRequest(headers), fixture.dependencies);

    expect(response.status).toBe(403);
    expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      apiVersion: "v1",
      status: "error",
      error: {
        code: "access-denied",
        message: "Request origin is not permitted",
      },
    });
    expect(fixture.enqueueSubject).not.toHaveBeenCalled();
    expect(fixture.auditAppend).toHaveBeenCalledWith(
      "tenant-a",
      expect.objectContaining({
        actor: "admin@example.invalid",
        method: "POST",
        routePath: "/api/v1/assessments",
        outcome: 403,
      }),
    );
  });

  it("rejects cross-site PUT, PATCH, DELETE, and unmatched state-changing routes", async () => {
    const fixture = createDependencies();

    const putResponse = await routeApiV1Request(
      new Request(`${DASHBOARD_ORIGIN}/api/v1/roles/operator%40example.invalid`, {
        method: "PUT",
        headers: {
          "cf-access-jwt-assertion": "verified-by-test-double",
          "content-type": "application/json",
          origin: "https://other.example.invalid",
          "sec-fetch-site": "cross-site",
        },
        body: JSON.stringify({ role: "operator" }),
      }),
      fixture.dependencies,
    );
    expect(putResponse.status).toBe(403);
    expect(fixture.setRole).not.toHaveBeenCalled();

    const patchResponse = await routeApiV1Request(
      new Request(`${DASHBOARD_ORIGIN}/api/v1/alerts/rules/1`, {
        method: "PATCH",
        headers: {
          "cf-access-jwt-assertion": "verified-by-test-double",
          "content-type": "application/json",
          origin: "https://other.example.invalid",
        },
        body: JSON.stringify({ enabled: true }),
      }),
      fixture.dependencies,
    );
    expect(patchResponse.status).toBe(403);
    expect(fixture.updateRule).not.toHaveBeenCalled();

    const deleteResponse = await routeApiV1Request(
      new Request(`${DASHBOARD_ORIGIN}/api/v1/roles/operator%40example.invalid`, {
        method: "DELETE",
        headers: {
          "cf-access-jwt-assertion": "verified-by-test-double",
          "sec-fetch-site": "cross-site",
        },
      }),
      fixture.dependencies,
    );
    expect(deleteResponse.status).toBe(403);
    expect(fixture.removeRole).not.toHaveBeenCalled();

    const unmatchedResponse = await routeApiV1Request(
      new Request(`${DASHBOARD_ORIGIN}/api/v1/unmatched-route`, {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": "verified-by-test-double",
          "sec-fetch-site": "cross-site",
        },
      }),
      fixture.dependencies,
    );
    expect(unmatchedResponse.status).toBe(403);
  });

  it("rejects cookie-authenticated human browser mutations missing both Origin and Sec-Fetch-Site", async () => {
    const fixture = createDependencies({
      identityClaims: { email: "admin@example.invalid", sub: "user-1" },
    });

    const response = await routeApiV1Request(
      postAssessmentRequest({ cookie: "CF_Authorization=session-jwt" }),
      fixture.dependencies,
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      apiVersion: "v1",
      status: "error",
      error: { code: "access-denied" },
    });
    expect(fixture.enqueueSubject).not.toHaveBeenCalled();
  });

  it.each([
    { caller: "a request with a proxy cookie", cookie: "proxy_session=fixture", status: 403 },
    { caller: "a cookie-free bearer request", cookie: null, status: 202 },
  ])("applies the generic OIDC request-origin policy to $caller", async ({ cookie, status }) => {
    const fixture = createDependencies({
      identityClaims: { email: "admin@example.invalid", email_verified: true, sub: "user-1" },
    });
    const headers = new Headers({
      authorization: "Bearer verified-by-test-double",
      "content-type": "application/json",
    });
    if (cookie !== null) headers.set("cookie", cookie);
    const request = new Request(`${DASHBOARD_ORIGIN}/api/v1/assessments`, {
      method: "POST",
      headers,
      body: JSON.stringify({ policyDomain: "example.invalid" }),
    });

    const response = await routeApiV1Request(request, {
      ...fixture.dependencies,
      accessEnvironment: {
        OIDC_ISSUER: "https://idp.example.com",
        OIDC_AUDIENCE: "trustheader-fixture",
        OIDC_JWKS_URI: "https://idp.example.com/jwks",
        ACCESS_ADMIN_IDENTITIES: "admin@example.invalid",
      },
    });

    expect(response.status).toBe(status);
    expect(fixture.enqueueSubject).toHaveBeenCalledTimes(status === 202 ? 1 : 0);
  });

  it.each([
    [
      "matching Origin and Sec-Fetch-Site: same-origin with browser cookie",
      {
        origin: DASHBOARD_ORIGIN,
        "sec-fetch-site": "same-origin",
        cookie: "CF_Authorization=session-jwt",
      },
      DASHBOARD_ORIGIN,
    ],
    [
      "matching Origin without Sec-Fetch-Site",
      {
        origin: DASHBOARD_ORIGIN,
        cookie: "CF_Authorization=session-jwt",
      },
      DASHBOARD_ORIGIN,
    ],
    [
      "Sec-Fetch-Site: same-origin without Origin",
      {
        "sec-fetch-site": "same-origin",
        cookie: "CF_Authorization=session-jwt",
      },
      DASHBOARD_ORIGIN,
    ],
    [
      "case-insensitive Origin with default port",
      {
        origin: "HTTPS://DASHBOARD.EXAMPLE.INVALID:443",
        "sec-fetch-site": "Same-Origin",
      },
      DASHBOARD_ORIGIN,
    ],
    [
      "loopback local origin matching request origin",
      {
        origin: "http://127.0.0.1:8787",
        "sec-fetch-site": "same-origin",
      },
      "http://127.0.0.1:8787",
    ],
  ])("allows same-origin browser POST with %s", async (_label, headers, origin) => {
    const fixture = createDependencies();

    const response = await routeApiV1Request(
      postAssessmentRequest(headers, origin),
      fixture.dependencies,
    );

    expect(response.status).toBe(202);
    expect(fixture.enqueueSubject).toHaveBeenCalledOnce();
  });

  it("allows same-origin PUT, PATCH, and DELETE browser requests", async () => {
    const fixture = createDependencies();

    const putResponse = await routeApiV1Request(
      new Request(`${DASHBOARD_ORIGIN}/api/v1/roles/operator%40example.invalid`, {
        method: "PUT",
        headers: {
          "cf-access-jwt-assertion": "verified-by-test-double",
          "content-type": "application/json",
          origin: DASHBOARD_ORIGIN,
          "sec-fetch-site": "same-origin",
          cookie: "CF_Authorization=session-jwt",
        },
        body: JSON.stringify({ role: "operator" }),
      }),
      fixture.dependencies,
    );
    expect(putResponse.status).toBe(200);
    expect(fixture.setRole).toHaveBeenCalledOnce();

    const patchResponse = await routeApiV1Request(
      new Request(`${DASHBOARD_ORIGIN}/api/v1/alerts/rules/1`, {
        method: "PATCH",
        headers: {
          "cf-access-jwt-assertion": "verified-by-test-double",
          "content-type": "application/json",
          origin: DASHBOARD_ORIGIN,
          "sec-fetch-site": "same-origin",
          cookie: "CF_Authorization=session-jwt",
        },
        body: JSON.stringify({ enabled: true }),
      }),
      fixture.dependencies,
    );
    expect(patchResponse.status).toBe(200);
    expect(fixture.updateRule).toHaveBeenCalledOnce();

    const deleteResponse = await routeApiV1Request(
      new Request(`${DASHBOARD_ORIGIN}/api/v1/roles/operator%40example.invalid`, {
        method: "DELETE",
        headers: {
          "cf-access-jwt-assertion": "verified-by-test-double",
          origin: DASHBOARD_ORIGIN,
          "sec-fetch-site": "same-origin",
          cookie: "CF_Authorization=session-jwt",
        },
      }),
      fixture.dependencies,
    );
    expect(deleteResponse.status).toBe(200);
    expect(fixture.removeRole).toHaveBeenCalledOnce();
  });

  it("allows authorised non-browser callers that omit Origin and Sec-Fetch-Site", async () => {
    const serviceFixture = createDependencies({
      identityClaims: { common_name: "automation-client", sub: "" },
    });
    const serviceResponse = await routeApiV1Request(
      postAssessmentRequest({
        "cf-access-client-id": "fixture-client-id",
        "cf-access-client-secret": "fixture-client-secret",
      }),
      serviceFixture.dependencies,
    );
    expect(serviceResponse.status).toBe(202);
    expect(serviceFixture.enqueueSubject).toHaveBeenCalledOnce();

    const reusedCookieServiceFixture = createDependencies({
      identityClaims: { common_name: "automation-client", sub: "" },
    });
    const reusedCookieServiceResponse = await routeApiV1Request(
      postAssessmentRequest({
        "cf-access-client-id": "fixture-client-id",
        "cf-access-client-secret": "fixture-client-secret",
        cookie: "CF_Authorization=service-session-jwt",
      }),
      reusedCookieServiceFixture.dependencies,
    );
    expect(reusedCookieServiceResponse.status).toBe(202);
    expect(reusedCookieServiceFixture.enqueueSubject).toHaveBeenCalledOnce();

    const directApiFixture = createDependencies();
    const directApiResponse = await routeApiV1Request(
      postAssessmentRequest(),
      directApiFixture.dependencies,
    );
    expect(directApiResponse.status).toBe(202);
    expect(directApiFixture.enqueueSubject).toHaveBeenCalledOnce();

    const accessFixture = createDependencies();
    const accessResponse = await routeApiV1Request(
      postAssessmentRequest({ cookie: "preferences=fixture" }),
      accessFixture.dependencies,
    );
    expect(accessResponse.status).toBe(202);
    expect(accessFixture.enqueueSubject).toHaveBeenCalledOnce();
  });

  it("does not block safe GET requests with cross-site headers", async () => {
    const fixture = createDependencies();

    const response = await routeApiV1Request(
      new Request(`${DASHBOARD_ORIGIN}/api/v1/reports?policyDomain=example.invalid`, {
        method: "GET",
        headers: {
          "cf-access-jwt-assertion": "verified-by-test-double",
          origin: "https://other.example.invalid",
          "sec-fetch-site": "cross-site",
        },
      }),
      fixture.dependencies,
    );

    expect(response.status).toBe(200);
    expect(fixture.listReports).toHaveBeenCalledOnce();
  });

  it("enforces the origin guard through handleAppRequest while preserving 401 for unauthenticated requests", async () => {
    const enqueueSubject = vi.fn(() => Promise.resolve({ state: "queued" as const }));
    const env = {
      ACCESS_TEAM_DOMAIN: accessEnvironment.ACCESS_TEAM_DOMAIN,
      ACCESS_POLICY_AUD: accessEnvironment.ACCESS_POLICY_AUD,
      ACCESS_ADMIN_IDENTITIES: accessEnvironment.ACCESS_ADMIN_IDENTITIES,
      DEFAULT_TENANT_ID: "tenant-a",
      DB: {
        prepare: vi.fn(() => ({
          bind: vi.fn(() => ({
            first: vi.fn(() => Promise.resolve(null)),
            all: vi.fn(() => Promise.resolve({ results: [] })),
            run: vi.fn(() => Promise.resolve({ meta: { changes: 1 } })),
          })),
        })),
      },
      AUTHENTICATED_API_RATE_LIMITER: allowRateLimiter(),
      TENANT_COORDINATOR: {
        getByName: vi.fn(() => ({ enqueueSubject })),
      },
    } as unknown as Parameters<typeof handleAppRequest>[1];

    const unauthenticated = await handleAppRequest(
      new Request(`${DASHBOARD_ORIGIN}/api/v1/assessments`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://other.example.invalid",
          "sec-fetch-site": "cross-site",
        },
        body: JSON.stringify({ policyDomain: "example.invalid" }),
      }),
      env,
    );
    expect(unauthenticated.status).toBe(401);
    await expect(unauthenticated.json()).resolves.toMatchObject({
      error: { code: "authentication-required" },
    });

    const crossSite = await handleAppRequest(
      postAssessmentRequest({
        origin: "https://other.example.invalid",
        "sec-fetch-site": "cross-site",
        cookie: "CF_Authorization=session-jwt",
      }),
      env,
      { verifyToken: () => Promise.resolve(adminIdentity()) },
    );
    expect(crossSite.status).toBe(403);
    expect(crossSite.headers.get("x-correlation-id")).toBeTruthy();
    await expect(crossSite.json()).resolves.toEqual({
      apiVersion: "v1",
      status: "error",
      error: {
        code: "access-denied",
        message: "Request origin is not permitted",
      },
    });
    expect(enqueueSubject).not.toHaveBeenCalled();

    const sameOrigin = await handleAppRequest(
      postAssessmentRequest({
        origin: DASHBOARD_ORIGIN,
        "sec-fetch-site": "same-origin",
        cookie: "CF_Authorization=session-jwt",
      }),
      env,
      { verifyToken: () => Promise.resolve(adminIdentity()) },
    );
    expect(sameOrigin.status).toBe(202);
    expect(enqueueSubject).toHaveBeenCalledOnce();
  });
});
