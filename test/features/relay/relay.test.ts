import { describe, expect, it, vi } from "vitest";

import {
  authenticateRelayCredential,
  issueRelayCredential,
  type RelayCredentialStore,
  rotateRelayCredential,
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
    const store = {
      create: vi.fn(),
      find: vi.fn(),
      findByCredentialId: vi.fn<RelayCredentialStore["findByCredentialId"]>(),
      list: vi.fn(),
      revoke: vi.fn(),
      reserveSend: vi.fn(),
      recordSend: vi.fn(),
      completeSend: vi.fn(),
      recordReportProof: vi.fn(),
    } satisfies RelayCredentialStore;
    const issued = await issueRelayCredential({
      store,
      tenantId,
      fromDomain,
      envelopeAllowlist: [recipient],
      rateLimitPerMinute: 5,
      now: () => new Date("2026-01-01T00:00:00.000Z"),
      fillRandom: (bytes) => bytes.fill(bytes.byteLength === 16 ? 1 : 2),
    });
    store.findByCredentialId.mockResolvedValue(issued.credential);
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
