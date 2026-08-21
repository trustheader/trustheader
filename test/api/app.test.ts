import { readFileSync } from "node:fs";
import { fileURLToPath, URL } from "node:url";

import { describe, expect, it, vi } from "vitest";
import { cleanupCandidate, type DomainCleanupStore } from "../../src/data/domain-cleanup";
import { handleAppRequest, handleAppScheduled } from "../../src/workers/app";

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));

function allowRateLimiter(): RateLimit {
  return { limit: vi.fn(() => Promise.resolve({ success: true })) };
}

describe("application API integration", () => {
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
            APP_RATE_LIMITER: allowRateLimiter(),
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
          APP_RATE_LIMITER: allowRateLimiter(),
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
    const limit = vi.fn(() => Promise.resolve({ success: false }));
    const issuer = "https://example-team.cloudflareaccess.com";
    const audience = "a".repeat(32);
    const env = {
      ACCESS_TEAM_DOMAIN: issuer,
      ACCESS_POLICY_AUD: audience,
      APP_RATE_LIMITER: { limit },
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
    expect(limit.mock.calls).toEqual([
      [{ key: "access:subject:human-1" }],
      [{ key: "access:service:automation-1" }],
    ]);
    await expect(human.json()).resolves.toMatchObject({
      error: { code: "rate-limit-exceeded" },
    });
  });

  it("fails closed when an authenticated API request has no identity or limiter binding", async () => {
    const limit = vi.fn(() => Promise.resolve({ success: true }));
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
        APP_RATE_LIMITER: { limit },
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
        APP_RATE_LIMITER: {
          limit: () => Promise.reject(new Error("limiter unavailable")),
        },
      },
      { verifyToken: () => Promise.resolve({ sub: "human-1" }) },
    );

    expect(noIdentity.status).toBe(403);
    expect(noBinding.status).toBe(500);
    expect(failedLimiter.status).toBe(500);
    expect(limit).not.toHaveBeenCalled();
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
        DEFAULT_TENANT_ID: "tenant-a",
        DB: database,
        APP_RATE_LIMITER: allowRateLimiter(),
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
    expect(verifyToken).toHaveBeenCalledTimes(2);
  });

  it("mounts the metadata-only R2 HEAD surface without exposing custom metadata values", async () => {
    const statement = {
      bindings: [] as unknown[],
      bind(...values: unknown[]) {
        statement.bindings = values;
        return statement;
      },
      first() {
        return Promise.resolve({
          tenant_id: "tenant-a",
          id: 12,
          report_type: "dmarc-aggregate",
          r2_key: "private-object-key",
        });
      },
      all: () => Promise.resolve({ results: [] }),
      run: () => Promise.resolve({}),
    };
    const head = vi.fn(() =>
      Promise.resolve({
        size: 42,
        httpMetadata: { contentType: "application/gzip" },
        customMetadata: {
          "envelope-from": "receiver@metadata.example.invalid",
          "envelope-to": "reports@metadata.example.invalid",
          sha256: "a".repeat(64),
        },
      }),
    );
    const archive = {
      put: vi.fn(),
      get: vi.fn(),
      delete: vi.fn(),
      head,
    };
    const issuer = "https://example-team.cloudflareaccess.com";
    const audience = "a".repeat(32);

    const response = await handleAppRequest(
      new Request("https://dashboard.example.invalid/api/v1/reports/12/object-metadata", {
        headers: { "cf-access-jwt-assertion": "verified-by-test-double" },
      }),
      {
        ACCESS_TEAM_DOMAIN: issuer,
        ACCESS_POLICY_AUD: audience,
        DEFAULT_TENANT_ID: "tenant-a",
        DB: { prepare: () => statement },
        ARCHIVE: archive,
        APP_RATE_LIMITER: allowRateLimiter(),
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

    expect(response.status).toBe(200);
    expect(statement.bindings).toEqual(["tenant-a", 12]);
    expect(head).toHaveBeenCalledWith("private-object-key");
    const body = JSON.stringify(await response.json());
    expect(body).not.toContain("receiver@metadata.example.invalid");
    expect(body).not.toContain("reports@metadata.example.invalid");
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
        DEFAULT_TENANT_ID: "tenant-a",
        DB: { prepare: () => statement },
        EMAIL: { send },
        NOTIFICATION_FROM_ADDRESS: "alerts@example.invalid",
        REPORTING_DOMAIN: "example.invalid",
        APPLICATION_BASE_URL: "https://dashboard.example.invalid",
        APP_RATE_LIMITER: allowRateLimiter(),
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
          DEFAULT_TENANT_ID: "tenant-a",
          DB: database,
          EMAIL: { send },
          NOTIFICATION_FROM_ADDRESS: "alerts@example.invalid",
          REPORTING_DOMAIN: "example.invalid",
          APPLICATION_BASE_URL: "https://dashboard.example.invalid",
          APP_RATE_LIMITER: allowRateLimiter(),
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

      expect(response.status).toBe(200);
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
        DEFAULT_TENANT_ID: "tenant-a",
        DB: {
          prepare(sql: string) {
            captured.sql = sql;
            return statement;
          },
        },
        APPLICATION_BASE_URL: "https://app.example.invalid",
        WEBHOOK_SIGNING_SECRET: "",
        APP_RATE_LIMITER: allowRateLimiter(),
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

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      apiVersion: "v1",
      status: "ok",
      data: { rules: [] },
    });
    expect(captured.sql).toMatch(/FROM alert_rule/iu);
    expect(captured.bindings).toEqual(["tenant-a"]);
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
        DEFAULT_TENANT_ID: "tenant-a",
        DB: alertChannelTestDatabase(),
        APPLICATION_BASE_URL: "https://app.example.invalid/prefix",
        EMAIL: { send: () => Promise.resolve({ messageId: "sent" }) },
        NOTIFICATION_FROM_ADDRESS: "alerts@example.invalid",
        REPORTING_DOMAIN: "example.invalid",
        APP_RATE_LIMITER: allowRateLimiter(),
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
        APP_RATE_LIMITER: allowRateLimiter(),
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
        APP_RATE_LIMITER: allowRateLimiter(),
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
    const dnsTokenStore = {
      get: vi.fn(() => Promise.resolve("store-dns-token")),
    };
    const zoneIdStore = {
      get: vi.fn(() => Promise.resolve("store-zone-id")),
    };
    const webhookStore = {
      get: vi.fn(() => Promise.resolve("store-webhook-secret")),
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
        REPORT_AUTH_DNS_TOKEN: "direct-value-must-not-win",
        REPORT_AUTH_ZONE_ID: "direct-value-must-not-win",
        REPORT_AUTH_DNS_TOKEN_STORE: dnsTokenStore,
        REPORT_AUTH_ZONE_ID_STORE: zoneIdStore,
        WEBHOOK_SIGNING_SECRET: "direct-value-must-not-win",
        WEBHOOK_SIGNING_SECRET_STORE: webhookStore,
        DEFAULT_TENANT_ID: "tenant-a",
        DB: { prepare: () => statement },
        APPLICATION_BASE_URL: "https://app.example.invalid",
        APP_RATE_LIMITER: {
          limit: () => Promise.resolve({ success: true }),
        },
      },
      {
        verifyToken: () => Promise.resolve({ aud: audience, iss: issuer, sub: "operator" }),
      },
    );

    expect(response.status).toBe(200);
    expect(accessTeamStore.get).toHaveBeenCalledOnce();
    expect(accessAudienceStore.get).toHaveBeenCalledOnce();
    expect(dnsTokenStore.get).toHaveBeenCalledOnce();
    expect(zoneIdStore.get).toHaveBeenCalledOnce();
    expect(webhookStore.get).toHaveBeenCalledOnce();
  });

  it("returns a configuration error when a configured non-Access Store binding cannot be read", async () => {
    const issuer = "https://example-team.cloudflareaccess.com";
    const audience = "a".repeat(32);

    const response = await handleAppRequest(
      new Request("https://dashboard.example.invalid/api/v1/alerts/rules", {
        headers: { "cf-access-jwt-assertion": "verified-by-test-double" },
      }),
      {
        ACCESS_TEAM_DOMAIN: issuer,
        ACCESS_POLICY_AUD: audience,
        REPORT_AUTH_DNS_TOKEN: "direct-token",
        REPORT_AUTH_ZONE_ID: "direct-zone",
        REPORT_AUTH_DNS_TOKEN_STORE: {
          get: () => Promise.reject(new Error("store unavailable")),
        },
        DEFAULT_TENANT_ID: "tenant-a",
        DB: { prepare: vi.fn() },
        APP_RATE_LIMITER: {
          limit: () => Promise.resolve({ success: true }),
        },
      },
      {
        verifyToken: () => Promise.resolve({ aud: audience, iss: issuer, sub: "operator" }),
      },
    );

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({
      status: "error",
      error: { code: "configuration-error" },
    });
  });

  it("retries due authorization cleanup candidates on the app schedule", async () => {
    const candidate = cleanupCandidate({
      recordName: "example.invalid._report._dmarc.reports.example.invalid",
      recordValue: "v=DMARC1;",
      policyDomain: "example.invalid",
      reportingDomain: "reports.example.invalid",
      now: "2026-08-19T00:00:00.000Z",
    });
    const due = vi.fn(() => Promise.resolve([candidate]));
    const complete = vi.fn(() => Promise.resolve());
    const cleanup = {
      due,
      hasCentralReference: vi.fn(() => Promise.resolve(false)),
      complete,
      retain: vi.fn(() => Promise.resolve()),
      retry: vi.fn(() => Promise.resolve()),
    } as unknown as DomainCleanupStore;
    const publisher = {
      publish: vi.fn(),
      remove: vi.fn(() => Promise.resolve({ status: "deleted" as const })),
    };

    await handleAppScheduled(
      {},
      {
        cleanup,
        publisher,
        now: () => new Date("2026-08-19T01:00:00.000Z"),
      },
    );

    expect(due).toHaveBeenCalledWith("2026-08-19T01:00:00.000Z", 25);
    expect(publisher.remove.mock.calls).toEqual([[candidate.recordName, candidate.recordValue]]);
    expect(complete.mock.calls).toEqual([[candidate, "2026-08-19T01:00:00.000Z"]]);
  });

  it("resolves authorization secrets from Store aliases in scheduled handler context", async () => {
    const dnsTokenStore = {
      get: vi.fn(() => Promise.resolve("store-dns-token")),
    };
    const zoneIdStore = {
      get: vi.fn(() => Promise.resolve("store-zone-id")),
    };
    const cleanup = {
      due: vi.fn(() => Promise.resolve([])),
    } as unknown as DomainCleanupStore;

    await expect(
      handleAppScheduled(
        {
          REPORT_AUTH_DNS_TOKEN: "direct-value-must-not-win",
          REPORT_AUTH_ZONE_ID: "direct-value-must-not-win",
          REPORT_AUTH_DNS_TOKEN_STORE: dnsTokenStore,
          REPORT_AUTH_ZONE_ID_STORE: zoneIdStore,
        },
        { cleanup },
      ),
    ).resolves.toBeUndefined();
    expect(dnsTokenStore.get).toHaveBeenCalledOnce();
    expect(zoneIdStore.get).toHaveBeenCalledOnce();
  });

  it("emits one structured event when scheduled Store configuration is malformed", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const cleanup = { due: vi.fn() } as unknown as DomainCleanupStore;
    try {
      await expect(
        handleAppScheduled(
          {
            REPORT_AUTH_DNS_TOKEN: "valid-direct-token",
            REPORT_AUTH_ZONE_ID: "valid-direct-zone",
            REPORT_AUTH_DNS_TOKEN_STORE: { get: () => Promise.resolve("   ") },
          },
          { cleanup },
        ),
      ).rejects.toMatchObject({
        secretName: "REPORT_AUTH_DNS_TOKEN",
        secretSource: "store",
        failure: "malformed",
      });
      expect(error).toHaveBeenCalledOnce();
      expect(JSON.parse(String(error.mock.calls[0]?.[0]))).toMatchObject({
        event: "access-configuration-error",
        secretName: "REPORT_AUTH_DNS_TOKEN",
        secretSource: "store",
        failure: "malformed",
      });
    } finally {
      error.mockRestore();
    }
  });

  it("preserves whitespace-only direct authorization secrets as absent", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const cleanup = { due: vi.fn() } as unknown as DomainCleanupStore;
    try {
      await expect(
        handleAppScheduled(
          {
            REPORT_AUTH_DNS_TOKEN: "   ",
            REPORT_AUTH_ZONE_ID: "\t",
          },
          { cleanup },
        ),
      ).rejects.toThrow("Authorization cleanup schedule is not configured.");
      expect(error).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });

  it("continues scheduled cleanup after one candidate throws", async () => {
    const first = cleanupCandidate({
      recordName: "first.invalid._report._dmarc.reports.example.invalid",
      recordValue: "v=DMARC1;",
      policyDomain: "first.invalid",
      reportingDomain: "reports.example.invalid",
      now: "2026-08-19T00:00:00.000Z",
    });
    const second = cleanupCandidate({
      recordName: "second.invalid._report._dmarc.reports.example.invalid",
      recordValue: "v=DMARC1;",
      policyDomain: "second.invalid",
      reportingDomain: "reports.example.invalid",
      now: "2026-08-19T00:00:00.000Z",
    });
    const complete = vi.fn(() => Promise.resolve());
    const cleanup = {
      due: vi.fn(() => Promise.resolve([first, second])),
      hasCentralReference: vi.fn(() => Promise.resolve(false)),
      complete,
      retain: vi.fn(() => Promise.resolve()),
      retry: vi.fn(() => Promise.resolve()),
    } as unknown as DomainCleanupStore;
    const publisher = {
      publish: vi.fn(),
      remove: vi
        .fn()
        .mockRejectedValueOnce(new Error("transport exploded"))
        .mockResolvedValueOnce({ status: "already-absent" as const }),
    };
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      await expect(handleAppScheduled({}, { cleanup, publisher })).resolves.toBeUndefined();
    } finally {
      error.mockRestore();
    }

    expect(publisher.remove.mock.calls).toEqual([
      [first.recordName, first.recordValue],
      [second.recordName, second.recordValue],
    ]);
    expect(complete).toHaveBeenCalledWith(second, expect.any(String));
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
