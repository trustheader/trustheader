import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { createD1IdentityRoleRepository } from "../../src/security/roles";

describe("D1 identity role repository", () => {
  it("allows a configured admin to create the first automation assignment", async () => {
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec(`
      CREATE TABLE identity_role (
        tenant_id TEXT NOT NULL,
        identity_key TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('admin', 'operator', 'viewer')),
        updated_at TEXT NOT NULL,
        updated_by TEXT NOT NULL,
        PRIMARY KEY (tenant_id, identity_key)
      );
    `);
    const repository = createD1IdentityRoleRepository(database(sqlite));

    try {
      await expect(
        repository.set(
          "tenant-a",
          "automation",
          "operator",
          "configured-admin",
          timestamp(1),
          true,
        ),
      ).resolves.toBe(false);
      await expect(
        repository.set(
          "tenant-a",
          "automation",
          "operator",
          "configured-admin",
          timestamp(2),
          false,
        ),
      ).resolves.toBe(true);
      await expect(repository.lookup("tenant-a", "automation")).resolves.toEqual({
        role: "operator",
        assignmentCount: 1,
      });
    } finally {
      sqlite.close();
    }
  });

  it("persists roles and atomically preserves a last stored admin", async () => {
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec(`
      CREATE TABLE identity_role (
        tenant_id TEXT NOT NULL,
        identity_key TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('admin', 'operator', 'viewer')),
        updated_at TEXT NOT NULL,
        updated_by TEXT NOT NULL,
        PRIMARY KEY (tenant_id, identity_key)
      );
    `);
    const repository = createD1IdentityRoleRepository(database(sqlite));

    try {
      await expect(
        repository.set("tenant-a", "admin-a", "admin", "bootstrap-admin", timestamp(1), true),
      ).resolves.toBe(true);
      await expect(
        repository.set("tenant-a", "automation", "viewer", "admin-a", timestamp(2), true),
      ).resolves.toBe(true);
      await expect(
        repository.set("tenant-a", "admin-a", "viewer", "admin-a", timestamp(3), true),
      ).resolves.toBe(false);
      await expect(repository.remove("tenant-a", "admin-a", true)).resolves.toBe(false);

      await expect(
        repository.set("tenant-a", "admin-b", "admin", "admin-a", timestamp(4), true),
      ).resolves.toBe(true);
      await expect(
        repository.set("tenant-a", "admin-a", "viewer", "admin-b", timestamp(5), true),
      ).resolves.toBe(true);
      await expect(repository.lookup("tenant-a", "automation")).resolves.toEqual({
        role: "viewer",
        assignmentCount: 3,
      });
    } finally {
      sqlite.close();
    }
  });
});

function timestamp(second: number): string {
  return `2026-08-24T00:00:0${String(second)}.000Z`;
}

function database(sqlite: DatabaseSync) {
  return {
    prepare(sql: string) {
      const statement = sqlite.prepare(sql);
      let bindings: SQLInputValue[] = [];
      const wrapped = {
        bind(...values: SQLInputValue[]) {
          bindings = values;
          return wrapped;
        },
        first() {
          return Promise.resolve(statement.get(...bindings) ?? null);
        },
        all() {
          return Promise.resolve({ results: statement.all(...bindings) });
        },
        run() {
          const result = statement.run(...bindings);
          return Promise.resolve({ meta: { changes: Number(result.changes) } });
        },
      };
      return wrapped;
    },
  };
}
