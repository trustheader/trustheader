import { describe, expect, it, vi } from "vitest";
import type { AlertTemplateTrigger } from "../../src/alerting/template-trigger-harness";
import { handleTemplateTriggerRequest } from "../../src/api/template-trigger";

const accessEnvironment = {
  ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
  ACCESS_POLICY_AUD: "a".repeat(32),
};

const event = {
  tenantId: "tenant-a",
  ruleId: 1,
  ruleType: "new-sender",
  eventKey: null,
  policyDomain: "example.invalid",
  eventType: "new-sender",
  severity: "warn" as const,
  detail: null,
  delivery: "digest" as const,
  channelIds: [],
  dedupeWindowSeconds: 0,
};

const digest = {
  digestId: "digest-1",
  channelId: "verified-email",
  periodStart: "2026-08-21T00:00:00.000Z",
  periodEnd: "2026-08-22T00:00:00.000Z",
  attemptNumber: 0,
  lastAttemptAt: null,
  lastOutcome: null,
  members: [],
} as const;

function request(body: unknown, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  headers.set("cf-access-jwt-assertion", "verified-by-test-double");
  if (!headers.has("content-type")) headers.set("content-type", "application/json");
  return new Request("https://dashboard.example.invalid/api/v1/alerts/template-trigger", {
    method: "POST",
    body: JSON.stringify(body),
    ...init,
    headers,
  });
}

function triggerFor(template: string): AlertTemplateTrigger {
  if (template === "daily-digest") return { kind: "digest", digest };
  const eventType =
    template === "compliance-regression"
      ? "aligned-pass-rate-regression"
      : template === "policy-downgrade"
        ? "dns-policy-downgrade"
        : template === "failure-spike"
          ? "authentication-failure-spike"
          : template === "tls-delivery"
            ? "tls-delivery-failure"
            : "new-sender";
  return { kind: "event", event: { ...event, eventType } };
}

function dependencies(now: () => Date = () => new Date("2026-08-21T12:00:00.000Z")) {
  const dispatch = vi.fn(() => Promise.resolve());
  const deliverDigest = vi.fn(() => Promise.resolve());
  const resolveTrigger = vi.fn((template: string) => Promise.resolve(triggerFor(template)));
  const resolveVerifiedEmailDelivery = vi.fn(() => Promise.resolve({ dispatch, deliverDigest }));
  const log = vi.fn();
  return {
    accessEnvironment,
    accessVerification: { verifyToken: vi.fn(() => Promise.resolve({ sub: "user-1" })) },
    resolveTrigger,
    resolveVerifiedEmailDelivery,
    log,
    now,
    dispatch,
    deliverDigest,
  };
}

describe("template trigger API", () => {
  it("authenticates before resolving alert data or the verified delivery seam", async () => {
    const dependenciesForRequest = dependencies();

    const response = await handleTemplateTriggerRequest(
      new Request("https://dashboard.example.invalid/api/v1/alerts/template-trigger", {
        method: "POST",
      }),
      dependenciesForRequest,
    );

    expect(response.status).toBe(401);
    expect(dependenciesForRequest.resolveTrigger).not.toHaveBeenCalled();
    expect(dependenciesForRequest.resolveVerifiedEmailDelivery).not.toHaveBeenCalled();
    expect(dependenciesForRequest.dispatch).not.toHaveBeenCalled();
    expect(dependenciesForRequest.log).not.toHaveBeenCalled();
  });

  it.each([
    ["new-sender", "new-sender"],
    ["compliance-regression", "compliance-regression"],
    ["policy-downgrade", "policy-downgrade"],
    ["failure-spike", "failure-spike"],
    ["tls-delivery", "tls-delivery"],
    ["daily-digest", "daily-digest"],
  ] as const)("sends exactly the selected %s template", async (requested, selected) => {
    const dependenciesForRequest = dependencies();

    const response = await handleTemplateTriggerRequest(
      request({ template: requested }),
      dependenciesForRequest,
    );

    expect(response.status).toBe(200);
    expect(dependenciesForRequest.resolveTrigger).toHaveBeenCalledWith(requested);
    expect(dependenciesForRequest.resolveVerifiedEmailDelivery).toHaveBeenCalledTimes(1);
    expect(dependenciesForRequest.dispatch).toHaveBeenCalledTimes(
      selected === "daily-digest" ? 0 : 1,
    );
    expect(dependenciesForRequest.deliverDigest).toHaveBeenCalledTimes(
      selected === "daily-digest" ? 1 : 0,
    );
    expect(dependenciesForRequest.log).toHaveBeenCalledTimes(1);
    expect(dependenciesForRequest.log).toHaveBeenCalledWith({
      template: selected,
      timestamp: "2026-08-21T12:00:00.000Z",
    });
    expect(JSON.stringify(await response.json())).not.toContain("verified-email");
  });

  it.each([
    [{ template: "new-sender", recipient: "attacker@example.invalid" }],
    [{ template: "new-sender", destination: "attacker@example.invalid" }],
    [{ template: "new-sender", extra: true }],
    [{ template: "unknown" }],
  ])("rejects recipient or additional body input before delivery", async (body) => {
    const dependenciesForRequest = dependencies();

    const response = await handleTemplateTriggerRequest(request(body), dependenciesForRequest);

    expect(response.status).toBe(400);
    expect(dependenciesForRequest.resolveTrigger).not.toHaveBeenCalled();
    expect(dependenciesForRequest.resolveVerifiedEmailDelivery).not.toHaveBeenCalled();
    expect(dependenciesForRequest.dispatch).not.toHaveBeenCalled();
    expect(dependenciesForRequest.log).not.toHaveBeenCalled();
  });

  it("rejects query and recipient-header variants before delivery", async () => {
    const queryDependencies = dependencies();
    const queryResponse = await handleTemplateTriggerRequest(
      request(
        { template: "new-sender" },
        { headers: { "x-recipient": "attacker@example.invalid" } },
      ),
      queryDependencies,
    );
    const pathDependencies = dependencies();
    const pathResponse = await handleTemplateTriggerRequest(
      request({ template: "new-sender" }, { headers: { to: "attacker@example.invalid" } }),
      pathDependencies,
    );
    const queryParameterDependencies = dependencies();
    const queryParameterResponse = await handleTemplateTriggerRequest(
      new Request(
        "https://dashboard.example.invalid/api/v1/alerts/template-trigger?recipient=attacker@example.invalid",
        {
          method: "POST",
          headers: {
            "cf-access-jwt-assertion": "verified-by-test-double",
            "content-type": "application/json",
          },
          body: JSON.stringify({ template: "new-sender" }),
        },
      ),
      queryParameterDependencies,
    );

    expect(queryResponse.status).toBe(400);
    expect(pathResponse.status).toBe(400);
    expect(queryParameterResponse.status).toBe(400);
    for (const dependenciesForRequest of [
      queryDependencies,
      pathDependencies,
      queryParameterDependencies,
    ]) {
      expect(dependenciesForRequest.resolveTrigger).not.toHaveBeenCalled();
      expect(dependenciesForRequest.resolveVerifiedEmailDelivery).not.toHaveBeenCalled();
      expect(dependenciesForRequest.dispatch).not.toHaveBeenCalled();
    }
  });

  it("logs one value-free structured event only after a successful send", async () => {
    const dependenciesForRequest = dependencies(() => new Date("2026-08-21T12:00:00.000Z"));

    const response = await handleTemplateTriggerRequest(
      request({ template: "new-sender" }),
      dependenciesForRequest,
    );

    expect(response.status).toBe(200);
    expect(dependenciesForRequest.log).toHaveBeenCalledOnce();
    expect(Object.keys(dependenciesForRequest.log.mock.calls[0]?.[0] ?? {}).sort()).toEqual([
      "template",
      "timestamp",
    ]);
    expect(JSON.stringify(dependenciesForRequest.log.mock.calls[0])).not.toContain(
      "example.invalid",
    );
  });
});
