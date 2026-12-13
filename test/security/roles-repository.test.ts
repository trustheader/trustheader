import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { describe, expect, it } from "vitest";

import {
  createD1IdentityRoleRepository,
  resolveAccessAuthorization,
} from "../../src/security/roles";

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
      sqlite
        .prepare("INSERT INTO identity_role VALUES (?, ?, ?, ?, ?)")
        .run("tenant-b", "Old@Example.INVALID", "admin", timestamp(1), "Owner@Example.INVALID");
      await expect(repository.lookup("tenant-b", "OLD@example.invalid")).resolves.toEqual({
        role: "admin",
        assignmentCount: 1,
      });
      await expect(
        repository.set("tenant-b", "old@example.invalid", "viewer", "admin", timestamp(2), true),
      ).resolves.toBe(false);
      await expect(
        repository.set(
          "tenant-b",
          "OLD@EXAMPLE.INVALID",
          "operator",
          "Owner@Example.INVALID",
          timestamp(3),
        ),
      ).resolves.toBe(true);
      await expect(repository.list("tenant-b")).resolves.toEqual([
        {
          identityKey: "old@example.invalid",
          role: "operator",
          updatedBy: "owner@example.invalid",
          updatedAt: timestamp(3),
        },
      ]);
      await expect(repository.remove("tenant-b", "Old@Example.INVALID")).resolves.toBe(true);
      await expect(repository.list("tenant-b")).resolves.toEqual([]);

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

  it.each(["Service", "second@example.invalid"])(
    "preserves the last effective admin across retained email aliases and %s",
    async (second) => {
      const sqlite = new DatabaseSync(":memory:");
      try {
        sqlite.exec(readFileSync("migrations/0001_initial.sql", "utf8"));
        sqlite.exec(readFileSync("migrations/0031_identity_role.sql", "utf8"));
        const repository = createD1IdentityRoleRepository(database(sqlite));
        const tenantId = "tenant-a";
        const email = "admin@example.invalid";
        const alias = "Admin@Example.INVALID";
        const resolve = (key: string) =>
          resolveAccessAuthorization(key.includes("@") ? { email: key } : { common_name: key }, {
            tenantId,
            repository,
          });
        for (const tenant of [tenantId, "tenant-b"]) {
          sqlite.prepare("INSERT INTO tenant VALUES (?, 'Synthetic', ?)").run(tenant, timestamp(1));
          sqlite
            .prepare("INSERT INTO identity_role VALUES (?, ?, 'admin', ?, 'owner')")
            .run(tenant, tenant === tenantId ? email : "other-admin", timestamp(1));
        }
        sqlite
          .prepare("INSERT INTO identity_role VALUES (?, ?, 'admin', ?, 'owner')")
          .run(tenantId, alias, timestamp(1));

        expect
          .soft(await repository.set(tenantId, email, "viewer", email, timestamp(2), true))
          .toBe(false);
        expect.soft(await resolve(alias)).toMatchObject({ role: "admin", bootstrapOpen: false });

        expect(await repository.set(tenantId, second, "admin", email, timestamp(3), true)).toBe(
          true,
        );
        expect(await repository.set(tenantId, alias, "viewer", second, timestamp(4), true)).toBe(
          true,
        );
        expect(await resolve(alias)).toMatchObject({ role: "viewer" });
        expect.soft(await repository.remove(tenantId, second, true)).toBe(false);
        expect
          .soft(await repository.set(tenantId, second, "operator", second, timestamp(5), true))
          .toBe(false);
        expect(await resolve(second)).toMatchObject({ role: "admin", bootstrapOpen: false });
        expect(await repository.remove(tenantId, alias, true)).toBe(true);
        expect(await repository.lookup(tenantId, email)).toEqual({
          role: null,
          assignmentCount: 1,
        });
      } finally {
        sqlite.close();
      }
    },
  );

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
