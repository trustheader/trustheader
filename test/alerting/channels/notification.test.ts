import { describe, expect, it, vi } from "vitest";

import {
  createAlertChannelDelivery as createBaseAlertChannelDelivery,
  createAlertDigestDelivery as createBaseAlertDigestDelivery,
  isValidAlertChannelTarget,
} from "../../../src/alerting/channels";
import { stableJson, verifyWebhookSignature } from "../../../src/alerting/channels/signature";
import { createChannelRateLimiter } from "../../../src/alerting/channels/rate-limit";
import { renderSlackAlert, renderSlackDigest } from "../../../src/alerting/channels/slack";
import { renderTeamsAlert, renderTeamsDigest } from "../../../src/alerting/channels/teams";
import type { AlertDispatchRequest } from "../../../src/alerting/engine";

const event: AlertDispatchRequest = {
  tenantId: "default",
  ruleId: 7,
  ruleType: "failure-spike-delivery-health",
  eventKey: "7:example.invalid:authentication-failure-spike",
  policyDomain: "example.invalid",
  eventType: "authentication-failure-spike",
  severity: "critical",
  detail: "private report detail must not enter chat rendering",
  delivery: "immediate",
  channelIds: ["primary"],
  dedupeWindowSeconds: 300,
};
const eventIdentity = { eventId: 41 } as const;
const approvedExternalHosts = new Set([
  "app.example.com",
  "hooks.example.com",
  "hooks.slack.com",
  "teams.example.com",
]);

function createAlertChannelDelivery(
  options: Omit<Parameters<typeof createBaseAlertChannelDelivery>[0], "approvedExternalHosts">,
) {
  return createBaseAlertChannelDelivery({ ...options, approvedExternalHosts });
}

function createAlertDigestDelivery(
  options: Omit<Parameters<typeof createBaseAlertDigestDelivery>[0], "approvedExternalHosts">,
) {
  return createBaseAlertDigestDelivery({ ...options, approvedExternalHosts });
}

describe("notification channel behaviour list", () => {
  it("renders no-report quiet-since detail for immediate and digest chat notifications", () => {
    const noReport = {
      ...event,
      ruleType: "no-report",
      eventType: "no-report",
      detail: JSON.stringify({ lastQualifyingReceivedAt: "2026-08-20T10:11:12.000Z" }),
    };
    const digest = {
      digestId: "digest-no-report",
      channelId: "primary",
      periodStart: "2026-08-20T00:00:00.000Z",
      periodEnd: "2026-08-21T00:00:00.000Z",
      attemptNumber: 0,
      lastAttemptAt: null,
      lastOutcome: null,
      members: [{ ...noReport, eventId: 1, createdAt: "2026-08-20T12:00:00.000Z" }],
    };

    expect(JSON.stringify(renderSlackAlert(noReport, "https://app.example.com/alerts"))).toContain(
      "Quiet since",
    );
    expect(
      JSON.stringify(
        renderTeamsAlert({ ...noReport, detail: "{}" }, "https://app.example.com/alerts"),
      ),
    ).toContain("Unavailable");
    expect(JSON.stringify(renderSlackDigest(digest, "https://app.example.com/alerts"))).toContain(
      "quiet since 2026-08-20T10:11:12.000Z",
    );
    expect(JSON.stringify(renderTeamsDigest(digest, "https://app.example.com/alerts"))).toContain(
      "quiet since 2026-08-20T10:11:12.000Z",
    );
  });

  it.each([
    ["http://hooks.example.com/incoming", false],
    ["https://hooks.example.com:444/incoming", false],
    ["https://user:password@hooks.example.com/incoming", false],
    ["https://hooks.local/incoming", false],
    ["https://hooks.example.invalid/incoming", false],
    ["https://hooks.example.internal/incoming", false],
    ["https://localhost/incoming", false],
    ["https://hooks.home.arpa/incoming", false],
    ["https://hooks.example/incoming", false],
    ["https://127.0.0.1/incoming", false],
    ["https://[::1]/incoming", false],
    ["https://2130706433/incoming", false],
    ["https://0x7f000001/incoming", false],
    ["https://127.1/incoming", false],
    ["https://hooks.example.com/incoming", true],
    ["https://hooks.example.com:443/incoming", true],
  ] as const)("validates target %s as %s", (target, expected) => {
    expect(isValidAlertChannelTarget("webhook", target)).toBe(expected);
    expect(isValidAlertChannelTarget("slack", target)).toBe(expected);
    expect(isValidAlertChannelTarget("teams", target)).toBe(expected);
  });

  it("canonicalises JSON before signing and verifies only the exact body", async () => {
    const first = stableJson({
      severity: "critical",
      nested: { z: 2, a: 1 },
      eventType: "condition",
    });
    const second = stableJson({
      eventType: "condition",
      nested: { a: 1, z: 2 },
      severity: "critical",
    });

    expect(first).toBe(second);
    expect(first).toBe('{"eventType":"condition","nested":{"a":1,"z":2},"severity":"critical"}');

    const delivery = createAlertChannelDelivery({
      channels: channelStore({
        channelId: "primary",
        kind: "webhook",
        enabled: true,
        target: "https://hooks.example.com/incoming",
      }),
      request: () => Promise.resolve(new Response(null, { status: 204 })),
      email: rejectingEmail(),
      emailFrom: "alerts@example.invalid",
      webhookSigningSecret: "test-signing-secret",
      alertHref: "https://app.example.com/alerts",
    });

    let init: RequestInit | undefined;
    const request = vi.fn((_input: Parameters<typeof fetch>[0], requestInit?: RequestInit) => {
      init = requestInit;
      return Promise.resolve(new Response(null, { status: 204 }));
    });
    const signedDelivery = createAlertChannelDelivery({
      channels: channelStore({
        channelId: "primary",
        kind: "webhook",
        enabled: true,
        target: "https://hooks.example.com/incoming",
      }),
      request,
      email: rejectingEmail(),
      emailFrom: "alerts@example.invalid",
      webhookSigningSecret: "test-signing-secret",
      alertHref: "https://app.example.com/alerts",
    });

    await expect(delivery.deliver("primary", event, eventIdentity)).resolves.toMatchObject({
      outcome: "delivered",
    });
    await signedDelivery.deliver("primary", event, eventIdentity);
    const body = requestBody(init);
    expect(JSON.parse(body)).toMatchObject({
      eventId: 41,
      notificationId: "event:41",
    });
    const signature = new Headers(init?.headers).get("x-trustheader-signature");
    expect(signature).not.toBeNull();
    expect(await verifyWebhookSignature(body, signature ?? "", "test-signing-secret")).toBe(true);
    expect(
      await verifyWebhookSignature(`${body}.tampered`, signature ?? "", "test-signing-secret"),
    ).toBe(false);
  });

  it("posts a signed generic webhook once and never reads its response body", async () => {
    const response = new Response("untrusted response body", { status: 200 });
    const bodyReader = vi.spyOn(response, "text");
    const request = vi.fn(() => Promise.resolve(response));
    const delivery = createAlertChannelDelivery({
      channels: channelStore({
        channelId: "primary",
        kind: "webhook",
        enabled: true,
        target: "https://hooks.example.com/incoming",
      }),
      request,
      email: rejectingEmail(),
      emailFrom: "alerts@example.invalid",
      webhookSigningSecret: "test-signing-secret",
      alertHref: "https://app.example.com/alerts",
    });

    await expect(delivery.deliver("primary", event, eventIdentity)).resolves.toEqual({
      outcome: "delivered",
      statusCode: 200,
      detail: null,
    });
    expect(request).toHaveBeenCalledTimes(1);
    expect(bodyReader).not.toHaveBeenCalled();
  });

  it.each([undefined, ""] as const)(
    "fails closed instead of sending an unsigned generic webhook with secret %j",
    async (webhookSigningSecret) => {
      const request = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
      const delivery = createAlertChannelDelivery({
        channels: channelStore({
          channelId: "primary",
          kind: "webhook",
          enabled: true,
          target: "https://hooks.example.com/incoming",
        }),
        request,
        email: rejectingEmail(),
        emailFrom: "alerts@example.invalid",
        ...(webhookSigningSecret === undefined ? {} : { webhookSigningSecret }),
      });

      await expect(delivery.deliver("primary", event, eventIdentity)).resolves.toEqual({
        outcome: "permanent-failure",
        statusCode: null,
        detail: "Webhook signing is not configured.",
      });
      expect(request).not.toHaveBeenCalled();
    },
  );

  it("names Cloudflare error 1024 as a permanent destination failure", async () => {
    const request = vi.fn(() =>
      Promise.reject(Object.assign(new Error("platform refusal"), { code: 1024 })),
    );
    const delivery = createAlertChannelDelivery({
      channels: channelStore({
        channelId: "primary",
        kind: "webhook",
        enabled: true,
        target: "https://hooks.example.com/incoming",
      }),
      request,
      email: rejectingEmail(),
      emailFrom: "alerts@example.invalid",
      webhookSigningSecret: "test-signing-secret",
    });

    await expect(delivery.deliver("primary", event, eventIdentity)).resolves.toEqual({
      outcome: "permanent-failure",
      statusCode: null,
      detail: "Cloudflare error 1024: destination is not reachable from this runtime.",
    });
  });

  it.each([
    [408, "retryable-failure"],
    [429, "retryable-failure"],
    [500, "retryable-failure"],
    [302, "permanent-failure"],
    [400, "permanent-failure"],
  ] as const)("classifies HTTP %i as %s without an inline retry", async (status, outcome) => {
    const request = vi.fn(() => Promise.resolve(new Response(null, { status })));
    const delivery = createAlertChannelDelivery({
      channels: channelStore({
        channelId: "primary",
        kind: "webhook",
        enabled: true,
        target: "https://hooks.example.com/incoming",
      }),
      request,
      email: rejectingEmail(),
      emailFrom: "alerts@example.invalid",
      webhookSigningSecret: "test-signing-secret",
    });

    await expect(delivery.deliver("primary", event, eventIdentity)).resolves.toMatchObject({
      outcome,
      statusCode: status,
    });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("renders a scannable Slack message with a product action link", async () => {
    let body = "";
    const request = vi.fn((_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      body = requestBody(init);
      return Promise.resolve(new Response(null, { status: 200 }));
    });
    const delivery = createAlertChannelDelivery({
      channels: channelStore({
        channelId: "primary",
        kind: "slack",
        enabled: true,
        target: "https://hooks.slack.com/services/T000/B000/secret",
      }),
      request,
      email: rejectingEmail(),
      emailFrom: "alerts@example.invalid",
      chatCeiling: allowingChatCeiling(),
      alertHref: "https://app.example.com/alerts",
    });

    await expect(delivery.deliver("primary", event, eventIdentity)).resolves.toMatchObject({
      outcome: "delivered",
      statusCode: 200,
    });
    const payload = JSON.parse(body) as {
      text: string;
      blocks: readonly {
        type: string;
        elements?: readonly { url?: string }[];
      }[];
    };
    expect(payload.text).toContain("Slack");
    expect(payload.text).toContain("Authentication Failure Spike");
    expect(payload.text).toContain("example.invalid");
    expect(JSON.stringify(payload)).toContain("https://app.example.com/alerts");
    expect(JSON.stringify(payload)).not.toContain(event.detail ?? "");
  });

  it("renders a Teams Workflows Adaptive Card when the email sender is unconfigured", async () => {
    let body = "";
    const request = vi.fn((_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      body = requestBody(init);
      return Promise.resolve(new Response(null, { status: 200 }));
    });
    const delivery = createAlertChannelDelivery({
      channels: channelStore({
        channelId: "primary",
        kind: "teams",
        enabled: true,
        target: "https://teams.example.com/incoming",
      }),
      request,
      email: rejectingEmail(),
      emailFrom: "",
      chatCeiling: allowingChatCeiling(),
      alertHref: "https://app.example.com/alerts",
    });

    await expect(delivery.deliver("primary", event, eventIdentity)).resolves.toMatchObject({
      outcome: "delivered",
      statusCode: 200,
    });
    const payload = JSON.parse(body) as {
      type: string;
      attachments: readonly {
        contentType: string;
        contentUrl: null;
        content: {
          type: string;
          actions: readonly { type: string; url: string }[];
        };
      }[];
    };
    expect(payload.type).toBe("message");
    expect(payload.attachments[0]?.contentType).toBe("application/vnd.microsoft.card.adaptive");
    expect(payload.attachments[0]?.content.type).toBe("AdaptiveCard");
    expect(payload.attachments[0]?.content.actions[0]?.url).toBe("https://app.example.com/alerts");
  });

  it.each([
    ["slack", undefined],
    ["slack", "/alerts"],
    ["teams", undefined],
    ["teams", "/alerts"],
  ] as const)("omits the %s product action when alertHref is %j", async (kind, alertHref) => {
    let body = "";
    const delivery = createAlertChannelDelivery({
      channels: channelStore({
        channelId: "primary",
        kind,
        enabled: true,
        target:
          kind === "slack"
            ? "https://hooks.slack.com/services/T000/B000/secret"
            : "https://teams.example.com/incoming",
      }),
      request: (_input, init) => {
        body = requestBody(init);
        return Promise.resolve(new Response(null, { status: 200 }));
      },
      email: rejectingEmail(),
      emailFrom: "alerts@example.invalid",
      chatCeiling: allowingChatCeiling(),
      ...(alertHref === undefined ? {} : { alertHref }),
    });

    await expect(delivery.deliver("primary", event, eventIdentity)).resolves.toMatchObject({
      outcome: "delivered",
    });
    expect(body).not.toContain("/alerts");
    expect(body).not.toContain("Action.OpenUrl");
    expect(body).not.toContain("open-trustheader");
    expect(body).not.toContain("Open in TrustHeader");
  });

  it("bounds chat storm output and releases the window at the time boundary", async () => {
    let nowMs = 1_000;
    const request = vi.fn(() => Promise.resolve(new Response(null, { status: 200 })));
    const delivery = createAlertChannelDelivery({
      channels: channelStore({
        channelId: "primary",
        kind: "slack",
        enabled: true,
        target: "https://hooks.slack.com/services/T000/B000/secret",
      }),
      request,
      email: rejectingEmail(),
      emailFrom: "alerts@example.invalid",
      chatCeiling: allowingChatCeiling(),
      now: () => new Date(nowMs),
      rateLimit: { maxPerWindow: 1, windowMs: 1_000 },
    });

    await expect(delivery.deliver("primary", event, eventIdentity)).resolves.toMatchObject({
      outcome: "delivered",
    });
    await expect(delivery.deliver("primary", event, eventIdentity)).resolves.toEqual({
      outcome: "retryable-failure",
      statusCode: null,
      detail: "Slack notifications are rate limited; retry will be coordinated.",
    });
    nowMs += 1_000;
    await expect(delivery.deliver("primary", event, eventIdentity)).resolves.toMatchObject({
      outcome: "delivered",
    });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("delivers a Teams digest through the same bounded outbound adapter", async () => {
    let body = "";
    const request = vi.fn((_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      body = requestBody(init);
      return Promise.resolve(new Response(null, { status: 204 }));
    });
    const delivery = createAlertDigestDelivery({
      channels: channelStore({
        channelId: "primary",
        kind: "teams",
        enabled: true,
        target: "https://teams.example.com/incoming",
      }),
      request,
      email: rejectingEmail(),
      emailFrom: "alerts@example.invalid",
      tenantId: "default",
      chatCeiling: allowingChatCeiling(),
      alertHref: "https://app.example.com/alerts",
    });

    await expect(
      delivery.deliver({
        digestId: "digest-1",
        channelId: "primary",
        periodStart: "2026-08-19T00:00:00.000Z",
        periodEnd: "2026-08-20T00:00:00.000Z",
        attemptNumber: 0,
        lastAttemptAt: null,
        lastOutcome: null,
        members: [
          {
            eventId: 7,
            ruleType: event.ruleType,
            policyDomain: event.policyDomain,
            eventType: event.eventType,
            severity: event.severity,
            detail: event.detail,
            createdAt: "2026-08-19T12:00:00.000Z",
          },
        ],
      }),
    ).resolves.toMatchObject({ outcome: "delivered", statusCode: 204 });
    expect(body).toContain("Microsoft Teams");
    expect(body).toContain("https://app.example.com/alerts");
  });

  it("keeps a maximum-sized Slack digest section within the platform limit", async () => {
    let body = "";
    const request = vi.fn((_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      body = requestBody(init);
      return Promise.resolve(new Response(null, { status: 200 }));
    });
    const delivery = createAlertDigestDelivery({
      channels: channelStore({
        channelId: "primary",
        kind: "slack",
        enabled: true,
        target: "https://hooks.slack.com/services/T000/B000/secret",
      }),
      request,
      email: rejectingEmail(),
      emailFrom: "",
      tenantId: "default",
      chatCeiling: allowingChatCeiling(),
      alertHref: "https://app.example.com/alerts",
    });
    const longDomain = `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(57)}`;

    await expect(
      delivery.deliver({
        digestId: "digest-slack-limit",
        channelId: "primary",
        periodStart: "2026-08-19T00:00:00.000Z",
        periodEnd: "2026-08-20T00:00:00.000Z",
        attemptNumber: 0,
        lastAttemptAt: null,
        lastOutcome: null,
        members: Array.from({ length: 20 }, (_, index) => ({
          eventId: index + 1,
          ruleType: event.ruleType,
          policyDomain: longDomain,
          eventType: `event-${"x".repeat(120)}-${String(index)}`,
          severity: event.severity,
          detail: event.detail,
          createdAt: "2026-08-19T12:00:00.000Z",
        })),
      }),
    ).resolves.toMatchObject({ outcome: "delivered", statusCode: 200 });

    const payload = JSON.parse(body) as {
      blocks: readonly { type: string; text?: { text: string } }[];
    };
    const memberSection = payload.blocks.find(
      (block) => block.type === "section" && block.text?.text.startsWith("• "),
    );
    expect(memberSection?.text?.text.length).toBeLessThanOrEqual(3_000);
    expect(memberSection?.text?.text).toContain("additional alerts");
  });

  it("uses singular copy when a Slack digest omits one alert", () => {
    const payload = renderSlackDigest(
      {
        digestId: "digest-singular",
        channelId: "primary",
        periodStart: "2026-08-19T00:00:00.000Z",
        periodEnd: "2026-08-20T00:00:00.000Z",
        attemptNumber: 0,
        lastAttemptAt: null,
        lastOutcome: null,
        members: Array.from({ length: 21 }, (_, index) => ({
          eventId: index + 1,
          ruleType: event.ruleType,
          policyDomain: event.policyDomain,
          eventType: event.eventType,
          severity: event.severity,
          detail: null,
          createdAt: "2026-08-19T12:00:00.000Z",
        })),
      },
      "https://app.example.com/alerts",
    );

    expect(JSON.stringify(payload)).toContain("1 additional alert is in TrustHeader.");
  });

  it("keeps a recently reset rate-limit window when capacity is reclaimed", () => {
    const limiter = createChannelRateLimiter({
      maxPerWindow: 1,
      windowMs: 1_000,
    });
    for (let index = 0; index < 256; index += 1) {
      expect(limiter.allow(`channel-${String(index)}`, 0)).toBe(true);
    }

    expect(limiter.allow("channel-0", 1_000)).toBe(true);
    expect(limiter.allow("channel-256", 1_000)).toBe(true);

    expect(limiter.allow("channel-0", 1_000)).toBe(false);
  });
});

function channelStore(channel: {
  readonly channelId: string;
  readonly kind: "webhook" | "slack" | "teams";
  readonly enabled: boolean;
  readonly target: string;
}) {
  return {
    find(tenantId: string, channelId: string) {
      expect(tenantId).toBe("default");
      return Promise.resolve(channelId === channel.channelId ? channel : null);
    },
  };
}

function rejectingEmail() {
  return { send: () => Promise.reject(new Error("email must not run")) };
}

function allowingChatCeiling() {
  return { reserve: () => Promise.resolve(true) };
}

function requestBody(init: RequestInit | undefined): string {
  if (typeof init?.body !== "string") throw new Error("request body was not JSON");
  return init.body;
}
