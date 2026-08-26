import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

const migrationsDirectory = join(import.meta.dirname, "..", "..", "migrations");

describe("chat identity migration 0053", () => {
  it("stores tenant-scoped Access mappings and admits only the callback audit routes", () => {
    const database = databaseThrough("0053_chat_identity.sql");
    try {
      database.exec(`
        INSERT INTO tenant (tenant_id, name, created_at)
        VALUES ('tenant-synthetic', 'Synthetic tenant', '2026-08-26T00:00:00.000Z');
        INSERT INTO chat_identity (
          tenant_id, platform, installation_id, user_id, access_email,
          mapped_by, state, created_at, updated_at
        ) VALUES (
          'tenant-synthetic', 'slack', 'workspace-synthetic', 'user-synthetic',
          'operator@example.invalid', 'admin@example.invalid', 'active',
          '2026-08-26T00:00:00.000Z', '2026-08-26T00:00:00.000Z'
        );
        INSERT INTO audit_event (
          tenant_id, actor_key, method, route_path, path_params_json, outcome, occurred_at
        ) VALUES (
          'tenant-synthetic', 'chat:slack:workspace-synthetic:user-synthetic', 'POST',
          '/integrations/slack', '{"reason":"identity-unmapped"}', 403,
          '2026-08-26T00:00:00.000Z'
        );
      `);

      expect(
        database
          .prepare(
            "SELECT tenant_id, platform, installation_id, user_id, access_email, mapped_by, state FROM chat_identity",
          )
          .get(),
      ).toEqual({
        tenant_id: "tenant-synthetic",
        platform: "slack",
        installation_id: "workspace-synthetic",
        user_id: "user-synthetic",
        access_email: "operator@example.invalid",
        mapped_by: "admin@example.invalid",
        state: "active",
      });
      expect(() =>
        database.exec(`
          INSERT INTO chat_identity (
            tenant_id, platform, installation_id, user_id, access_email,
            mapped_by, state, created_at, updated_at
          ) VALUES (
            'tenant-synthetic', 'slack', 'workspace-synthetic', 'user-synthetic-2',
            'viewer@example.invalid', 'admin@example.invalid', 'pending',
            '2026-08-26T00:00:00.000Z', '2026-08-26T00:00:00.000Z'
          );
        `),
      ).toThrow();
      expect(() =>
        database.exec(`
          INSERT INTO audit_event (
            tenant_id, actor_key, method, route_path, path_params_json, outcome, occurred_at
          ) VALUES (
            'tenant-synthetic', 'chat:slack:workspace-synthetic:user-synthetic', 'POST',
            '/integrations/other', '{}', 403, '2026-08-26T00:00:00.000Z'
          );
        `),
      ).toThrow();
      expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      database.close();
    }
  });

  it("keeps rejection and replay expiry rows queryable at the 30-day boundary", () => {
    const database = databaseThrough("0053_chat_identity.sql");
    try {
      database.exec(`
        INSERT INTO tenant (tenant_id, name, created_at)
        VALUES ('tenant-synthetic', 'Synthetic tenant', '2026-01-01T00:00:00.000Z');
        INSERT INTO chat_security_event (
          tenant_id, event_kind, platform, route_path, actor_key, operation,
          reason, outcome, replay_key, occurred_at, expires_at
        ) VALUES
          ('tenant-synthetic', 'rejection', 'slack', '/integrations/slack',
           'chat-security:unauthenticated', NULL, 'authentication-forged', 401, NULL,
           '2026-01-01T00:00:00.000Z', '2026-01-31T00:00:00.000Z'),
          ('tenant-synthetic', 'replay', 'teams', '/integrations/teams',
           'chat:teams:tenant-synthetic:app-synthetic:user-synthetic', 'acknowledge-alert',
           'replay', 200, printf('%064d', 0),
           '2026-01-01T00:00:00.000Z', '2026-01-31T00:00:00.000Z');
      `);

      expect(
        database
          .prepare(
            "SELECT event_kind, tenant_id, expires_at FROM chat_security_event WHERE expires_at <= ? ORDER BY id",
          )
          .all("2026-01-31T00:00:00.000Z"),
      ).toEqual([
        {
          event_kind: "rejection",
          tenant_id: "tenant-synthetic",
          expires_at: "2026-01-31T00:00:00.000Z",
        },
        {
          event_kind: "replay",
          tenant_id: "tenant-synthetic",
          expires_at: "2026-01-31T00:00:00.000Z",
        },
      ]);
    } finally {
      database.close();
    }
  });
});

function databaseThrough(lastMigration) {
  const database = new DatabaseSync(":memory:");
  for (const migration of readdirSync(migrationsDirectory)
    .filter((name) => name.endsWith(".sql") && name <= lastMigration)
    .sort()) {
    database.exec(readFileSync(join(migrationsDirectory, migration), "utf8"));
  }
  return database;
}
