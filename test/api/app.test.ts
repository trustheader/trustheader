import { readFileSync } from "node:fs";
import { fileURLToPath, URL } from "node:url";

import { describe, expect, it, vi } from "vitest";
import type { AuthenticatedApiRateLimiterNamespace } from "../../src/api/rate-limit";
import { handleAppRequest, handleAppScheduled } from "../../src/workers/app";

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));

function allowRateLimiter(): AuthenticatedApiRateLimiterNamespace {
  return {
    getByName: vi.fn(() => ({
      admit: vi.fn(() => Promise.resolve({ admitted: true, retryAfterSeconds: 0 })),
    })),
  };
}

describe("application API integration", () => {
  it("keeps the retired environment-isolation proof path at authenticated 404", async () => {
    const asset = vi.fn(() => Promise.resolve(new Response("fallback", { status: 200 })));
    const issuer = "https://example-team.cloudflareaccess.com";
    const audience = "a".repeat(32);

    const response = await handleAppRequest(
      new Request("https://dashboard.example.invalid/__proof/environment-isolation", {
        headers: { "cf-access-jwt-assertion": "verified-by-test-double" },
      }),
      {
        ACCESS_TEAM_DOMAIN: issuer,
        ACCESS_POLICY_AUD: audience,
        ASSETS: { fetch: asset },
      },
      {
        verifyToken: () =>
          Promise.resolve({
            aud: audience,
            iss: issuer,
            exp: Math.floor(Date.now() / 1000) + 60,
            sub: "operator",
          }),
      },
    );

    expect(response.status).toBe(404);
    expect(asset).not.toHaveBeenCalled();
  });

  it("injects the exact demo hint into HTML only when demo mode is explicitly enabled", async () => {
    const asset = vi.fn(() =>
      Promise.resolve(
        new Response("<!doctype html><html><head><title>App</title></head><body></body></html>", {
          headers: { "content-type": "text/html; charset=utf-8", "content-length": "72" },
        }),
      ),
    );
    const base = {
      ACCESS_TEAM_DOMAIN: "https://example-team.cloudflareaccess.com",
      ACCESS_POLICY_AUD: "a".repeat(32),
      ASSETS: { fetch: asset },
    };
    const request = () =>
      new Request("https://dashboard.example.invalid/", {
        headers: { "cf-access-jwt-assertion": "verified-by-test-double" },
      });
    const verification = { verifyToken: () => Promise.resolve({ sub: "operator" }) };

    const normal = await handleAppRequest(request(), base, verification);
    const demo = await handleAppRequest(request(), { ...base, DEMO_MODE: "true" }, verification);

    expect(await normal.text()).not.toContain("trustheader-demo-mode");
    expect(await demo.text()).toContain('<meta name="trustheader-demo-mode" content="true">');
    expect(demo.headers.get("content-length")).toBeNull();
    expect(normal.headers.get("vary")).toContain("Cloudflare-Workers-Version-Key");
    expect(normal.headers.get("vary")).toContain("Cloudflare-Workers-Version-Overrides");
  });

  it("returns 404 no-store instead of HTML SPA fallback when a hashed /assets/ file is missing", async () => {
    const asset = vi.fn((req: Request) => {
      const { pathname } = new URL(req.url);
      if (pathname === "/assets/index-present.js") {
        return Promise.resolve(
          new Response("console.log('ok');", {
            status: 200,
            headers: { "content-type": "application/javascript; charset=utf-8" },
          }),
        );
      }
      return Promise.resolve(
        new Response("<!doctype html><html><body>SPA fallback</body></html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
      );
    });
    const env = {
      ACCESS_TEAM_DOMAIN: "https://example-team.cloudflareaccess.com",
      ACCESS_POLICY_AUD: "a".repeat(32),
      ASSETS: { fetch: asset },
    };
    const verification = { verifyToken: () => Promise.resolve({ sub: "operator" }) };

    const missingAsset = await handleAppRequest(
      new Request("https://dashboard.example.invalid/assets/index-other-version.js", {
        headers: { "cf-access-jwt-assertion": "verified-by-test-double" },
      }),
      env,
      verification,
    );
    expect(missingAsset.status).toBe(404);
    expect(missingAsset.headers.get("cache-control")).toBe("no-store");

    const presentAsset = await handleAppRequest(
      new Request("https://dashboard.example.invalid/assets/index-present.js", {
        headers: { "cf-access-jwt-assertion": "verified-by-test-double" },
      }),
      env,
      verification,
    );
    expect(presentAsset.status).toBe(200);
    expect(presentAsset.headers.get("content-type")).toContain("application/javascript");
  });

  it("merges version-routing Vary headers into HTML responses without discarding existing Vary values", async () => {
    const asset = vi.fn(() =>
      Promise.resolve(
        new Response("<!doctype html><html><head></head><body></body></html>", {
          status: 200,
          headers: {
            "content-type": "text/html; charset=utf-8",
            vary: "Accept-Encoding",
          },
        }),
      ),
    );
    const response = await handleAppRequest(
      new Request("https://dashboard.example.invalid/", {
        headers: { "cf-access-jwt-assertion": "verified-by-test-double" },
      }),
      {
        ACCESS_TEAM_DOMAIN: "https://example-team.cloudflareaccess.com",
        ACCESS_POLICY_AUD: "a".repeat(32),
        ASSETS: { fetch: asset },
      },
      { verifyToken: () => Promise.resolve({ sub: "operator" }) },
    );

    expect(response.status).toBe(200);
    const varyTokens = (response.headers.get("vary") ?? "").split(",").map((entry) => entry.trim());
    expect(varyTokens).toContain("Accept-Encoding");
    expect(varyTokens).toContain("Cloudflare-Workers-Version-Key");
    expect(varyTokens).toContain("Cloudflare-Workers-Version-Overrides");
  });

  it.each([
    ["authenticated API", "https://dashboard.example.invalid/api/v1/reports"],
    ["authenticated asset", "https://dashboard.example.invalid/"],
  ])(
    "emits one value-free structured event for malformed Store Access on the %s path",
    async (_case, url) => {
      const storedValue = "sensitive-team-value.invalid";
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);

      try {
        const response = await handleAppRequest(
          new Request(url, {
            headers: { "cf-access-jwt-assertion": "verified-by-test-double" },
          }),
          {
            ACCESS_TEAM_DOMAIN: "https://example-team.cloudflareaccess.com",
            ACCESS_POLICY_AUD: "a".repeat(32),
            ACCESS_TEAM_DOMAIN_STORE: { get: () => Promise.resolve(storedValue) },
            AUTHENTICATED_API_RATE_LIMITER: allowRateLimiter(),
          },
          { verifyToken: () => Promise.resolve({ sub: "operator" }) },
        );

        expect(response.status).toBe(500);
        expect(error).toHaveBeenCalledOnce();
        const event = JSON.parse(String(error.mock.calls[0]?.[0]));
        expect(event).toMatchObject({
          event: "access-configuration-error",
          worker: "app",
          secretName: "ACCESS_TEAM_DOMAIN",
          secretSource: "store",
          failure: "malformed",
        });
        expect(JSON.stringify(event)).not.toContain(storedValue);
      } finally {
        error.mockRestore();
      }
    },
  );

  it("emits one structured event when Store-backed dependency configuration fails", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const response = await handleAppRequest(
        new Request("https://dashboard.example.invalid/api/v1/alerts/rules", {
          headers: { "cf-access-jwt-assertion": "verified-by-test-double" },
        }),
        {
          ACCESS_TEAM_DOMAIN: "https://example-team.cloudflareaccess.com",
          ACCESS_POLICY_AUD: "a".repeat(32),
          DEFAULT_TENANT_ID: "tenant-a",
          DB: { prepare: vi.fn() },
          APPLICATION_BASE_URL: "https://dashboard.example.invalid",
          WEBHOOK_SIGNING_SECRET: "valid-direct-secret",
          WEBHOOK_SIGNING_SECRET_STORE: { get: () => Promise.resolve("   ") },
          AUTHENTICATED_API_RATE_LIMITER: allowRateLimiter(),
        },
        { verifyToken: () => Promise.resolve({ sub: "operator" }) },
      );

      expect(response.status).toBe(500);
      expect(error).toHaveBeenCalledOnce();
      expect(JSON.parse(String(error.mock.calls[0]?.[0]))).toMatchObject({
        event: "access-configuration-error",
        secretName: "WEBHOOK_SIGNING_SECRET",
        secretSource: "store",
        failure: "malformed",
      });
    } finally {
      error.mockRestore();
    }
  });

  it("configures one canonical application base URL on the app Worker", () => {
    const config = readFileSync(`${repositoryRoot}/wrangler.jsonc`, "utf8");
    const appStart = config.indexOf('"app": {');
    const publicStart = config.indexOf('"public": {', appStart);
    expect(appStart).toBeGreaterThanOrEqual(0);
    expect(publicStart).toBeGreaterThan(appStart);

    const appConfig = config.slice(appStart, publicStart);
    const matches = appConfig.match(/"APPLICATION_BASE_URL"\s*:\s*"https:\/\/[^"/]+"/gu);
    expect(matches).toHaveLength(1);
  });

  it("returns the API error envelope before exposing configuration to an unauthenticated caller", async () => {
    const response = await handleAppRequest(
      new Request("https://dashboard.example.invalid/api/v1/reports?policyDomain=example.invalid"),
      {
        ACCESS_TEAM_DOMAIN: "https://example-team.cloudflareaccess.com",
        ACCESS_POLICY_AUD: "a".repeat(32),
      },
    );

    expect(response.status).toBe(401);
    expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      apiVersion: "v1",
      status: "error",
      error: { code: "authentication-required", message: "Access denied" },
    });
  });

  it("rate limits by the authenticated human or service identity", async () => {
    const admit = vi.fn(() => Promise.resolve({ admitted: false, retryAfterSeconds: 60 }));
    const getByName = vi.fn(() => ({ admit }));
    const issuer = "https://example-team.cloudflareaccess.com";
    const audience = "a".repeat(32);
    const env = {
      ACCESS_TEAM_DOMAIN: issuer,
      ACCESS_POLICY_AUD: audience,
      AUTHENTICATED_API_RATE_LIMITER: { getByName },
    };

    const human = await handleAppRequest(
      new Request("https://dashboard.example.invalid/api/v1/reports", {
        headers: { "cf-access-jwt-assertion": "human-token" },
      }),
      env,
      { verifyToken: () => Promise.resolve({ sub: "human-1" }) },
    );
    const service = await handleAppRequest(
      new Request("https://dashboard.example.invalid/api/v1/reports", {
        headers: { "cf-access-jwt-assertion": "service-token" },
      }),
      env,
      {
        verifyToken: () => Promise.resolve({ sub: "", common_name: "automation-1" }),
      },
    );

    expect([human.status, service.status]).toEqual([429, 429]);
    expect(getByName.mock.calls).toEqual([
      ["access:subject:human-1"],
      ["access:service:automation-1"],
    ]);
    expect(admit).toHaveBeenCalledTimes(2);
    await expect(human.json()).resolves.toMatchObject({
      error: { code: "rate-limit-exceeded" },
    });
  });

  it("fails closed when an authenticated API request has no identity or limiter binding", async () => {
    const admit = vi.fn(() => Promise.resolve({ admitted: true, retryAfterSeconds: 0 }));
    const getByName = vi.fn(() => ({ admit }));
    const issuer = "https://example-team.cloudflareaccess.com";
    const audience = "a".repeat(32);
    const request = () =>
      new Request("https://dashboard.example.invalid/api/v1/reports", {
        headers: { "cf-access-jwt-assertion": "verified-by-test-double" },
      });

    const noIdentity = await handleAppRequest(
      request(),
      {
        ACCESS_TEAM_DOMAIN: issuer,
        ACCESS_POLICY_AUD: audience,
        AUTHENTICATED_API_RATE_LIMITER: { getByName },
      },
      { verifyToken: () => Promise.resolve({}) },
    );
    const noBinding = await handleAppRequest(
      request(),
      {
        ACCESS_TEAM_DOMAIN: issuer,
        ACCESS_POLICY_AUD: audience,
      },
      { verifyToken: () => Promise.resolve({ sub: "human-1" }) },
    );
    const failedLimiter = await handleAppRequest(
      request(),
      {
        ACCESS_TEAM_DOMAIN: issuer,
        ACCESS_POLICY_AUD: audience,
        AUTHENTICATED_API_RATE_LIMITER: {
          getByName: () => ({
            admit: () => Promise.reject(new Error("limiter unavailable")),
          }),
        },
      },
      { verifyToken: () => Promise.resolve({ sub: "human-1" }) },
    );

    expect(noIdentity.status).toBe(403);
    expect(noBinding.status).toBe(500);
    expect(failedLimiter.status).toBe(500);
    expect(getByName).not.toHaveBeenCalled();
  });

  it("routes an authenticated API v1 read through the tenant-scoped D1 store", async () => {
    const captured: { sql?: string; bindings?: unknown[] } = {};
    const statement = {
      bind(...values: unknown[]) {
        captured.bindings = values;
        return statement;
      },
      first() {
        return Promise.resolve(null);
      },
      all() {
        return Promise.resolve({ results: [] });
      },
      run() {
        return Promise.resolve({});
      },
    };
    const database = {
      prepare(sql: string) {
        captured.sql = sql;
        return statement;
      },
    };
    const issuer = "https://example-team.cloudflareaccess.com";
    const audience = "a".repeat(32);
    const verifyToken = vi.fn(() =>
      Promise.resolve({
        aud: audience,
        iss: issuer,
        exp: Math.floor(Date.now() / 1000) + 60,
        nbf: Math.floor(Date.now() / 1000) - 60,
        sub: "user-1",
      }),
    );

    const response = await handleAppRequest(
      new Request(
        "https://dashboard.example.invalid/api/v1/reports?policyDomain=example.invalid&limit=25",
        { headers: { "cf-access-jwt-assertion": "verified-by-test-double" } },
      ),
      {
        ACCESS_TEAM_DOMAIN: issuer,
        ACCESS_POLICY_AUD: audience,
        ACCESS_ADMIN_IDENTITIES: "user@example.invalid",
        DEFAULT_TENANT_ID: "tenant-a",
        DB: database,
        AUTHENTICATED_API_RATE_LIMITER: allowRateLimiter(),
      },
      {
        verifyToken,
      },
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("x-correlation-id")).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u,
    );
    await expect(response.json()).resolves.toEqual({
      apiVersion: "v1",
      status: "ok",
      data: { reports: [], nextCursor: null },
    });
    expect(captured.sql).toMatch(/WHERE\s+tenant_id\s*=\s*\?/iu);
    expect(captured.bindings).toEqual(["tenant-a", "example.invalid", 26]);
    expect(verifyToken).toHaveBeenCalledTimes(1);
  });

  it("mounts the named-template trigger and refuses to invent missing alert data", async () => {
    const statement = {
      bind() {
        return statement;
      },
      first: () => Promise.resolve(null),
      all: () => Promise.resolve({ results: [] }),
      run: () => Promise.resolve({}),
    };
    const send = vi.fn(() => Promise.resolve({ messageId: "sent" }));
    const issuer = "https://example-team.cloudflareaccess.com";
    const audience = "a".repeat(32);

    const response = await handleAppRequest(
      new Request("https://dashboard.example.invalid/api/v1/alerts/template-trigger", {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": "verified-by-test-double",
          "content-type": "application/json",
        },
        body: JSON.stringify({ template: "new-sender" }),
      }),
      {
        ACCESS_TEAM_DOMAIN: issuer,
        ACCESS_POLICY_AUD: audience,
        ACCESS_ADMIN_IDENTITIES: "user@example.invalid",
        DEFAULT_TENANT_ID: "tenant-a",
        DB: { prepare: () => statement },
        EMAIL: { send },
        NOTIFICATION_FROM_ADDRESS: "alerts@example.invalid",
        REPORTING_DOMAIN: "example.invalid",
        APPLICATION_BASE_URL: "https://dashboard.example.invalid",
        ALERT_CHANNEL_APPROVED_HOSTS: "[]",
        AUTHENTICATED_API_RATE_LIMITER: allowRateLimiter(),
      },
      {
        verifyToken: () =>
          Promise.resolve({
            aud: audience,
            iss: issuer,
            exp: Math.floor(Date.now() / 1000) + 60,
            sub: "user-1",
            email: "user@example.invalid",
          }),
      },
    );

    expect(response.status).toBe(404);
    expect(send).not.toHaveBeenCalled();
  });

  it("resolves one enabled email channel server-side and logs only send metadata", async () => {
    const database = {
      prepare(sql: string) {
        const statement = {
          bind() {
            return statement;
          },
          first() {
            if (/FROM alert_channel/iu.test(sql)) {
              return Promise.resolve({
                tenant_id: "tenant-a",
                channel_id: "verified-email",
                kind: "email",
                enabled: 1,
                target: "operator@example.invalid",
                custom_headers_json: "[]",
              });
            }
            if (/FROM alert_event AS event/iu.test(sql)) {
              return Promise.resolve({
                tenant_id: "tenant-a",
                alert_rule_id: 7,
                rule_type: "new-sender",
                event_key: "persisted-event",
                domain: "example.invalid",
                event_type: "new-sender",
                severity: "warn",
                detail: null,
              });
            }
            return Promise.resolve(null);
          },
          all() {
            if (/FROM alert_event AS event/iu.test(sql)) {
              return Promise.resolve({
                results: [
                  {
                    tenant_id: "tenant-a",
                    id: 41,
                    alert_rule_id: 7,
                    rule_type: "new-sender",
                    event_key: "persisted-event",
                    domain: "example.invalid",
                    event_type: "new-sender",
                    severity: "warn",
                    detail: null,
                    created_at: "2026-08-21T12:00:00.000Z",
                    delivered_at: "2026-08-21T12:01:00.000Z",
                    delivery_state: "delivered",
                  },
                ],
              });
            }
            if (/kind = 'email'/u.test(sql)) {
              return Promise.resolve({
                results: [{ tenant_id: "tenant-a", channel_id: "verified-email" }],
              });
            }
            return Promise.resolve({ results: [] });
          },
          run: () => Promise.resolve({}),
        };
        return statement;
      },
    };
    const send = vi.fn(() => Promise.resolve({ messageId: "sent" }));
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const issuer = "https://example-team.cloudflareaccess.com";
    const audience = "a".repeat(32);

    try {
      const response = await handleAppRequest(
        new Request("https://dashboard.example.invalid/api/v1/alerts/template-trigger", {
          method: "POST",
          headers: {
            "cf-access-jwt-assertion": "verified-by-test-double",
            "content-type": "application/json",
          },
          body: JSON.stringify({ template: "new-sender" }),
        }),
        {
          ACCESS_TEAM_DOMAIN: issuer,
          ACCESS_POLICY_AUD: audience,
          ACCESS_ADMIN_IDENTITIES: "user@example.invalid",
          DEFAULT_TENANT_ID: "tenant-a",
          DB: database,
          EMAIL: { send },
          NOTIFICATION_FROM_ADDRESS: "alerts@example.invalid",
          REPORTING_DOMAIN: "example.invalid",
          APPLICATION_BASE_URL: "https://dashboard.example.invalid",
          ALERT_CHANNEL_APPROVED_HOSTS: "[]",
          AUTHENTICATED_API_RATE_LIMITER: allowRateLimiter(),
        },
        {
          verifyToken: () =>
            Promise.resolve({
              aud: audience,
              iss: issuer,
              exp: Math.floor(Date.now() / 1000) + 60,
              sub: "user-1",
              email: "user@example.invalid",
            }),
        },
      );

      expect(response.status, await response.clone().text()).toBe(200);
      expect(send).toHaveBeenCalledOnce();
      const event = JSON.parse(String(log.mock.calls.at(-1)?.[0]));
      expect(event).toMatchObject({
        event: "template-trigger-send",
        worker: "app",
        template: "new-sender",
      });
      expect(JSON.stringify(event)).not.toContain("operator@example.invalid");
    } finally {
      log.mockRestore();
    }
  });

  it.each([
    { route: "domains", expectedReads: [] },
    { route: "alerts/rules", expectedReads: ["approval", "signing"] },
  ])(
    "scopes alert Store reads and starts them together for $route",
    async ({ route, expectedReads }) => {
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const reads: string[] = [];
      const store = (name: string, value: string) => ({
        async get() {
          reads.push(name);
          started.resolve();
          await release.promise;
          return value;
        },
      });
      const statement = {
        bind() {
          return statement;
        },
        all: () => Promise.resolve({ results: [] }),
        first: () => Promise.resolve(null),
        run: () => Promise.resolve({}),
      };
      const response = handleAppRequest(
        new Request(`https://dashboard.example.invalid/api/v1/${route}`, {
          headers: { "cf-access-jwt-assertion": "verified-by-test-double" },
        }),
        {
          ACCESS_TEAM_DOMAIN: "https://example-team.cloudflareaccess.com",
          ACCESS_POLICY_AUD: "a".repeat(32),
          DEFAULT_TENANT_ID: "tenant-a",
          AUTHENTICATED_API_RATE_LIMITER: allowRateLimiter(),
          DB: { prepare: () => statement },
          REPORTING_DOMAIN: "reports.example.invalid",
          APPLICATION_BASE_URL: "https://dashboard.example.invalid",
          WEBHOOK_SIGNING_SECRET_STORE: store("signing", "store-webhook-secret"),
          ALERT_CHANNEL_APPROVED_HOSTS_STORE: store("approval", "[]"),
        },
        { verifyToken: () => Promise.resolve({ sub: "operator" }) },
      );

      // Inspect which reads started while neither binding could yet return a value.
      await Promise.race([started.promise, response]);
      const startedReads = [...reads].sort();
      release.resolve();
      expect((await response).status).toBe(200);
      expect(startedReads).toEqual(expectedReads);
      expect(reads.sort()).toEqual(expectedReads);
    },
  );

  it("mounts the tenant-scoped alert API store in the app Worker", async () => {
    const captured: { sql?: string; bindings?: unknown[] } = {};
    const statement = {
      bind(...values: unknown[]) {
        captured.bindings = values;
        return statement;
      },
      all() {
        return Promise.resolve({ results: [] });
      },
      first() {
        return Promise.resolve(null);
      },
      run() {
        return Promise.resolve({});
      },
    };
    const issuer = "https://example-team.cloudflareaccess.com";
    const audience = "a".repeat(32);

    const response = await handleAppRequest(
      new Request("https://dashboard.example.invalid/api/v1/alerts/rules", {
        headers: { "cf-access-jwt-assertion": "verified-by-test-double" },
      }),
      {
        ACCESS_TEAM_DOMAIN: issuer,
        ACCESS_POLICY_AUD: audience,
        ACCESS_ADMIN_IDENTITIES: "user@example.invalid",
        DEFAULT_TENANT_ID: "tenant-a",
        DB: {
          prepare(sql: string) {
            captured.sql = sql;
            return statement;
          },
        },
        APPLICATION_BASE_URL: "https://app.example.invalid",
        WEBHOOK_SIGNING_SECRET: "",
        ALERT_CHANNEL_APPROVED_HOSTS: "[]",
        AUTHENTICATED_API_RATE_LIMITER: allowRateLimiter(),
      },
      {
        verifyToken: () =>
          Promise.resolve({
            aud: audience,
            iss: issuer,
            exp: Math.floor(Date.now() / 1000) + 60,
            sub: "user-1",
            email: "user@example.invalid",
          }),
      },
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      apiVersion: "v1",
      status: "ok",
      data: { rules: [] },
    });
    expect(captured.sql).toMatch(/FROM alert_rule/iu);
    expect(captured.bindings).toEqual(["tenant-a"]);
  });

  it("does not resolve report-authorization credentials for unrelated API routes", async () => {
    const statement = {
      bind() {
        return statement;
      },
      all: () => Promise.resolve({ results: [] }),
      first: () => Promise.resolve(null),
      run: () => Promise.resolve({}),
    };
    const issuer = "https://example-team.cloudflareaccess.com";
    const audience = "a".repeat(32);
    const response = await handleAppRequest(
      new Request("https://dashboard.example.invalid/api/v1/alerts/rules", {
        headers: { "cf-access-jwt-assertion": "verified-by-test-double" },
      }),
      {
        ACCESS_TEAM_DOMAIN: issuer,
        ACCESS_POLICY_AUD: audience,
        ACCESS_ADMIN_IDENTITIES: "user@example.invalid",
        DEFAULT_TENANT_ID: "tenant-a",
        DB: { prepare: () => statement },
        APPLICATION_BASE_URL: "https://app.example.invalid",
        ALERT_CHANNEL_APPROVED_HOSTS: "[]",
        AUTHENTICATED_API_RATE_LIMITER: allowRateLimiter(),
        REPORTING_DOMAIN: "reports.example.invalid",
      },
      {
        verifyToken: () => Promise.resolve({ aud: audience, iss: issuer, sub: "user-1" }),
      },
    );

    expect(response.status).toBe(200);
  });

  it("rejects an application base URL path prefix through the existing API error envelope", async () => {
    const issuer = "https://example-team.cloudflareaccess.com";
    const audience = "a".repeat(32);
    const response = await handleAppRequest(
      new Request("https://dashboard.example.invalid/api/v1/alerts/channels/primary/test", {
        method: "POST",
        headers: { "cf-access-jwt-assertion": "verified-by-test-double" },
      }),
      {
        ACCESS_TEAM_DOMAIN: issuer,
        ACCESS_POLICY_AUD: audience,
        ACCESS_ADMIN_IDENTITIES: "user@example.invalid",
        DEFAULT_TENANT_ID: "tenant-a",
        DB: alertChannelTestDatabase(),
        APPLICATION_BASE_URL: "https://app.example.invalid/prefix",
        EMAIL: { send: () => Promise.resolve({ messageId: "sent" }) },
        NOTIFICATION_FROM_ADDRESS: "alerts@example.invalid",
        REPORTING_DOMAIN: "example.invalid",
        AUTHENTICATED_API_RATE_LIMITER: allowRateLimiter(),
      },
      {
        verifyToken: () =>
          Promise.resolve({
            aud: audience,
            iss: issuer,
            exp: Math.floor(Date.now() / 1000) + 60,
            sub: "user-1",
            email: "user@example.invalid",
          }),
      },
    );

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({
      status: "error",
      error: { code: "internal-error", message: "Internal server error" },
    });
  });

  it("returns the stable configuration envelope for a malformed import ceiling", async () => {
    const issuer = "https://example-team.cloudflareaccess.com";
    const audience = "a".repeat(32);
    const response = await handleAppRequest(
      new Request(
        "https://dashboard.example.invalid/api/v1/reports/import?policyDomain=example.invalid",
        {
          method: "POST",
          headers: {
            "cf-access-jwt-assertion": "verified-by-test-double",
            "content-type": "application/xml",
          },
          body: "<feedback/>",
        },
      ),
      {
        ACCESS_TEAM_DOMAIN: issuer,
        ACCESS_POLICY_AUD: audience,
        ACCESS_ADMIN_IDENTITIES: "user@example.invalid",
        DEFAULT_TENANT_ID: "tenant-a",
        DB: { prepare: vi.fn() },
        REPORTING_DOMAIN: "reports.example.invalid",
        ARCHIVE: {
          put: vi.fn(),
          get: vi.fn(),
          delete: vi.fn(),
        },
        INGEST_QUEUE: { send: vi.fn() },
        MAX_RAW_REPORT_BYTES: "invalid",
        AUTHENTICATED_API_RATE_LIMITER: allowRateLimiter(),
      },
      {
        verifyToken: () =>
          Promise.resolve({
            aud: audience,
            iss: issuer,
            exp: Math.floor(Date.now() / 1000) + 60,
            sub: "user-1",
            email: "user@example.invalid",
          }),
      },
    );

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({
      status: "error",
      error: { code: "configuration-error" },
    });
  });

  it("treats a whitespace-only reporting domain as absent for overview", async () => {
    const issuer = "https://example-team.cloudflareaccess.com";
    const audience = "a".repeat(32);
    const response = await handleAppRequest(
      new Request("https://dashboard.example.invalid/api/v1/overview", {
        headers: { "cf-access-jwt-assertion": "verified-by-test-double" },
      }),
      {
        ACCESS_TEAM_DOMAIN: issuer,
        ACCESS_POLICY_AUD: audience,
        DEFAULT_TENANT_ID: "tenant-a",
        DB: { prepare: vi.fn() },
        REPORTING_DOMAIN: "   ",
        AUTHENTICATED_API_RATE_LIMITER: allowRateLimiter(),
      },
      {
        verifyToken: () =>
          Promise.resolve({
            aud: audience,
            iss: issuer,
            exp: Math.floor(Date.now() / 1000) + 60,
            sub: "user-1",
          }),
      },
    );

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({
      status: "error",
      error: { code: "configuration-error" },
    });
  });

  it("resolves app runtime secrets from Store aliases before constructing API dependencies", async () => {
    const issuer = "https://example-team.cloudflareaccess.com";
    const audience = "a".repeat(32);
    const accessTeamStore = { get: vi.fn(() => Promise.resolve(issuer)) };
    const accessAudienceStore = {
      get: vi.fn(() => Promise.resolve(audience)),
    };
    const webhookStore = {
      get: vi.fn(() => Promise.resolve("store-webhook-secret")),
    };
    const approvedHostsStore = {
      get: vi.fn(() => Promise.resolve("[]")),
    };
    const statement = {
      bind() {
        return statement;
      },
      first: () => Promise.resolve(null),
      all: () => Promise.resolve({ results: [] }),
      run: () => Promise.resolve({}),
    };

    const response = await handleAppRequest(
      new Request("https://dashboard.example.invalid/api/v1/alerts/rules", {
        headers: { "cf-access-jwt-assertion": "verified-by-test-double" },
      }),
      {
        ACCESS_TEAM_DOMAIN: "direct-value-must-not-win",
        ACCESS_POLICY_AUD: "direct-value-must-not-win",
        ACCESS_TEAM_DOMAIN_STORE: accessTeamStore,
        ACCESS_POLICY_AUD_STORE: accessAudienceStore,
        WEBHOOK_SIGNING_SECRET: "direct-value-must-not-win",
        WEBHOOK_SIGNING_SECRET_STORE: webhookStore,
        ALERT_CHANNEL_APPROVED_HOSTS: "direct-value-must-not-win",
        ALERT_CHANNEL_APPROVED_HOSTS_STORE: approvedHostsStore,
        DEFAULT_TENANT_ID: "tenant-a",
        DB: { prepare: () => statement },
        APPLICATION_BASE_URL: "https://app.example.invalid",
        AUTHENTICATED_API_RATE_LIMITER: {
          getByName: () => ({
            admit: () => Promise.resolve({ admitted: true, retryAfterSeconds: 0 }),
          }),
        },
      },
      {
        verifyToken: () => Promise.resolve({ aud: audience, iss: issuer, sub: "operator" }),
      },
    );

    expect(response.status).toBe(200);
    expect(accessTeamStore.get).toHaveBeenCalledOnce();
    expect(accessAudienceStore.get).toHaveBeenCalledOnce();
    expect(webhookStore.get).toHaveBeenCalledOnce();
    expect(approvedHostsStore.get).toHaveBeenCalledOnce();
  });

  it("delegates scheduled authorization cleanup to the closed service binding", async () => {
    const processDue = vi.fn(() => Promise.resolve({ processed: 2, unavailable: 0 }));

    await expect(
      handleAppScheduled({ REPORT_AUTH_DNS: { processDue } as never }),
    ).resolves.toBeUndefined();

    expect(processDue).toHaveBeenCalledOnce();
  });

  it("uses only the report-authorization service binding for scheduled cleanup", async () => {
    const remoteProcessDue = vi.fn(() => Promise.resolve({ processed: 1, unavailable: 1 }));

    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await expect(
        handleAppScheduled({
          DEFAULT_TENANT_ID: "tenant-a",
          REPORTING_DOMAIN: "reports.example.invalid",
          REPORT_AUTH_DNS: {
            reconcile: () => Promise.resolve({ status: "unavailable" }),
            processDue: remoteProcessDue,
          },
        }),
      ).resolves.toBeUndefined();

      expect(remoteProcessDue).toHaveBeenCalledOnce();
      expect(JSON.parse(String(error.mock.calls[0]?.[0]))).toMatchObject({
        event: "authorization-cleanup-unavailable",
        processed: 1,
        unavailable: 1,
      });
    } finally {
      error.mockRestore();
    }
  });

  it("fails scheduled authorization cleanup closed without its service binding", async () => {
    await expect(handleAppScheduled({})).rejects.toThrow(
      "Authorization cleanup schedule is not configured.",
    );
  });

  it("emits a value-free event when the closed service reports unavailable cleanup", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await expect(
        handleAppScheduled(
          {},
          {
            authorizationDns: {
              processDue: () => Promise.resolve({ processed: 2, unavailable: 1 }),
            },
          },
        ),
      ).resolves.toBeUndefined();
      expect(JSON.parse(String(error.mock.calls[0]?.[0]))).toMatchObject({
        event: "authorization-cleanup-unavailable",
        processed: 2,
        unavailable: 1,
      });
    } finally {
      error.mockRestore();
    }
  });
});

function alertChannelTestDatabase() {
  interface Statement {
    readonly sql: string;
    bindings: unknown[];
    bind(...values: unknown[]): Statement;
    first(): Promise<Record<string, unknown> | null>;
    all(): Promise<{ results: Record<string, unknown>[] }>;
    run(): Promise<Record<string, unknown>>;
  }
  const prepare = (sql: string): Statement => {
    const statement: Statement = {
      sql,
      bindings: [],
      bind(...values) {
        statement.bindings = values;
        return statement;
      },
      first() {
        const fullDeliveryRow = /kind, enabled, target/iu.test(sql);
        return Promise.resolve({
          tenant_id: "tenant-a",
          channel_id: "primary",
          kind: "email",
          target: "operator@example.invalid",
          ...(fullDeliveryRow ? { enabled: 1 } : {}),
        });
      },
      all: () => Promise.resolve({ results: [] }),
      run: () => Promise.resolve({}),
    };
    return statement;
  };
  return {
    prepare,
    batch(statements: readonly Statement[]) {
      const attempt = statements[0]?.bindings ?? [];
      return Promise.resolve([
        {
          results: [
            {
              tenant_id: attempt[0],
              attempt_id: attempt[1],
              event_id: attempt[2],
              digest_id: attempt[3],
              channel_id: attempt[4],
              attempt_number: attempt[5],
              at: attempt[6],
              outcome: attempt[7],
              status_code: attempt[8],
              detail: attempt[9],
            },
          ],
        },
        { results: [{ tenant_id: "tenant-a", channel_id: "primary" }] },
      ]);
    },
  } as unknown as D1Database;
}
