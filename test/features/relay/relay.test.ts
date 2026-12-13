import { describe, expect, it, vi } from "vitest";

import {
  authenticateRelayCredential,
  issueRelayCredential,
  RELAY_MESSAGE_LIMIT_BYTES,
  type RelayCredential,
  type RelayCredentialStore,
  type RelayDeliveryFailureReason,
  type RelaySendAttempt,
  rotateRelayCredential,
  submitRelayMessage,
} from "../../../src/features/relay";
import { createD1RelayCredentialStore } from "../../../src/features/relay/repository";

const tenantId = "tenant-a";
const fromDomain = "sender.example.invalid";
const recipient = "operator@example.invalid";

function bytes(value: ArrayBuffer | ArrayBufferView): Uint8Array {
  return value instanceof ArrayBuffer
    ? new Uint8Array(value)
    : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
}

describe("relay credentials", () => {
  it("uses the Workers timing-safe primitive for credential comparison", async () => {
    const store = memoryStore();
    const issued = await issue(store);
    const subtle = crypto.subtle as SubtleCrypto & {
      timingSafeEqual?: (
        left: ArrayBuffer | ArrayBufferView,
        right: ArrayBuffer | ArrayBufferView,
      ) => boolean;
    };
    const original = subtle.timingSafeEqual;
    const timingSafeEqual = vi.fn(function (
      this: SubtleCrypto,
      left: ArrayBuffer | ArrayBufferView,
      right: ArrayBuffer | ArrayBufferView,
    ) {
      expect(this).toBe(subtle);
      const leftBytes = bytes(left);
      const rightBytes = bytes(right);
      expect(leftBytes).toHaveLength(32);
      expect(rightBytes).toHaveLength(32);
      return (
        leftBytes.byteLength === rightBytes.byteLength &&
        leftBytes.every((value, index) => value === rightBytes[index])
      );
    });
    Object.defineProperty(subtle, "timingSafeEqual", {
      configurable: true,
      value: timingSafeEqual,
    });

    try {
      await expect(
        authenticateRelayCredential(store, issued.presentedCredential),
      ).resolves.toMatchObject({ credentialId: issued.credential.credentialId });
      expect(timingSafeEqual).toHaveBeenCalledOnce();
    } finally {
      Object.defineProperty(subtle, "timingSafeEqual", {
        configurable: true,
        value: original,
      });
    }
  });

  it("rejects an envelope allowlist bypass before the mail adapter", async () => {
    const store = memoryStore();
    const issued = await issue(store);
    const sent: unknown[] = [];
    const result = await submitRelayMessage({
      store,
      mailer: {
        fromAddress: `alerts@${fromDomain}`,
        send: async (message) => {
          sent.push(message);
          return { messageId: "provider-message-id" };
        },
      },
      presentedCredential: issued.presentedCredential,
      from: `relay@${fromDomain}`,
      to: "attacker@example.invalid",
      subject: "status",
      text: "message",
    });

    expect(result.outcome).toBe("rejected-policy");
    expect(sent).toEqual([]);
    expect(store.attempts.at(-1)?.outcome).toBe("rejected-policy");
  });

  it("rejects oversized messages before the mail adapter", async () => {
    const store = memoryStore();
    const issued = await issue(store);
    const result = await submitRelayMessage({
      store,
      mailer: {
        fromAddress: `alerts@${fromDomain}`,
        send: async () => expect.unreachable("oversized mail must not be sent"),
      },
      presentedCredential: issued.presentedCredential,
      from: `relay@${fromDomain}`,
      to: recipient,
      subject: "status",
      text: "x".repeat(RELAY_MESSAGE_LIMIT_BYTES),
    });

    expect(result.outcome).toBe("rejected-size");
  });

  it("exhausts the credential rate before mail adapter hand-off", async () => {
    const store = memoryStore();
    const issued = await issue(store, 1);
    const sent: string[] = [];
    const input = () => ({
      store,
      mailer: {
        fromAddress: `alerts@${fromDomain}`,
        send: async () => {
          sent.push("sent");
          return { messageId: "provider-message-id" };
        },
      },
      presentedCredential: issued.presentedCredential,
      from: `relay@${fromDomain}`,
      to: recipient,
      subject: "status",
      text: "message",
      now: () => new Date("2026-01-01T00:00:00.000Z"),
    });

    await expect(submitRelayMessage(input())).resolves.toMatchObject({
      outcome: "delivered",
    });
    await expect(submitRelayMessage(input())).resolves.toMatchObject({
      outcome: "rejected-rate-limit",
    });
    expect(sent).toEqual(["sent"]);
  });

  it("does not reuse a revoked credential", async () => {
    const store = memoryStore();
    const issued = await issue(store);
    await store.revoke(tenantId, issued.credential.credentialId, "2026-01-01T00:00:00.000Z");
    const result = await submitRelayMessage({
      store,
      mailer: {
        fromAddress: `alerts@${fromDomain}`,
        send: async () => expect.unreachable("revoked mail must not be sent"),
      },
      presentedCredential: issued.presentedCredential,
      from: `relay@${fromDomain}`,
      to: recipient,
      subject: "status",
      text: "message",
    });

    expect(result.outcome).toBe("rejected-policy");
    expect(store.attempts.at(-1)?.reason).toBe("credential-revoked");
  });

  it("uses the configured sender identity instead of handing a caller-selected local part to the adapter", async () => {
    const store = memoryStore();
    const issued = await issue(store);
    const sent: Array<{ from: string }> = [];
    const completeSend = vi.spyOn(store, "completeSend");
    const configuredSender = `alerts@${fromDomain}`;
    const result = await submitRelayMessage({
      store,
      mailer: {
        fromAddress: configuredSender,
        send: async (message) => {
          if (message.from !== configuredSender) {
            throw new Error("Relay sender is outside the configured sending identity.");
          }
          sent.push({ from: message.from });
          return { messageId: "provider-message-id" };
        },
      },
      presentedCredential: issued.presentedCredential,
      from: `application@${fromDomain}`,
      to: recipient,
      subject: "status",
      text: "message",
    });

    expect(result.outcome).toBe("delivered");
    expect(sent).toEqual([{ from: configuredSender }]);
    expect(completeSend).toHaveBeenCalledWith(
      tenantId,
      expect.any(String),
      "delivered",
      "delivered",
      expect.any(String),
      "provider-message-id",
    );
  });

  it("rejects a configured sender outside the credential domain before reservation", async () => {
    const store = memoryStore();
    const issued = await issue(store);
    const result = await submitRelayMessage({
      store,
      mailer: {
        fromAddress: "alerts@other.example.invalid",
        send: async () => expect.unreachable("a mismatched sender must not be sent"),
      },
      presentedCredential: issued.presentedCredential,
      from: `application@${fromDomain}`,
      to: recipient,
      subject: "status",
      text: "message",
    });

    expect(result).toEqual({ outcome: "rejected-policy", sendId: null });
    expect(store.attempts).toHaveLength(1);
    expect(store.attempts[0]).toMatchObject({
      outcome: "rejected-policy",
      reason: "configured-sender-not-authorized",
    });
  });

  it.each([
    ["E_RECIPIENT_NOT_ALLOWED", "email-recipient-not-allowed"],
    ["E_SENDER_NOT_VERIFIED", "email-sender-not-available"],
    ["E_RATE_LIMIT_EXCEEDED", "email-rate-limited"],
  ] as const)("persists only the bounded relay failure category for %s", async (code, reason) => {
    const store = memoryStore();
    const issued = await issue(store);
    const result = await submitRelayMessage({
      store,
      mailer: {
        fromAddress: `alerts@${fromDomain}`,
        send: async () => {
          throw Object.assign(new Error("provider detail must not be persisted"), { code });
        },
      },
      presentedCredential: issued.presentedCredential,
      from: `application@${fromDomain}`,
      to: recipient,
      subject: "status",
      text: "message",
    });

    expect(result.outcome).toBe("delivery-failed");
    expect(store.attempts.at(-1)).toMatchObject({
      outcome: "delivery-failed",
      reason,
    });
    expect(JSON.stringify(store.attempts)).not.toContain("provider detail");
    expect(JSON.stringify(store.attempts)).not.toContain(code);
  });

  it.each(["E_INTERNAL_SERVER_ERROR", "E_DELIVERY_FAILED", "UNRECOGNIZED_PROVIDER_CODE"])(
    "keeps an ambiguous provider outcome %s uncertain without a terminal rewrite",
    async (code) => {
      const store = memoryStore();
      const issued = await issue(store);
      const result = await submitRelayMessage({
        store,
        mailer: {
          fromAddress: `alerts@${fromDomain}`,
          send: async () => {
            throw Object.assign(new Error("provider detail must not be persisted"), { code });
          },
        },
        presentedCredential: issued.presentedCredential,
        from: `application@${fromDomain}`,
        to: recipient,
        subject: "status",
        text: "message",
      });

      expect(result.outcome).toBe("delivery-uncertain");
      expect(store.attempts.at(-1)).toMatchObject({
        outcome: "accepted",
        reason: "admitted",
      });
      expect(JSON.stringify(store.attempts)).not.toContain("provider detail");
      expect(JSON.stringify(store.attempts)).not.toContain(code);
    },
  );

  it("keeps a successful send with failed completion persistence explicitly uncertain", async () => {
    const store = memoryStore();
    store.failDeliveredCompletion = true;
    const issued = await issue(store);
    const sent: string[] = [];

    const result = await submitRelayMessage({
      store,
      mailer: {
        fromAddress: `alerts@${fromDomain}`,
        send: async () => {
          sent.push("sent");
          return { messageId: "provider-message-id" };
        },
      },
      presentedCredential: issued.presentedCredential,
      from: `application@${fromDomain}`,
      to: recipient,
      subject: "status",
      text: "message",
    });

    expect(result).toMatchObject({ outcome: "delivery-uncertain" });
    expect(sent).toEqual(["sent"]);
    expect(store.attempts.at(-1)).toMatchObject({
      outcome: "accepted",
      reason: "admitted",
    });
  });

  it("keeps a successful send with a missing provider message identifier uncertain", async () => {
    const store = memoryStore();
    const issued = await issue(store);

    const result = await submitRelayMessage({
      store,
      mailer: {
        fromAddress: `alerts@${fromDomain}`,
        send: async () => ({ messageId: "" }),
      },
      presentedCredential: issued.presentedCredential,
      from: `application@${fromDomain}`,
      to: recipient,
      subject: "status",
      text: "message",
    });

    expect(result).toMatchObject({ outcome: "delivery-uncertain" });
    expect(store.attempts.at(-1)).toMatchObject({
      outcome: "accepted",
      reason: "admitted",
    });
  });

  it("rejects a D1 completion update that changed no accepted row", async () => {
    const run = vi.fn(() => Promise.resolve({ meta: { changes: 0 } }));
    const bind = vi.fn(() => ({ run }));
    const prepare = vi.fn(() => ({ bind }));
    const store = createD1RelayCredentialStore({ prepare } as never);

    await expect(
      store.completeSend(
        tenantId,
        "send-id",
        "delivered",
        "delivered",
        "2026-01-01T00:00:01.000Z",
        "provider-message-id",
      ),
    ).rejects.toThrow("relay send completion was not persisted");
  });

  it("persists a provider message identifier only with successful completion", async () => {
    const run = vi.fn(() => Promise.resolve({ meta: { changes: 1 } }));
    const bind = vi.fn(() => ({ run }));
    const prepare = vi.fn(() => ({ bind }));
    const store = createD1RelayCredentialStore({ prepare } as never);

    await store.completeSend(
      tenantId,
      "send-id",
      "delivered",
      "delivered",
      "2026-01-01T00:00:01.000Z",
      "provider-message-id",
    );

    expect(prepare).toHaveBeenCalledWith(expect.stringContaining("provider_message_id = ?"));
    expect(bind).toHaveBeenCalledWith(
      "delivered",
      "delivered",
      "2026-01-01T00:00:01.000Z",
      "provider-message-id",
      tenantId,
      "send-id",
    );

    await store.completeSend(
      tenantId,
      "failed-send-id",
      "delivery-failed",
      "email-rate-limited",
      "2026-01-01T00:00:02.000Z",
      "must-not-be-persisted",
    );
    expect(bind).toHaveBeenLastCalledWith(
      "delivery-failed",
      "email-rate-limited",
      null,
      null,
      tenantId,
      "failed-send-id",
    );
  });

  it("rotates a D1 relay credential atomically via batch() instead of separate create and revoke writes", async () => {
    const statements: Array<{ sql: string; params: unknown[] }> = [];
    const batch = vi.fn(async (batched: readonly unknown[]) => {
      expect(batched).toHaveLength(2);
      return [{ meta: { changes: 1 } }, { meta: { changes: 1 } }];
    });
    const prepare = vi.fn((sql: string) => ({
      bind: (...params: unknown[]) => {
        const stmt = { sql, params };
        statements.push(stmt);
        return {
          ...stmt,
          first: async () =>
            sql.includes("SELECT tenant_id, credential_id")
              ? {
                  tenant_id: tenantId,
                  credential_id: "01".repeat(16),
                  secret_hash: "ab".repeat(32),
                  from_domain: fromDomain,
                  envelope_allowlist_json: JSON.stringify([recipient]),
                  rate_limit_per_minute: 5,
                  state: "active",
                  issued_at: "2026-01-01T00:00:00.000Z",
                  revoked_at: null,
                }
              : null,
          run: vi.fn(async () => {
            throw new Error("rotation must use atomic D1 batch(), not separate run() calls");
          }),
        };
      },
    }));
    const store = createD1RelayCredentialStore({ prepare, batch } as never);

    const rotated = await rotateRelayCredential({
      store,
      tenantId,
      credentialId: "01".repeat(16),
      now: () => new Date("2026-01-02T00:00:00.000Z"),
      fillRandom: (buf) => buf.fill(buf.byteLength === 16 ? 3 : 4),
    });

    expect(rotated).not.toBeNull();
    expect(batch).toHaveBeenCalledOnce();
    expect(statements.some((stmt) => stmt.sql.includes("UPDATE relay_credential"))).toBe(true);
    expect(statements.some((stmt) => stmt.sql.includes("INSERT INTO relay_credential"))).toBe(true);
  });

  it("bounds rejected relay_send audit inserts per credential window in D1", async () => {
    const sqls: string[] = [];
    const run = vi.fn(async () => ({ meta: { changes: 1 } }));
    const bind = vi.fn(() => ({ run }));
    const prepare = vi.fn((sql: string) => {
      sqls.push(sql);
      return { bind };
    });
    const store = createD1RelayCredentialStore({ prepare, batch: vi.fn() } as never);

    await store.recordSend({
      tenantId,
      sendId: "rej-1",
      credentialId: "01".repeat(16),
      fromDomain,
      destinationHash: "cd".repeat(32),
      outcome: "rejected-rate-limit",
      reason: "rate-limit-exceeded",
      createdAt: "2026-01-01T00:01:00.000Z",
    });

    expect(sqls[0]).toContain("WHERE (SELECT COUNT(*) FROM relay_send");
    expect(sqls[0]).toContain("outcome LIKE 'rejected-%'");
  });
});

async function issue(store: MemoryStore, rateLimitPerMinute = 5) {
  return issueRelayCredential({
    store,
    tenantId,
    fromDomain,
    envelopeAllowlist: [recipient],
    rateLimitPerMinute,
    now: () => new Date("2026-01-01T00:00:00.000Z"),
    fillRandom: (bytes) => bytes.fill(bytes.byteLength === 16 ? 1 : 2),
  });
}

class MemoryStore implements RelayCredentialStore {
  readonly credentials = new Map<string, RelayCredential>();
  readonly attempts: RelaySendAttempt[] = [];
  readonly proofs: Array<{ sendId: string; expectedExternalReportId: string }> = [];
  failDeliveredCompletion = false;
  async create(credential: RelayCredential): Promise<void> {
    this.credentials.set(credential.credentialId, credential);
  }
  async find(_tenantId: string, credentialId: string): Promise<RelayCredential | null> {
    return this.credentials.get(credentialId) ?? null;
  }
  async findByCredentialId(credentialId: string): Promise<RelayCredential | null> {
    return this.credentials.get(credentialId) ?? null;
  }
  async list(): Promise<readonly RelayCredential[]> {
    return [...this.credentials.values()];
  }
  async revoke(_tenantId: string, credentialId: string, at: string): Promise<boolean> {
    const previous = this.credentials.get(credentialId);
    if (previous === undefined || previous.state !== "active") return false;
    this.credentials.set(credentialId, {
      ...previous,
      state: "revoked",
      revokedAt: at,
    });
    return true;
  }
  async reserveSend(input: RelaySendAttempt): Promise<boolean> {
    const recent = this.attempts.filter(
      (attempt) =>
        attempt.credentialId === input.credentialId &&
        attempt.createdAt >= (input.rateWindowStart ?? "") &&
        ["accepted", "delivered", "delivery-failed"].includes(attempt.outcome),
    );
    if (recent.length >= (input.rateLimitPerMinute ?? 0)) return false;
    this.attempts.push(input);
    return true;
  }
  async recordSend(input: RelaySendAttempt): Promise<void> {
    this.attempts.push(input);
  }
  async completeSend(
    _tenantId: string,
    sendId: string,
    outcome: "delivered" | "delivery-failed",
    reason: "delivered" | RelayDeliveryFailureReason,
    at: string,
    _providerMessageId: string | null,
  ): Promise<void> {
    if (outcome === "delivered" && this.failDeliveredCompletion) {
      throw new Error("completion persistence failed");
    }
    const index = this.attempts.findIndex((attempt) => attempt.sendId === sendId);
    const attempt = this.attempts[index];
    if (attempt !== undefined)
      this.attempts[index] = { ...attempt, outcome, reason, createdAt: at };
  }
  async recordReportProof(input: {
    readonly sendId: string;
    readonly expectedExternalReportId: string;
  }): Promise<void> {
    this.proofs.push(input);
  }
}

function memoryStore(): MemoryStore {
  return new MemoryStore();
}
