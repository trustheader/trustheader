import { describe, expect, it, vi } from "vitest";

import {
  type AlertChannelTarget,
  createAlertChannelRelayMailer,
  createAlertChannelTargetStore,
  createAlertChannelTestDelivery,
  createAlertChannelDelivery as createBaseAlertChannelDelivery,
  createAlertDigestDelivery as createBaseAlertDigestDelivery,
} from "../../src/alerting/channels";
import type { AlertDispatchRequest } from "../../src/alerting/engine";

const event: AlertDispatchRequest = {
  tenantId: "default",
  ruleId: 1,
  ruleType: "synthetic",
  eventKey: "1:example.invalid:condition",
  policyDomain: "example.invalid",
  eventType: "condition",
  severity: "critical",
  detail: "Synthetic detail.",
  delivery: "immediate",
  channelIds: ["primary"],
  dedupeWindowSeconds: 300,
};
const eventIdentity = { eventId: 41 } as const;
const approvedExternalHosts = new Set(["fc.example.com", "hooks.example.com"]);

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

describe("alert channel delivery", () => {
  it("keeps relay sender and destination validation inside the channel boundary", async () => {
    const send = vi.fn(() => Promise.resolve({ messageId: "relay-message" }));
    const mailer = createAlertChannelRelayMailer({
      email: { send },
      emailFrom: "relay@reports.example.invalid",
    });

    await expect(
      mailer.send({
        from: "relay@reports.example.invalid",
        to: "operator@example.invalid",
        subject: "Relay proof",
        text: "Bounded message",
      }),
    ).resolves.toEqual({ messageId: "relay-message" });
    await expect(
      mailer.send({
        from: "attacker@example.invalid",
        to: "operator@example.invalid",
        subject: "Relay proof",
        text: "Bounded message",
      }),
    ).rejects.toThrow("outside the configured sending identity");
    await expect(
      mailer.send({
        from: "relay@reports.example.invalid",
        to: "not-an-address",
        subject: "Relay proof",
        text: "Bounded message",
      }),
    ).rejects.toThrow("destination is invalid");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("loads a channel with the tenant bound first and rejects a foreign row", async () => {
    const first = vi.fn(() =>
      Promise.resolve({
        tenant_id: "foreign",
        channel_id: "primary",
        kind: "webhook",
        enabled: 1,
        target: "https://hooks.example.com/private",
      }),
    );
    const store = createAlertChannelTargetStore({ first });

    await expect(store.find("default", "primary")).rejects.toThrow("tenant boundary");
    expect(first).toHaveBeenCalledWith(expect.objectContaining({ params: ["default", "primary"] }));
  });

  it("posts a bounded webhook without following redirects", async () => {
    let requestedInit: Parameters<typeof fetch>[1];
    const request = vi.fn(
      (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        requestedInit = init;
        return Promise.resolve(new Response(null, { status: 204 }));
      },
    );
    const delivery = createAlertChannelDelivery({
      channels: channelStore({
        channelId: "primary",
        kind: "webhook",
        enabled: true,
        target: "https://hooks.example.com/private",
      }),
      request,
      email: rejectingEmail(),
      emailFrom: "alerts@example.invalid",
      webhookSigningSecret: "test-signing-secret",
    });

    await expect(delivery.deliver("primary", event, eventIdentity)).resolves.toEqual({
      outcome: "delivered",
      statusCode: 204,
      detail: null,
    });
    expect(request.mock.calls[0]?.[0]).toBe("https://hooks.example.com/private");
    expect(requestedInit?.method).toBe("POST");
    expect(requestedInit?.redirect).toBe("manual");
    expect(requestedInit?.signal).toBeInstanceOf(AbortSignal);
    const headers = new Headers(requestedInit?.headers);
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get("x-trustheader-signature")).toMatch(/^sha256=[0-9a-f]{64}$/u);
  });

  it.each([
    [429, "retryable-failure"],
    [503, "retryable-failure"],
    [400, "permanent-failure"],
  ] as const)("classifies webhook status %i as %s", async (status, outcome) => {
    const delivery = createAlertChannelDelivery({
      channels: channelStore({
        channelId: "primary",
        kind: "webhook",
        enabled: true,
        target: "https://hooks.example.com/private",
      }),
      request: () => Promise.resolve(new Response(null, { status })),
      email: rejectingEmail(),
      emailFrom: "alerts@example.invalid",
      webhookSigningSecret: "test-signing-secret",
    });

    await expect(delivery.deliver("primary", event, eventIdentity)).resolves.toEqual({
      outcome,
      statusCode: status,
      detail: `Delivery channel returned HTTP ${String(status)}.`,
    });
  });

  it("sends email only through the configured binding", async () => {
    const sentMessages: (EmailMessage | EmailMessageBuilder)[] = [];
    const send = vi.fn((message: EmailMessage | EmailMessageBuilder) => {
      sentMessages.push(message);
      return Promise.resolve({ messageId: "message-1" });
    });
    const request = vi.fn(() => Promise.reject(new Error("fetch must not run")));
    const delivery = createAlertChannelDelivery({
      channels: channelStore({
        channelId: "primary",
        kind: "email",
        enabled: true,
        target: "operator@example.invalid",
      }),
      request,
      email: { send },
      emailFrom: "alerts@example.invalid",
      alertHref: "https://app.example.invalid/alerts",
    });

    await expect(delivery.deliver("primary", event, eventIdentity)).resolves.toEqual({
      outcome: "delivered",
      statusCode: null,
      detail: null,
    });
    expect(request).not.toHaveBeenCalled();
    const sentMessage = sentMessages[0];
    if (sentMessage === undefined || !("subject" in sentMessage)) {
      throw new Error("email builder was not used");
    }
    expect(sentMessage.from).toBe("alerts@example.invalid");
    expect(sentMessage.to).toBe("operator@example.invalid");
    expect(sentMessage.subject).toContain("TrustHeader");
    expect(sentMessage.text).toContain("Event type: condition");
    expect(sentMessage.text).not.toContain("Synthetic detail.");
    expect(sentMessage.html).toContain("TrustHeader");
    expect(sentMessage.html).toContain('href="https://app.example.invalid/alerts');
    expect(sentMessage.html).not.toContain('href="/');
  });

  it.each([
    ["dns-record-drift", "Review alert", "tab=history&policyDomain=example.invalid"],
    ["condition", "Review alert", "tab=history&policyDomain=example.invalid"],
    ["channel-test", "View alert settings", "tab=channels"],
  ])("links %s email actions to the matching alert view", async (eventType, action, query) => {
    const send = vi.fn((_message: EmailMessage | EmailMessageBuilder) =>
      Promise.resolve({ messageId: "message-1" }),
    );
    const delivery = createAlertChannelDelivery({
      channels: channelStore({
        channelId: "primary",
        kind: "email",
        enabled: true,
        target: "operator@example.invalid",
      }),
      email: { send },
      emailFrom: "alerts@example.invalid",
      alertHref: "https://app.example.invalid/alerts",
    });
    await delivery.deliver(
      "primary",
      {
        ...event,
        eventType,
        policyDomain: eventType === "channel-test" ? null : event.policyDomain,
      },
      eventIdentity,
    );
    const message = send.mock.calls[0]?.[0];
    if (message === undefined || !("subject" in message)) throw new Error("No alert email sent");
    const base = "https://app.example.invalid/alerts";
    expect(message.text).toContain(`${action}: ${base}?${query}`);
    expect(message.html).toContain(`href="${base}?${query.replaceAll("&", "&amp;")}"`);
    expect(message.text).toContain(`Manage alert settings: ${base}?tab=rules`);
    expect(message.html).toContain(`href="${base}?tab=rules"`);
  });

  it("surfaces a restricted-recipient binding rejection as permanent", async () => {
    const error = Object.assign(new Error("do not expose provider detail"), {
      code: "E_RECIPIENT_NOT_ALLOWED",
    });
    const delivery = createAlertChannelDelivery({
      channels: channelStore({
        channelId: "primary",
        kind: "email",
        enabled: true,
        target: "not-allowed@example.invalid",
      }),
      email: { send: () => Promise.reject(error) },
      emailFrom: "alerts@example.invalid",
    });

    await expect(delivery.deliver("primary", event, eventIdentity)).resolves.toEqual({
      outcome: "permanent-failure",
      statusCode: null,
      detail: "Email recipient is not permitted by the send binding.",
    });
  });

  it.each([
    ["E_RATE_LIMIT_EXCEEDED", "retryable-failure"],
    ["E_INTERNAL_SERVER_ERROR", "retryable-failure"],
    ["E_SENDER_NOT_VERIFIED", "permanent-failure"],
    ["E_CONTENT_TOO_LARGE", "permanent-failure"],
  ] as const)("classifies email error %s as %s", async (code, outcome) => {
    const delivery = createAlertChannelDelivery({
      channels: channelStore({
        channelId: "primary",
        kind: "email",
        enabled: true,
        target: "operator@example.invalid",
      }),
      email: {
        send: () => Promise.reject(Object.assign(new Error("provider"), { code })),
      },
      emailFrom: "alerts@example.invalid",
    });

    await expect(delivery.deliver("primary", event, eventIdentity)).resolves.toMatchObject({
      outcome,
      statusCode: null,
    });
  });

  it("sends a rendered daily digest to exactly its snapshotted channel", async () => {
    const sentMessages: (EmailMessage | EmailMessageBuilder)[] = [];
    const send = vi.fn((message: EmailMessage | EmailMessageBuilder) => {
      sentMessages.push(message);
      return Promise.resolve({ messageId: "digest-message" });
    });
    const delivery = createAlertDigestDelivery({
      channels: channelStore({
        channelId: "primary",
        kind: "email",
        enabled: true,
        target: "operator@example.invalid",
      }),
      email: { send },
      emailFrom: "alerts@example.invalid",
      tenantId: "default",
      alertHref: "https://app.example.invalid/alerts",
    });

    await expect(
      delivery.deliver({
        digestId: "digest-1",
        channelId: "primary",
        periodStart: "2026-08-18T03:00:00.000Z",
        periodEnd: "2026-08-19T03:00:00.000Z",
        attemptNumber: 0,
        lastAttemptAt: null,
        lastOutcome: null,
        members: [
          {
            eventId: 1,
            ruleType: "failure-spike-delivery-health",
            policyDomain: "example.invalid",
            eventType: "authentication-failure-spike",
            severity: "warn",
            detail: "must stay in the application",
            createdAt: "2026-08-18T12:00:00.000Z",
          },
        ],
      }),
    ).resolves.toEqual({
      outcome: "delivered",
      statusCode: null,
      detail: null,
    });
    const message = sentMessages[0];
    if (message === undefined || !("subject" in message)) {
      throw new Error("email builder was not used");
    }
    expect(message.to).toBe("operator@example.invalid");
    expect(message.subject).toContain("daily");
    expect(message.text).toContain("example.invalid");
    expect(message.text).not.toContain("must stay in the application");
    expect(message.html).toContain('href="https://app.example.invalid/alerts?tab=rules"');
    expect(message.html).not.toContain('href="/');
  });

  it("reports a missing channel without exposing any target", async () => {
    const delivery = createAlertChannelDelivery({
      channels: { find: () => Promise.resolve(null) },
      request: vi.fn(),
      email: rejectingEmail(),
      emailFrom: "alerts@example.invalid",
    });

    await expect(delivery.deliver("missing", event, eventIdentity)).resolves.toEqual({
      outcome: "permanent-failure",
      statusCode: null,
      detail: "Delivery channel missing does not exist.",
    });
  });

  it.each(["slack", "teams"] as const)(
    "delivers a %s notification through its incoming webhook",
    async (kind) => {
      const request = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
      const delivery = createAlertChannelDelivery({
        channels: channelStore({
          channelId: "primary",
          kind,
          enabled: true,
          target: "https://hooks.example.com/private",
        }),
        request,
        email: rejectingEmail(),
        emailFrom: "alerts@example.invalid",
        chatCeiling: allowingChatCeiling(),
      });

      await expect(delivery.deliver("primary", event, eventIdentity)).resolves.toEqual({
        outcome: "delivered",
        statusCode: 204,
        detail: null,
      });
      expect(request).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    "http://hooks.example.invalid/private",
    "https://127.0.0.1/private",
    "https://169.254.169.254/private",
    "https://[::1]/private",
    "https://[fe80::1]/private",
    "https://[::ffff:7f00:1]/private",
  ])("rejects an unsafe stored webhook target before fetch: %s", async (target) => {
    const request = vi.fn();
    const delivery = createAlertChannelDelivery({
      channels: channelStore({
        channelId: "primary",
        kind: "webhook",
        enabled: true,
        target,
      }),
      request,
      email: rejectingEmail(),
      emailFrom: "alerts@example.invalid",
    });

    await expect(delivery.deliver("primary", event, eventIdentity)).resolves.toEqual({
      outcome: "permanent-failure",
      statusCode: null,
      detail: "Delivery channel primary has an unsafe target.",
    });
    expect(request).not.toHaveBeenCalled();
  });

  it("re-reads approval before an enabled historical channel can send", async () => {
    const request = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
    const delivery = createAlertChannelDelivery({
      channels: channelStore({
        channelId: "public-echo",
        kind: "webhook",
        enabled: true,
        target: "https://public-echo.example.com/alert",
      }),
      request,
      email: rejectingEmail(),
      emailFrom: "alerts@example.invalid",
      webhookSigningSecret: "test-signing-secret",
    });

    await expect(delivery.deliver("public-echo", event, eventIdentity)).resolves.toEqual({
      outcome: "permanent-failure",
      statusCode: null,
      detail: "Delivery channel public-echo has an unsafe target.",
    });
    expect(request).not.toHaveBeenCalled();
  });

  it("leaves a disabled historical channel retained without attempting delivery", async () => {
    const request = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
    const delivery = createAlertChannelDelivery({
      channels: channelStore({
        channelId: "public-echo",
        kind: "webhook",
        enabled: false,
        target: "https://public-echo.example.com/alert",
      }),
      request,
      email: rejectingEmail(),
      emailFrom: "alerts@example.invalid",
      webhookSigningSecret: "test-signing-secret",
    });

    await expect(delivery.deliver("public-echo", event, eventIdentity)).resolves.toEqual({
      outcome: "permanent-failure",
      statusCode: null,
      detail: "Delivery channel public-echo is disabled.",
    });
    expect(request).not.toHaveBeenCalled();
  });

  it("does not mistake a public hostname prefix for an IPv6 literal", async () => {
    const request = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
    const delivery = createAlertChannelDelivery({
      channels: channelStore({
        channelId: "primary",
        kind: "webhook",
        enabled: true,
        target: "https://fc.example.com/private",
      }),
      request,
      email: rejectingEmail(),
      emailFrom: "alerts@example.invalid",
      webhookSigningSecret: "test-signing-secret",
    });

    await expect(delivery.deliver("primary", event, eventIdentity)).resolves.toMatchObject({
      outcome: "delivered",
    });
  });

  it("tests the real adapter and appends only a parentless attempt", async () => {
    const attempts: unknown[] = [];
    let body = "";
    const delivery = createAlertChannelDelivery({
      channels: channelStore({
        channelId: "primary",
        kind: "webhook",
        enabled: true,
        target: "https://hooks.example.com/private",
      }),
      request: (_input, init) => {
        if (typeof init?.body === "string") body = init.body;
        return Promise.resolve(new Response(null, { status: 204 }));
      },
      email: rejectingEmail(),
      emailFrom: "alerts@example.invalid",
      webhookSigningSecret: "test-signing-secret",
    });
    const testDelivery = createAlertChannelTestDelivery({
      delivery,
      attempts: {
        appendAttempt(_tenantId, attempt) {
          attempts.push(attempt);
          return Promise.resolve(attempt);
        },
      },
      now: () => new Date("2026-08-19T12:00:00.000Z"),
      id: () => "test-attempt-1",
    });

    await expect(testDelivery.test("default", { channelId: "primary" })).resolves.toMatchObject({
      attemptId: "test-attempt-1",
      eventId: null,
      digestId: null,
      channelId: "primary",
      attemptNumber: 1,
      outcome: "delivered",
    });
    expect(attempts).toHaveLength(1);
    expect(JSON.parse(body)).toMatchObject({
      eventId: null,
      notificationId: "channel-test:test-attempt-1",
    });
  });
});

function channelStore(channel: AlertChannelTarget) {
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
