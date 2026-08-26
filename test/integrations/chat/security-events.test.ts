import { describe, expect, it, vi } from "vitest";

import type { TenantDatabase, TenantStatement } from "../../../src/data/tenant";
import {
  CHAT_REJECTION_RETENTION_MS,
  chatSecurityEventExpiry,
  createD1ChatSecurityEventStore,
} from "../../../src/integrations/chat/security-events";

describe("chat security-event retention", () => {
  it("records a bounded rejection with an exact 30-day expiry", async () => {
    const statement: TenantStatement = {
      bind: vi.fn(function (this: TenantStatement) {
        return this;
      }),
      first: vi.fn(async () => null),
      all: vi.fn(async () => ({ results: [] })),
      run: vi.fn(async () => undefined),
    };
    const database: TenantDatabase = { prepare: vi.fn(() => statement) };
    const store = createD1ChatSecurityEventStore(database);
    const occurredAt = "2026-08-26T00:00:00.000Z";

    await store.record({
      kind: "rejection",
      tenantId: "tenant-synthetic",
      platform: "slack",
      routePath: "/integrations/slack",
      actor: "chat-security:unauthenticated",
      operation: null,
      reason: "identity-unmapped",
      outcome: 403,
      replayKey: null,
      occurredAt,
    });

    expect(statement.bind).toHaveBeenCalledWith(
      "tenant-synthetic",
      "rejection",
      "slack",
      "/integrations/slack",
      "chat-security:unauthenticated",
      null,
      "identity-unmapped",
      403,
      null,
      occurredAt,
      chatSecurityEventExpiry(occurredAt),
    );
    expect(new Date(chatSecurityEventExpiry(occurredAt)).valueOf()).toBe(
      new Date(occurredAt).valueOf() + CHAT_REJECTION_RETENTION_MS,
    );
  });

  it("rejects an event that tries to retain an unbounded attacker value", async () => {
    const run = vi.fn(async () => undefined);
    const statement: TenantStatement = {
      bind: vi.fn(function (this: TenantStatement) {
        return this;
      }),
      first: vi.fn(async () => null),
      all: vi.fn(async () => ({ results: [] })),
      run,
    };
    const store = createD1ChatSecurityEventStore({
      prepare: () => statement,
    });

    await expect(
      store.record({
        kind: "rejection",
        tenantId: "tenant-synthetic",
        platform: "teams",
        routePath: "/integrations/teams",
        actor: "chat-security:unauthenticated",
        operation: null,
        reason: "x".repeat(129),
        outcome: 401,
        replayKey: null,
        occurredAt: "2026-08-26T00:00:00.000Z",
      }),
    ).rejects.toThrow("chat security event reason is invalid");
    expect(run).not.toHaveBeenCalled();
  });
});
