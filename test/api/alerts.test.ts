import { describe, expect, it, vi } from "vitest";

import {
  handleAlertsRequest,
  type AlertApiDependencies,
  type AlertApiStore,
} from "../../src/api/alerts";

const accessEnvironment = {
  ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
  ACCESS_POLICY_AUD: "a".repeat(32),
};

function request(path: string, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  headers.set("cf-access-jwt-assertion", "verified-by-test-double");
  if (init.body !== undefined && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  return new Request(`https://dashboard.example.invalid${path}`, {
    ...init,
    headers,
  });
}

function store(overrides: Partial<AlertApiStore> = {}): AlertApiStore {
  return {
    listRules: vi.fn(() => Promise.resolve([])),
    updateRule: vi.fn(() => Promise.resolve(null)),
    listChannels: vi.fn(() => Promise.resolve([])),
    createChannel: vi.fn(() =>
      Promise.resolve({
        channelId: "primary",
        kind: "webhook" as const,
        enabled: true,
        targetPreview: "https://hooks.example.invalid/••••••••",
        createdAt: "2026-08-19T12:00:00.000Z",
        lastAttemptAt: null,
        lastOutcome: null,
      }),
    ),
    updateChannel: vi.fn(() => Promise.resolve(null)),
    deleteChannel: vi.fn(() => Promise.resolve(null)),
    testChannel: vi.fn(() => Promise.resolve(null)),
    listHistory: vi.fn(() => Promise.resolve([])),
    listDigests: vi.fn(() => Promise.resolve([])),
    ...overrides,
  };
}

function dependencies(alerts: AlertApiStore): AlertApiDependencies {
  return {
    accessEnvironment,
    accessVerification: {
      verifyToken: vi.fn(() => Promise.resolve({ sub: "user-1" })),
    },
    tenantId: "tenant-a",
    alerts,
  };
}

describe("alert API", () => {
  it("authenticates every invocation before touching the store", async () => {
    const listRules = vi.fn(() => Promise.resolve([]));
    const response = await handleAlertsRequest(
      new Request("https://dashboard.example.invalid/api/v1/alerts/rules"),
      dependencies(store({ listRules })),
    );

    expect(response.status).toBe(401);
    expect(listRules).not.toHaveBeenCalled();
  });

  it("lists tenant rules and rejects query input", async () => {
    const listRules = vi.fn(() => Promise.resolve([{ ruleId: 7 }] as never));
    const deps = dependencies(store({ listRules }));

    const response = await handleAlertsRequest(request("/api/v1/alerts/rules"), deps);
    expect(response.status).toBe(200);
    expect(listRules).toHaveBeenCalledWith("tenant-a");
    await expect(response.json()).resolves.toMatchObject({
      data: { rules: [{ ruleId: 7 }] },
    });

    expect((await handleAlertsRequest(request("/api/v1/alerts/rules?limit=1"), deps)).status).toBe(
      400,
    );
  });

  it("patches a positive safe rule ID with only frozen mutable fields", async () => {
    const updated = {
      ruleId: 7,
      ruleType: "assessment-regression",
      enabled: false,
      severity: "warn" as const,
      config: {
        configVersion: 1 as const,
        delivery: "digest" as const,
        scope: ["example.invalid"],
        channelIds: ["primary"],
        threshold: 5,
        evaluationIntervalSeconds: 3600,
        dedupeWindowSeconds: 3600,
        baselineWindowDays: null,
        comparisonWindowDays: null,
        suppressions: [],
        parameters: { consecutiveRuns: 2 },
      },
    };
    const updateRule = vi.fn(() => Promise.resolve(updated));
    const response = await handleAlertsRequest(
      request("/api/v1/alerts/rules/7", {
        method: "PATCH",
        body: JSON.stringify({
          enabled: false,
          severity: "warn",
          delivery: "digest",
          scope: ["example.invalid"],
          channelIds: ["primary"],
          threshold: 5,
          parameters: { consecutiveRuns: 2 },
        }),
      }),
      dependencies(store({ updateRule })),
    );

    expect(response.status).toBe(200);
    expect(updateRule).toHaveBeenCalledWith("tenant-a", 7, {
      enabled: false,
      severity: "warn",
      delivery: "digest",
      scope: ["example.invalid"],
      channelIds: ["primary"],
      threshold: 5,
      parameters: { consecutiveRuns: 2 },
    });
    await expect(response.json()).resolves.toMatchObject({
      data: { rule: updated },
    });
  });

  it.each([
    ["/api/v1/alerts/rules/0", { enabled: true }],
    ["/api/v1/alerts/rules/9007199254740992", { enabled: true }],
    ["/api/v1/alerts/rules/7?x=1", { enabled: true }],
    ["/api/v1/alerts/rules/7", {}],
    ["/api/v1/alerts/rules/7", { enabled: true, extra: false }],
    ["/api/v1/alerts/rules/7", { severity: "warning" }],
    ["/api/v1/alerts/rules/7", { channelIds: ["primary", "primary"] }],
    ["/api/v1/alerts/rules/7", { threshold: -1 }],
    ["/api/v1/alerts/rules/7", { parameters: { bad: null } }],
  ])("rejects an invalid rule mutation at %s", async (path, body) => {
    const updateRule = vi.fn();
    const response = await handleAlertsRequest(
      request(path, {
        method: "PATCH",
        body: JSON.stringify(body),
      }),
      dependencies(store({ updateRule })),
    );

    expect(response.status).toBe(400);
    expect(updateRule).not.toHaveBeenCalled();
  });

  const window = {
    startsAt: "2026-08-19T15:00:00Z",
    endsAt: "2026-08-19T15:30:00Z",
  };
  it.each([
    ["a fractional cooldown", { dedupeWindowSeconds: 1.5 }],
    ["a negative cooldown", { dedupeWindowSeconds: -1 }],
    ["a cooldown longer than claim retention", { dedupeWindowSeconds: 2_592_001 }],
    ["a non-array replacement", { suppressions: null }],
    ["a timezone-less start", { suppressions: [{ ...window, startsAt: "2026-08-19T15:00:00" }] }],
    ["a non-existent date", { suppressions: [{ ...window, startsAt: "2026-02-30T15:00:00Z" }] }],
    ["a reversed window", { suppressions: [{ startsAt: window.endsAt, endsAt: window.startsAt }] }],
    ["an unknown window property", { suppressions: [{ ...window, domain: "example.invalid" }] }],
    [
      "an invalid policy domain",
      { suppressions: [{ ...window, domains: ["https://example.invalid"] }] },
    ],
    ["an empty selected-domain scope", { suppressions: [{ ...window, domains: [] }] }],
    [
      "a duplicate policy domain",
      { suppressions: [{ ...window, domains: ["example.invalid", "example.invalid"] }] },
    ],
  ])("rejects invalid alert timing: %s", async (_case, body) => {
    const updateRule = vi.fn();
    const response = await handleAlertsRequest(
      request("/api/v1/alerts/rules/7", { method: "PATCH", body: JSON.stringify(body) }),
      dependencies(store({ updateRule })),
    );

    expect(response.status).toBe(400);
    expect(updateRule).not.toHaveBeenCalled();
  });

  it("accepts a bodyless POST and DELETE that the runtime presents as an empty stream", async () => {
    // The Workers runtime hands a handler a NON-NULL body stream for a POST or
    // DELETE sent without a body, while Node's Request gives null. A guard
    // written as `request.body !== null` therefore passes every unit test and
    // rejects every real request, which is how the channel test and delete
    // endpoints reached production unreachable.
    const emptyStream = () =>
      new ReadableStream({
        start(controller) {
          controller.close();
        },
      });
    const attempt = {
      attemptId: "attempt-probe",
      eventId: null,
      digestId: null,
      channelId: "primary",
      attemptNumber: 1,
      at: "2026-08-20T00:00:00.000Z",
      outcome: "delivered" as const,
      statusCode: 204,
      detail: null,
    };
    const testChannel = vi.fn(() => Promise.resolve(attempt));
    const deps = dependencies(store({ testChannel }));

    const tested = await handleAlertsRequest(
      request("/api/v1/alerts/channels/primary/test", {
        method: "POST",
        body: emptyStream(),
        // @ts-expect-error undici requires duplex for a stream body
        duplex: "half",
      }),
      deps,
    );
    expect(tested.status).not.toBe(400);
    expect(testChannel).toHaveBeenCalledWith("tenant-a", "primary");
  });

  it("creates, lists, tests, and deletes redacted channel records", async () => {
    const channel = {
      channelId: "primary",
      kind: "webhook" as const,
      enabled: true,
      targetPreview: "https://hooks.example.com/••••••••",
      createdAt: "2026-08-19T12:00:00.000Z",
      lastAttemptAt: null,
      lastOutcome: null,
    };
    const attempt = {
      attemptId: "attempt-1",
      eventId: 12,
      digestId: null,
      channelId: "primary",
      attemptNumber: 1,
      at: "2026-08-19T12:01:00.000Z",
      outcome: "delivered" as const,
      statusCode: 204,
      detail: null,
    };
    const leakedChannel = {
      ...channel,
      target: "https://hooks.example.com/private",
    };
    const createChannel = vi.fn(() => Promise.resolve(leakedChannel));
    const listChannels = vi.fn(() => Promise.resolve([leakedChannel]));
    const testChannel = vi.fn(() => Promise.resolve(attempt));
    const deleteChannel = vi.fn(() => Promise.resolve({ channel, detachedFromRules: [3, 7] }));
    const deps = dependencies(store({ createChannel, listChannels, testChannel, deleteChannel }));

    const created = await handleAlertsRequest(
      request("/api/v1/alerts/channels", {
        method: "POST",
        body: JSON.stringify({
          channelId: "primary",
          kind: "webhook",
          target: "https://hooks.example.com/private",
        }),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    expect(createChannel).toHaveBeenCalledWith("tenant-a", {
      channelId: "primary",
      kind: "webhook",
      target: "https://hooks.example.com/private",
    });
    expect(JSON.stringify(await created.json())).not.toContain("/private");

    const listed = await handleAlertsRequest(request("/api/v1/alerts/channels"), deps);
    expect(listed.status).toBe(200);
    expect(listChannels).toHaveBeenCalledWith("tenant-a");
    expect(JSON.stringify(await listed.json())).not.toContain("/private");

    const tested = await handleAlertsRequest(
      request("/api/v1/alerts/channels/primary/test", { method: "POST" }),
      deps,
    );
    expect(tested.status).toBe(200);
    expect(testChannel).toHaveBeenCalledWith("tenant-a", "primary");

    const deleted = await handleAlertsRequest(
      request("/api/v1/alerts/channels/primary", { method: "DELETE" }),
      deps,
    );
    expect(deleted.status).toBe(200);
    expect(deleteChannel).toHaveBeenCalledWith("tenant-a", "primary");
    await expect(deleted.json()).resolves.toMatchObject({
      data: { channel, detachedFromRules: [3, 7] },
    });
  });

  it("returns the owning tenant's configured email address in full", async () => {
    const emailChannel = {
      channelId: "mail",
      kind: "email" as const,
      enabled: true,
      targetPreview: "••••••••@example.invalid",
      target: "operator@example.invalid",
      createdAt: "2026-08-19T12:00:00.000Z",
      lastAttemptAt: null,
      lastOutcome: null,
    };
    const response = await handleAlertsRequest(
      request("/api/v1/alerts/channels"),
      dependencies(store({ listChannels: () => Promise.resolve([emailChannel]) })),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      data: { channels: [{ kind: "email", target: "operator@example.invalid" }] },
    });
  });

  it.each([
    { channelId: "Uppercase", kind: "webhook", target: "https://x.invalid/a" },
    { channelId: "primary", kind: "webhook", target: "http://x.invalid/a" },
    { channelId: "primary", kind: "webhook", target: "https://127.0.0.1/a" },
    {
      channelId: "primary",
      kind: "webhook",
      target: "https://169.254.169.254/a",
    },
    { channelId: "primary", kind: "webhook", target: "https://localhost/a" },
    { channelId: "primary", kind: "webhook", target: "https://[::1]/a" },
    { channelId: "primary", kind: "webhook", target: "https://[fe80::1]/a" },
    {
      channelId: "primary",
      kind: "webhook",
      target: "https://[::ffff:7f00:1]/a",
    },
    { channelId: "primary", kind: "slack", target: "not-a-url" },
    { channelId: "primary", kind: "email", target: "not-an-address" },
    { channelId: "primary", kind: "unknown", target: "https://x.invalid/a" },
    {
      channelId: "primary",
      kind: "webhook",
      target: "https://x.invalid/a",
      extra: true,
    },
  ])("rejects invalid channel input %#", async (body) => {
    const createChannel = vi.fn();
    const response = await handleAlertsRequest(
      request("/api/v1/alerts/channels", {
        method: "POST",
        body: JSON.stringify(body),
      }),
      dependencies(store({ createChannel })),
    );
    expect(response.status).toBe(400);
    expect(createChannel).not.toHaveBeenCalled();
  });

  it("validates optional history and digest queries and scopes them by tenant", async () => {
    const listHistory = vi.fn(() => Promise.resolve([]));
    const listDigests = vi.fn(() => Promise.resolve([]));
    const deps = dependencies(store({ listHistory, listDigests }));

    expect(
      (
        await handleAlertsRequest(
          request(
            "/api/v1/alerts/history?policyDomain=example.invalid&severity=critical&limit=100",
          ),
          deps,
        )
      ).status,
    ).toBe(200);
    expect(listHistory).toHaveBeenCalledWith("tenant-a", {
      policyDomain: "example.invalid",
      severity: "critical",
      limit: 100,
    });

    expect((await handleAlertsRequest(request("/api/v1/alerts/digests"), deps)).status).toBe(200);
    expect(listDigests).toHaveBeenCalledWith("tenant-a", 50);
  });

  it.each([
    "/api/v1/alerts/history?limit=0",
    "/api/v1/alerts/history?limit=101",
    "/api/v1/alerts/history?limit=1&limit=2",
    "/api/v1/alerts/history?severity=warning",
    "/api/v1/alerts/history?policyDomain=bad_domain",
    "/api/v1/alerts/history?unknown=1",
    "/api/v1/alerts/digests?policyDomain=example.invalid",
  ])("rejects invalid collection query %s", async (path) => {
    const listHistory = vi.fn(() => Promise.resolve([]));
    const listDigests = vi.fn(() => Promise.resolve([]));
    const alerts = store({ listHistory, listDigests });
    const response = await handleAlertsRequest(request(path), dependencies(alerts));
    expect(response.status).toBe(400);
    expect(listHistory).not.toHaveBeenCalled();
    expect(listDigests).not.toHaveBeenCalled();
  });

  it("returns method, not-found, configuration, and store failure envelopes", async () => {
    const deps = dependencies(store());
    const wrongMethod = await handleAlertsRequest(
      request("/api/v1/alerts/history", { method: "POST" }),
      deps,
    );
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get("allow")).toBe("GET");

    expect((await handleAlertsRequest(request("/api/v1/alerts/unknown"), deps)).status).toBe(404);
    expect(
      (
        await handleAlertsRequest(request("/api/v1/alerts/rules"), {
          accessEnvironment,
          accessVerification: deps.accessVerification,
          tenantId: "tenant-a",
        })
      ).status,
    ).toBe(500);
    expect(
      (
        await handleAlertsRequest(
          request("/api/v1/alerts/rules"),
          dependencies(store({ listRules: () => Promise.reject(new Error("D1")) })),
        )
      ).status,
    ).toBe(500);
  });
});
