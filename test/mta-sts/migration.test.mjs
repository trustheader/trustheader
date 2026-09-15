import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, URL } from "node:url";

import { describe, expect, it } from "vitest";

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));
const migrationsDirectory = join(repositoryRoot, "migrations");

describe("MTA-STS policy history migration", () => {
  it("materializes the pre-existing inactive policy for active domains only", () => {
    const database = databaseThrough("0014_mta_sts_versions.sql");
    try {
      database.exec(`
        INSERT INTO monitored_domain
          (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
        VALUES
          ('default', 'active.example.invalid', '2026-08-20T00:00:00.000Z',
           'central', 'active-token', 1),
          ('default', 'inactive.example.invalid', '2026-08-20T00:00:00.000Z',
           'central', 'inactive-token', 0);
      `);

      database.exec(
        readFileSync(join(migrationsDirectory, "0015_mta_sts_legacy_none.sql"), "utf8"),
      );

      expect(
        database
          .prepare(
            `SELECT domain, policy_id, mode, mx_patterns, max_age
             FROM mta_sts_policy ORDER BY domain`,
          )
          .all(),
      ).toEqual([
        {
          domain: "active.example.invalid",
          policy_id: "Wave10LegacyNone",
          mode: "none",
          mx_patterns: "[]",
          max_age: 86400,
        },
      ]);
      expect(
        database
          .prepare(
            `SELECT domain, policy_id, body
             FROM mta_sts_policy_version ORDER BY domain`,
          )
          .all(),
      ).toEqual([
        {
          domain: "active.example.invalid",
          policy_id: "Wave10LegacyNone",
          body: "version: STSv1\r\nmode: none\r\nmax_age: 86400\r\n",
        },
      ]);
    } finally {
      database.close();
    }
  });

  it("retains exact pending bodies under a tenant-scoped policy-id history", () => {
    const database = databaseThrough("0014_mta_sts_versions.sql");
    try {
      database.exec(`
        INSERT INTO monitored_domain
          (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
        VALUES ('default', 'example.invalid', '2026-08-20T00:00:00.000Z',
                'central', 'synthetic-token', 1);
        INSERT INTO mta_sts_policy_version
          (tenant_id, domain, policy_id, mode, mx_patterns, max_age, body,
           created_at, published_at)
        VALUES ('default', 'example.invalid', 'Version2', 'enforce',
                '["mx.example.invalid"]', 86400,
                'version: STSv1\r\nmode: enforce\r\nmx: mx.example.invalid\r\nmax_age: 86400\r\n',
                '2026-08-20T00:00:00.000Z', NULL);
      `);

      expect(
        database
          .prepare(
            `SELECT body, published_at FROM mta_sts_policy_version
             WHERE tenant_id = 'default' AND domain = 'example.invalid'`,
          )
          .get(),
      ).toEqual({
        body: "version: STSv1\r\nmode: enforce\r\nmx: mx.example.invalid\r\nmax_age: 86400\r\n",
        published_at: null,
      });
      expect(() =>
        database.exec(`
          INSERT INTO mta_sts_policy_version
            (tenant_id, domain, policy_id, mode, mx_patterns, max_age, body,
             created_at, published_at)
          VALUES ('default', 'example.invalid', 'Version2', 'enforce',
                  '["mx.example.invalid"]', 86400, 'other',
                  '2026-08-20T00:00:01.000Z', NULL);
        `),
      ).toThrow();
    } finally {
      database.close();
    }
  });

  it("supports idempotent removal claims and conditional delete after DNS removal", () => {
    const database = databaseThrough("0014_mta_sts_versions.sql");
    try {
      database.exec(`
        INSERT INTO monitored_domain
          (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
        VALUES ('default', 'removal.example.invalid', '2026-08-20T00:00:00.000Z',
                'central', 'synthetic-token', 1);
        INSERT INTO mta_sts_policy
          (tenant_id, domain, policy_id, mode, mx_patterns, max_age, published_at)
        VALUES ('default', 'removal.example.invalid', 'Removal3', 'none', '[]', 0,
                '2026-08-20T00:00:00.000Z');
        INSERT INTO mta_sts_policy_version
          (tenant_id, domain, policy_id, mode, mx_patterns, max_age, body,
           created_at, published_at)
        VALUES ('default', 'removal.example.invalid', 'Removal3', 'none', '[]', 0,
                'version: STSv1\r\nmode: none\r\nmax_age: 0\r\n',
                '2026-08-20T00:00:00.000Z', '2026-08-20T00:00:00.000Z');
      `);

      const claim = database.prepare(`
        UPDATE mta_sts_policy
        SET published_at = ?
        WHERE tenant_id = ? AND domain = ? AND policy_id = ?
          AND published_at NOT LIKE 'pending:%'
          AND (published_at NOT LIKE 'removing:%' OR published_at = ?)
      `);
      const claimValues = [
        "removing:Removal3",
        "default",
        "removal.example.invalid",
        "Removal3",
        "removing:Removal3",
      ];
      expect(claim.run(...claimValues).changes).toBe(1);
      expect(claim.run(...claimValues).changes).toBe(1);

      const deleteCurrent = database.prepare(`
        DELETE FROM mta_sts_policy
        WHERE tenant_id = ? AND domain = ? AND policy_id = ? AND published_at = ?
      `);
      const deleteValues = ["default", "removal.example.invalid", "Removal3", "removing:Removal3"];
      expect(deleteCurrent.run(...deleteValues).changes).toBe(1);
      expect(deleteCurrent.run(...deleteValues).changes).toBe(0);
      expect(
        database
          .prepare(
            `SELECT body FROM mta_sts_policy_version
             WHERE tenant_id = 'default' AND domain = 'removal.example.invalid'`,
          )
          .get(),
      ).toEqual({ body: "version: STSv1\r\nmode: none\r\nmax_age: 0\r\n" });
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

describe("MTA-STS revision history migration 0084", () => {
  it("preserves existing ids and permits A-to-B-to-A history with ordered revisions", () => {
    const database = databaseThrough("0083_remove_inbound_receiving_compatibility.sql");
    try {
      database.exec(`
        INSERT INTO monitored_domain (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
        VALUES
          ('default', 'revisions.example.invalid', '2026-09-15T00:00:00.000Z', 'central', 'token-a', 1),
          ('default', 'pending.example.invalid', '2026-09-15T00:00:00.000Z', 'central', 'token-b', 1),
          ('default', 'removing.example.invalid', '2026-09-15T00:00:00.000Z', 'central', 'token-c', 1),
          ('default', 'legacy.example.invalid', '2026-09-15T00:00:00.000Z', 'central', 'token-d', 1);
        INSERT INTO mta_sts_policy_version
          (tenant_id, domain, policy_id, mode, mx_patterns, max_age, body, created_at, published_at)
        VALUES
          ('default', 'revisions.example.invalid', 'bodya', 'testing', '["mx-a.example.invalid"]', 86400, 'A1', '2026-09-15T00:00:00.000Z', '2026-09-15T00:01:00.000Z'),
          ('default', 'revisions.example.invalid', 'bodyb', 'testing', '["mx-b.example.invalid"]', 86401, 'B', '2026-09-15T00:02:00.000Z', '2026-09-15T00:03:00.000Z'),
          ('default', 'pending.example.invalid', 'pendingid', 'testing', '["mx-pending.example.invalid"]', 3600, 'pending', '2026-09-15T00:04:00.000Z', NULL),
          ('default', 'removing.example.invalid', 'removalid', 'none', '[]', 86400, 'removing', '2026-09-15T00:05:00.000Z', '2026-09-15T00:06:00.000Z'),
          ('default', 'legacy.example.invalid', 'legacynone', 'none', '[]', 0, 'legacy', '2026-09-15T00:07:00.000Z', '2026-09-15T00:08:00.000Z');
        INSERT INTO mta_sts_policy
          (tenant_id, domain, policy_id, mode, mx_patterns, max_age, published_at)
        VALUES
          ('default', 'revisions.example.invalid', 'bodyb', 'testing', '["mx-b.example.invalid"]', 86401, '2026-09-15T00:03:00.000Z'),
          ('default', 'pending.example.invalid', 'pendingid', 'testing', '["mx-pending.example.invalid"]', 3600, 'pending:pendingid'),
          ('default', 'removing.example.invalid', 'removalid', 'none', '[]', 86400, 'removing:removalid'),
          ('default', 'legacy.example.invalid', 'legacynone', 'none', '[]', 0, '2026-09-15T00:08:00.000Z');
      `);
      const historyBefore = database
        .prepare("SELECT * FROM mta_sts_policy_version ORDER BY id")
        .all();
      const currentBefore = database
        .prepare("SELECT * FROM mta_sts_policy ORDER BY tenant_id, domain")
        .all();
      database.exec(
        readFileSync(join(migrationsDirectory, "0084_mta_sts_revision_history.sql"), "utf8"),
      );
      expect(database.prepare("SELECT * FROM mta_sts_policy_version ORDER BY id").all()).toEqual(
        historyBefore,
      );
      expect(
        database.prepare("SELECT * FROM mta_sts_policy ORDER BY tenant_id, domain").all(),
      ).toEqual(currentBefore);
      database.exec(`
        INSERT INTO mta_sts_policy_version
          (tenant_id, domain, policy_id, mode, mx_patterns, max_age, body, created_at, published_at)
        VALUES ('default', 'revisions.example.invalid', 'bodya', 'testing', '["mx-a.example.invalid"]', 86400, 'A2', '2026-09-15T00:04:00.000Z', '2026-09-15T00:05:00.000Z');
      `);
      expect(
        database
          .prepare(
            "SELECT policy_id, body FROM mta_sts_policy_version WHERE domain = 'revisions.example.invalid' ORDER BY id",
          )
          .all(),
      ).toEqual([
        { policy_id: "bodya", body: "A1" },
        { policy_id: "bodyb", body: "B" },
        { policy_id: "bodya", body: "A2" },
      ]);
      expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(() =>
        database.exec(`
          INSERT INTO mta_sts_policy_version
            (tenant_id, domain, policy_id, mode, mx_patterns, max_age, body, created_at, published_at)
          VALUES ('default', 'revisions.example.invalid', 'not-valid!', 'testing', '[]', 1, 'invalid', '2026-09-15T00:09:00.000Z', NULL);
        `),
      ).toThrow();
      expect(() =>
        database.exec(`
          INSERT INTO mta_sts_policy_version
            (tenant_id, domain, policy_id, mode, mx_patterns, max_age, body, created_at, published_at)
          VALUES ('default', 'missing.example.invalid', 'orphanid', 'testing', '[]', 1, 'invalid', '2026-09-15T00:09:00.000Z', NULL);
        `),
      ).toThrow();
      expect(
        database
          .prepare("PRAGMA index_list('mta_sts_policy_version')")
          .all()
          .map((row) => row.name),
      ).toEqual(
        expect.arrayContaining([
          "mta_sts_policy_version_by_domain_created",
          "mta_sts_policy_version_by_domain_policy_revision",
          "mta_sts_policy_version_by_domain_published_revision",
        ]),
      );
    } finally {
      database.close();
    }
  });
});
