import type { SQLInputValue } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";

import { issueRelayCredential, RELAY_MESSAGE_LIMIT_BYTES } from "../../src/features/relay";
import { createD1RelayCredentialStore } from "../../src/features/relay/repository";
import relayWorker, { handleRelayRequest } from "../../src/workers/relay";
import RelayControlEntrypoint from "../../src/workers/relay-control";
import { migratedDatabase } from "../support/migrated-database";

const tenantId = "tenant-a";
const fromDomain = "sender.example.invalid";
const relayFromAddress = `relay@${fromDomain}`;
const submission = {
  from: `application@${fromDomain}`,
  to: "operator@example.invalid",
  subject: "status",
  text: "message",
};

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
    await expect(response.json()).resolves.toEqual({ error: "invalid-request" });
    expect(env.RELAY_CONTROL.admit).not.toHaveBeenCalled();
    expect(env.EMAIL.send).not.toHaveBeenCalled();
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
});

describe("relay Worker with control persistence", () => {
  it("uses the fixed sender, records provider acceptance, and counts it against the credential rate", async () => {
    using sqlite = migratedDatabase();
    const relay = await configuredRelay(sqlite);

    const accepted = await relay.submit({ to: submission.to.toUpperCase() });
    expect(accepted.status).toBe(202);
    const sendId = relay.attempts()[0]?.send_id;
    expect(sendId).toEqual(expect.any(String));
    await expect(accepted.json()).resolves.toEqual({
      submitted: true,
      sendId,
      providerAcceptance: "recorded",
    });
    expect(relay.send).toHaveBeenCalledExactlyOnceWith({ ...submission, from: relayFromAddress });

    const limited = await relay.submit();
    expect(limited.status).toBe(429);
    await expect(limited.json()).resolves.toEqual({ error: "relay-submission-rejected" });
    expect(relay.send).toHaveBeenCalledTimes(1);
    expect(relay.attempts()).toEqual([
      {
        send_id: sendId,
        outcome: "delivered",
        reason: "delivered",
        provider_message_id: "provider-1",
      },
      {
        send_id: expect.any(String),
        outcome: "rejected-rate-limit",
        reason: "credential-rate-limit-exhausted",
        provider_message_id: null,
      },
    ]);
  });

  it.each([
    {
      name: "unlisted destination",
      fields: { to: "unlisted@example.invalid" },
      reason: "from-or-envelope-not-allowed",
    },
    {
      name: "invalid destination",
      fields: { to: "not-an-address" },
      reason: "from-or-envelope-not-allowed",
    },
    {
      name: "unauthorised sender domain",
      fields: { from: "relay@other.example.invalid" },
      reason: "from-or-envelope-not-allowed",
    },
    {
      name: "mismatched configured sender",
      sender: "relay@other.example.invalid",
      reason: "configured-sender-not-authorized",
    },
    { name: "revoked credential", revoke: true, reason: "credential-revoked" },
  ] as const)("rejects $name before calling Email", async (input) => {
    using sqlite = migratedDatabase();
    const relay = await configuredRelay(sqlite, "sender" in input ? input.sender : undefined);
    if ("revoke" in input) await relay.revoke();

    const response = await relay.submit("fields" in input ? input.fields : undefined);
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "relay-submission-rejected" });
    expect(relay.send).not.toHaveBeenCalled();
    expect(relay.attempts()).toEqual([
      {
        send_id: expect.any(String),
        outcome: "rejected-policy",
        reason: input.reason,
        provider_message_id: null,
      },
    ]);
  });

  it.each([
    ["E_RECIPIENT_NOT_ALLOWED", 422, "email-recipient-not-allowed"],
    ["E_SENDER_NOT_VERIFIED", 422, "email-sender-not-available"],
    ["E_RATE_LIMIT_EXCEEDED", 429, "email-rate-limited"],
  ] as const)("records only a bounded failure category for %s", async (code, status, reason) => {
    using sqlite = migratedDatabase();
    const relay = await configuredRelay(sqlite);
    relay.send.mockRejectedValueOnce(
      Object.assign(new Error("synthetic provider detail"), { code }),
    );

    const response = await relay.submit();
    expect(response.status).toBe(status);
    await expect(response.json()).resolves.toEqual({ error: "relay-delivery-rejected", reason });
    expect(relay.attempts()).toEqual([
      {
        send_id: expect.any(String),
        outcome: "delivery-failed",
        reason,
        provider_message_id: null,
      },
    ]);
  });

  it.each([
    { name: "provider unavailable", code: "E_INTERNAL_SERVER_ERROR" },
    { name: "ambiguous delivery failure", code: "E_DELIVERY_FAILED" },
    { name: "unrecognised provider error", code: "UNRECOGNIZED_PROVIDER_CODE" },
    { name: "missing provider ID", messageId: "" },
    { name: "completion write failure" },
  ] as const)("leaves the reservation intact on $name", async (input) => {
    using sqlite = migratedDatabase();
    const relay = await configuredRelay(sqlite);
    if ("code" in input) {
      relay.send.mockRejectedValueOnce(
        Object.assign(new Error("synthetic provider detail"), { code: input.code }),
      );
    } else if ("messageId" in input) {
      relay.send.mockResolvedValueOnce({ messageId: input.messageId });
    } else {
      sqlite.exec(`CREATE TRIGGER fail_completion BEFORE UPDATE OF outcome ON relay_send
        BEGIN SELECT RAISE(ABORT, 'synthetic completion write failure'); END`);
    }

    const response = await relay.submit();
    expect(response.status).toBe(202);
    const attempts = relay.attempts();
    const sendId = attempts[0]?.send_id;
    await expect(response.json()).resolves.toEqual({
      submitted: true,
      sendId,
      deliveryState: "uncertain",
    });
    expect(relay.send).toHaveBeenCalledTimes(1);
    expect(attempts).toEqual([
      {
        send_id: expect.any(String),
        outcome: "accepted",
        reason: "admitted",
        provider_message_id: null,
      },
    ]);
  });
});

async function configuredRelay(
  sqlite: ReturnType<typeof migratedDatabase>,
  sender = relayFromAddress,
) {
  const at = "2026-01-01T00:00:00.000Z";
  sqlite
    .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
    .run(tenantId, "Synthetic relay tenant", at);
  sqlite
    .prepare(`INSERT INTO monitored_domain
    (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
    VALUES (?, ?, ?, 'central', 'fixture-token', 1)`)
    .run(tenantId, fromDomain, at);
  const database = {
    prepare(sql: string) {
      const statement = sqlite.prepare(sql);
      return {
        bind(...params: SQLInputValue[]) {
          return {
            first: async () => statement.get(...params) ?? null,
            run: async () => ({ meta: { changes: Number(statement.run(...params).changes) } }),
          };
        },
      };
    },
  } as never;
  const store = createD1RelayCredentialStore(database);
  const { credential, presentedCredential } = await issueRelayCredential({
    store,
    tenantId,
    fromDomain,
    envelopeAllowlist: [submission.to],
    rateLimitPerMinute: 1,
    now: () => new Date(at),
  });
  const send = vi.fn(async () => ({ messageId: "provider-1" }));
  const env = {
    EMAIL: { send },
    RELAY_CONTROL: new RelayControlEntrypoint({ props: {} } as never, { DB: database }),
    RELAY_FROM_ADDRESS: sender,
  };
  return {
    send,
    submit(fields?: Partial<typeof submission>) {
      return relayWorker.fetch(
        request("/v1/send", { ...submission, ...fields }, presentedCredential),
        env,
      );
    },
    revoke: () => store.revoke(tenantId, credential.credentialId, at),
    attempts: () =>
      sqlite
        .prepare(
          "SELECT send_id, outcome, reason, provider_message_id FROM relay_send ORDER BY outcome",
        )
        .all(),
  };
}

function request(
  path: string,
  body: Record<string, unknown>,
  credential = "relay.credential",
): Request {
  return new Request(`https://relay.example.invalid${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${credential}`,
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
