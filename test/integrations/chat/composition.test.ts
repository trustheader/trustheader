import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import { handlePublicRequest } from "../../../src/workers/public";
import { databaseThrough, sqliteTenantDatabase } from "./sqlite";

describe("public Worker chat composition", () => {
  it.each(["/integrations/slack", "/integrations/teams"])(
    "routes %s through the fail-closed callback boundary and audits absent configuration",
    async (path) => {
      const sqlite = databaseThrough("0053_chat_identity.sql");
      sqlite.exec(`
        INSERT INTO tenant (tenant_id, name, created_at)
        VALUES ('tenant-synthetic', 'Synthetic tenant', '2026-09-04T00:00:00.000Z');
      `);
      const response = await handlePublicRequest(
        new Request(`https://public.example.invalid${path}`, {
          method: "POST",
          headers: {
            "content-type": path.endsWith("slack")
              ? "application/x-www-form-urlencoded"
              : "application/json",
          },
          body: "{}",
        }),
        environment(sqliteTenantDatabase(sqlite)),
      );

      expect(response.status).toBe(401);
      expect(
        sqlite.prepare("SELECT route_path, outcome FROM audit_event ORDER BY id").all(),
      ).toEqual([{ route_path: path, outcome: 401 }]);
      sqlite.close();
    },
  );

  it("resolves the Slack signing secret before invoking the tenant-fixed product binding", async () => {
    const sqlite = databaseThrough("0068_alert_event_acknowledgement.sql");
    sqlite.exec(`
      INSERT INTO tenant (tenant_id, name, created_at)
      VALUES ('tenant-synthetic', 'Synthetic tenant', '2026-09-04T00:00:00.000Z');
      INSERT INTO chat_identity (
        tenant_id, platform, installation_id, user_id, access_email,
        mapped_by, state, created_at, updated_at
      ) VALUES (
        'tenant-synthetic', 'slack', 'workspace-synthetic', 'user-synthetic',
        'operator@example.invalid', 'admin@example.invalid', 'active',
        '2026-09-04T00:00:00.000Z', '2026-09-04T00:00:00.000Z'
      );
    `);
    const secret = "synthetic-signing-secret";
    const timestamp = "1788480000";
    const body = new URLSearchParams({
      team_id: "workspace-synthetic",
      user_id: "user-synthetic",
      channel_id: "channel-synthetic",
      trigger_id: "trigger-synthetic",
      command: "/posture",
      text: "example.invalid",
    }).toString();
    const get = vi.fn(async () => secret);
    const queryPosture = vi.fn(async () => ({ status: "ok" as const }));
    const response = await handlePublicRequest(
      new Request("https://public.example.invalid/integrations/slack", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "x-slack-request-timestamp": timestamp,
          "x-slack-signature": `v0=${createHmac("sha256", secret)
            .update(`v0:${timestamp}:${body}`)
            .digest("hex")}`,
        },
        body,
      }),
      environment(sqliteTenantDatabase(sqlite), {
        DEFAULT_TENANT_ID: "tenant-synthetic",
        SLACK_SIGNING_SECRET_STORE: { get },
        CHAT_PRODUCT: {
          queryPosture,
          acknowledgeAlert: vi.fn(),
          decidePendingChange: vi.fn(),
        },
      }),
      { now: () => new Date("2026-09-04T00:00:00.000Z") },
    );

    expect(response.status).toBe(200);
    expect(get).toHaveBeenCalledOnce();
    expect(queryPosture).toHaveBeenCalledWith({
      tenantId: "tenant-synthetic",
      policyDomain: "example.invalid",
      actor: "operator@example.invalid",
    });
    expect(sqlite.prepare("SELECT outcome FROM audit_event ORDER BY id").all()).toEqual([
      { outcome: 202 },
      { outcome: 200 },
    ]);
    sqlite.close();
  });

  it("returns unavailable when the Slack signing secret Store cannot be read", async () => {
    const sqlite = databaseThrough("0068_alert_event_acknowledgement.sql");
    sqlite.exec(`
      INSERT INTO tenant (tenant_id, name, created_at)
      VALUES ('tenant-synthetic', 'Synthetic tenant', '2026-09-04T00:00:00.000Z');
    `);

    const response = await handlePublicRequest(
      new Request("https://public.example.invalid/integrations/slack", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "command=%2Fposture",
      }),
      environment(sqliteTenantDatabase(sqlite), {
        SLACK_SIGNING_SECRET_STORE: {
          get: () => Promise.reject(new Error("synthetic Store failure")),
        },
      }),
    );

    expect(response.status).toBe(503);
    expect(sqlite.prepare("SELECT count(*) AS count FROM audit_event").get()).toEqual({ count: 0 });
    sqlite.close();
  });

  it("does not resolve the Slack signing secret for a Teams callback", async () => {
    const sqlite = databaseThrough("0068_alert_event_acknowledgement.sql");
    sqlite.exec(`
      INSERT INTO tenant (tenant_id, name, created_at)
      VALUES ('tenant-synthetic', 'Synthetic tenant', '2026-09-04T00:00:00.000Z');
    `);
    const get = vi.fn(() => Promise.reject(new Error("synthetic Store failure")));

    const response = await handlePublicRequest(
      new Request("https://public.example.invalid/integrations/teams", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
      environment(sqliteTenantDatabase(sqlite), {
        SLACK_SIGNING_SECRET_STORE: { get },
      }),
    );

    expect(response.status).toBe(401);
    expect(get).not.toHaveBeenCalled();
    expect(sqlite.prepare("SELECT route_path, outcome FROM audit_event ORDER BY id").all()).toEqual(
      [{ route_path: "/integrations/teams", outcome: 401 }],
    );
    sqlite.close();
  });
});

function environment(
  database: ReturnType<typeof sqliteTenantDatabase>,
  overrides: Record<string, unknown> = {},
): NonNullable<Parameters<typeof handlePublicRequest>[1]> {
  const state = {
    async reserveCallbackReplay() {
      return { reserved: true, priorOutcome: null };
    },
    async completeCallbackReplay(_key: string, outcome: "succeeded" | "denied" | "failed") {
      return outcome;
    },
    async reserve() {
      return { reserved: true, priorOutcome: null };
    },
    async complete(_key: string, outcome: "succeeded" | "denied" | "failed") {
      return outcome;
    },
  };
  return {
    ARCHIVE: {
      put: async () => undefined,
      get: async () => null,
      delete: async () => undefined,
    },
    DB: database,
    DEFAULT_TENANT_ID: "tenant-synthetic",
    INGEST_QUEUE: { send: async () => undefined },
    CHAT_THREAD_STATE: { getByName: () => state },
    CHAT_PRODUCT: {
      queryPosture: async () => ({ status: "unavailable" }),
      acknowledgeAlert: async () => ({ status: "unavailable" }),
      decidePendingChange: async () => ({ status: "unavailable" }),
    },
    MAX_RAW_REPORT_BYTES: "1024",
    TLSRPT_RATE_LIMITER: { limit: async () => ({ success: true }) },
    ...overrides,
  } as NonNullable<Parameters<typeof handlePublicRequest>[1]>;
}
