import { describe, expect, it, vi } from "vitest";

import { RELAY_MESSAGE_LIMIT_BYTES } from "../../src/features/relay";
import { handleRelayRequest } from "../../src/workers/relay";

describe("relay Worker", () => {
  it("exposes one bounded submission route and hands a control grant to Email", async () => {
    const control = {
      admit: vi.fn(async (_input: unknown) => ({
        outcome: "accepted" as const,
        sendId: "send-1",
        grant: {
          tenantId: "tenant-a",
          sendId: "send-1",
          from: "relay@sender.example.invalid",
          to: "operator@example.invalid",
          subject: "status",
          text: "message",
        },
      })),
      admitAggregateProof: vi.fn(),
      complete: vi.fn(async () => ({ outcome: "completed" as const })),
    };
    const send = vi.fn(async () => ({ messageId: "provider-1" }));
    const env = {
      RELAY_CONTROL: control,
      EMAIL: { send },
      RELAY_FROM_ADDRESS: "relay@sender.example.invalid",
    };

    const response = await handleRelayRequest(
      request("/v1/send", {
        from: "application@sender.example.invalid",
        to: "operator@example.invalid",
        subject: "status",
        text: "message",
      }),
      env,
    );

    expect(response.status).toBe(202);
    expect(control.admit).toHaveBeenCalledWith({
      presentedCredential: "relay.credential",
      from: "application@sender.example.invalid",
      to: "operator@example.invalid",
      subject: "status",
      text: "message",
      relayFromAddress: "relay@sender.example.invalid",
    });
    expect(control.admit.mock.calls[0]?.[0]).not.toHaveProperty("tenantId");
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ from: "relay@sender.example.invalid" }),
    );
    expect(control.complete).toHaveBeenCalledWith(
      expect.objectContaining({ providerMessageId: "provider-1" }),
    );
  });

  it("sends only the control-generated bounded aggregate proof attachment", async () => {
    const env = unavailableEnvironment();
    env.RELAY_CONTROL.admitAggregateProof.mockResolvedValue({
      outcome: "accepted",
      sendId: "send-proof",
      grant: {
        tenantId: "tenant-a",
        sendId: "send-proof",
        from: "relay@sender.example.invalid",
        to: "operator@example.invalid",
        subject: "Aggregate report proof",
        text: "This is a generated aggregate-report proof.",
        proofId: "proof-1",
        expectedExternalReportId: "relay-proof-1",
        attachment: {
          filename: "aggregate-report-proof.xml",
          type: "application/xml",
          content: "<feedback />",
        },
      },
    });
    env.RELAY_CONTROL.complete.mockResolvedValue({ outcome: "completed" });
    env.EMAIL.send.mockResolvedValue({ messageId: "provider-proof-1" });

    const response = await handleRelayRequest(request("/v1/proof/aggregate", {}), env);

    expect(response.status).toBe(202);
    expect(env.RELAY_CONTROL.admitAggregateProof).toHaveBeenCalledWith({
      presentedCredential: "relay.credential",
      relayFromAddress: "relay@sender.example.invalid",
    });
    expect(env.EMAIL.send).toHaveBeenCalledWith({
      from: "relay@sender.example.invalid",
      to: "operator@example.invalid",
      subject: "Aggregate report proof",
      text: "This is a generated aggregate-report proof.",
      attachments: [
        {
          disposition: "attachment",
          filename: "aggregate-report-proof.xml",
          type: "application/xml",
          content: "<feedback />",
        },
      ],
    });
    expect(env.RELAY_CONTROL.admit).not.toHaveBeenCalled();
    expect(env.RELAY_CONTROL.complete).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: "delivered",
        providerMessageId: "provider-proof-1",
      }),
    );
  });

  it("rejects every other method and path", async () => {
    const env = unavailableEnvironment();

    await expect(handleRelayRequest(request("/v1/other", {}), env)).resolves.toMatchObject({
      status: 404,
    });
    await expect(
      handleRelayRequest(
        new Request("https://relay.example.invalid/v1/send", { method: "GET" }),
        env,
      ),
    ).resolves.toMatchObject({ status: 404 });
  });

  it("enforces the request bound before calling control", async () => {
    const env = unavailableEnvironment();
    const response = await handleRelayRequest(
      request("/v1/send", {
        from: "a@sender.example.invalid",
        to: "operator@example.invalid",
        subject: "x",
        text: "x".repeat(RELAY_MESSAGE_LIMIT_BYTES),
      }),
      env,
    );

    expect(response.status).toBe(400);
    expect(env.RELAY_CONTROL.admit).not.toHaveBeenCalled();
  });

  it("answers a broken upload as an invalid request and lets go of the body", async () => {
    const env = unavailableEnvironment();
    const broken = new Request("https://relay.example.invalid/v1/send", {
      method: "POST",
      headers: { authorization: "Bearer relay.credential", "content-type": "application/json" },
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("{"));
        },
        pull(controller) {
          controller.error(new Error("synthetic connection loss"));
        },
      }),
      duplex: "half",
    } as RequestInit);

    const response = await handleRelayRequest(broken, env);

    expect(response.status).toBe(400);
    expect(env.RELAY_CONTROL.admit).not.toHaveBeenCalled();
    expect(broken.body?.locked).toBe(false);
  });

  it("does not accept raw MIME, XML, or generic attachments", async () => {
    const env = unavailableEnvironment();
    const response = await handleRelayRequest(
      request("/v1/send", {
        from: "a@sender.example.invalid",
        to: "operator@example.invalid",
        subject: "status",
        text: "message",
        rawMime: "From: attacker@example.invalid",
        xml: "<feedback />",
        attachments: ["arbitrary"],
      }),
      env,
    );

    expect(response.status).toBe(400);
    expect(env.RELAY_CONTROL.admit).not.toHaveBeenCalled();
  });

  it("rejects malformed UTF-8 before parsing relay JSON", async () => {
    const env = unavailableEnvironment();
    env.RELAY_CONTROL.admit.mockResolvedValue({ outcome: "unavailable" });
    const prefix = new TextEncoder().encode(
      '{"from":"a@sender.example.invalid","to":"operator@example.invalid","subject":"status","text":"',
    );
    const suffix = new TextEncoder().encode('"}');
    const body = new Uint8Array(prefix.length + 2 + suffix.length);
    body.set(prefix);
    body.set([0xc3, 0x28], prefix.length);
    body.set(suffix, prefix.length + 2);

    const response = await handleRelayRequest(
      new Request("https://relay.example.invalid/v1/send", {
        method: "POST",
        headers: { authorization: "Bearer relay.credential", "content-type": "application/json" },
        body,
      }),
      env,
    );

    expect(response.status).toBe(400);
    expect(env.RELAY_CONTROL.admit).not.toHaveBeenCalled();
  });

  it("does not let body cancellation override a valid bounded request", async () => {
    const env = unavailableEnvironment();
    env.RELAY_CONTROL.admit.mockResolvedValue({ outcome: "unavailable" });
    const bytes = new TextEncoder().encode(
      JSON.stringify({
        from: "a@sender.example.invalid",
        to: "operator@example.invalid",
        subject: "status",
        text: "message",
      }),
    );
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
      cancel() {
        return Promise.reject(new Error("synthetic cancel failure"));
      },
    });

    const response = await handleRelayRequest(
      new Request("https://relay.example.invalid/v1/send", {
        method: "POST",
        headers: { authorization: "Bearer relay.credential" },
        body,
        duplex: "half",
      } as RequestInit & { duplex: "half" }),
      env,
    );

    expect(response.status).toBe(503);
    expect(env.RELAY_CONTROL.admit).toHaveBeenCalledOnce();
  });

  it.each([
    ["E_RECIPIENT_NOT_ALLOWED", 422, "email-recipient-not-allowed"],
    ["E_RATE_LIMIT_EXCEEDED", 429, "email-rate-limited"],
  ])(
    "returns a definitive provider rejection for %s after persisting it",
    async (code, expectedStatus, expectedReason) => {
      const env = unavailableEnvironment();
      env.RELAY_CONTROL.admit.mockResolvedValue({
        outcome: "accepted",
        sendId: "send-1",
        grant: {
          tenantId: "tenant-a",
          sendId: "send-1",
          from: "relay@sender.example.invalid",
          to: "operator@example.invalid",
          subject: "status",
          text: "message",
        },
      });
      env.RELAY_CONTROL.complete.mockResolvedValue({ outcome: "completed" });
      env.EMAIL.send.mockRejectedValue(Object.assign(new Error("synthetic rejection"), { code }));

      const response = await handleRelayRequest(
        request("/v1/send", {
          from: "application@sender.example.invalid",
          to: "operator@example.invalid",
          subject: "status",
          text: "message",
        }),
        env,
      );

      expect(response.status).toBe(expectedStatus);
      await expect(response.json()).resolves.toEqual({
        error: "relay-delivery-rejected",
        reason: expectedReason,
      });
      expect(env.RELAY_CONTROL.complete).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: "delivery-failed", reason: expectedReason }),
      );
    },
  );
});

function request(path: string, body: Record<string, unknown>): Request {
  return new Request(`https://relay.example.invalid${path}`, {
    method: "POST",
    headers: {
      authorization: "Bearer relay.credential",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

function unavailableEnvironment() {
  return {
    RELAY_CONTROL: {
      admit: vi.fn(),
      admitAggregateProof: vi.fn(),
      complete: vi.fn(),
    },
    EMAIL: { send: vi.fn() },
    RELAY_FROM_ADDRESS: "relay@sender.example.invalid",
  };
}
