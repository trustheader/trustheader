import { describe, expect, it } from "vitest";

import { runScheduledChatSecurityRetention } from "../../src/workers/processor";
import { databaseThrough, sqliteTenantDatabase } from "../integrations/chat/sqlite";

describe("processor chat-security retention composition", () => {
  it("purges expired callback security rows through the scheduled processor seam", async () => {
    const sqlite = databaseThrough("0053_chat_identity.sql");
    sqlite.exec(`
      INSERT INTO tenant (tenant_id, name, created_at)
      VALUES ('tenant-synthetic', 'Synthetic tenant', '2026-07-01T00:00:00.000Z');
      INSERT INTO chat_security_event (
        tenant_id, event_kind, platform, route_path, actor_key, operation,
        reason, outcome, replay_key, occurred_at, expires_at
      ) VALUES (
        'tenant-synthetic', 'rejection', 'slack', '/integrations/slack',
        'chat-security:unauthenticated', NULL, 'authentication-forged', 401,
        NULL, '2026-07-01T00:00:00.000Z', '2026-07-31T00:00:00.000Z'
      );
    `);

    await expect(
      runScheduledChatSecurityRetention(
        sqliteTenantDatabase(sqlite),
        new Date("2026-09-04T00:00:00.000Z"),
      ),
    ).resolves.toEqual({ retentionDays: 30, deleted: 1, deferred: false });
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM chat_security_event").get()).toEqual({
      count: 0,
    });
    sqlite.close();
  });
});
