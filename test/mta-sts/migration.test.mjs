import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, URL } from 'node:url';

import { describe, expect, it } from 'vitest';

const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url));
const migrationsDirectory = join(repositoryRoot, 'migrations');

describe('MTA-STS policy history migration', () => {
  it('materializes the pre-existing inactive policy for active domains only', () => {
    const database = databaseThrough('0014_mta_sts_versions.sql');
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
        readFileSync(
          join(migrationsDirectory, '0015_mta_sts_legacy_none.sql'),
          'utf8',
        ),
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
          domain: 'active.example.invalid',
          policy_id: 'Wave10LegacyNone',
          mode: 'none',
          mx_patterns: '[]',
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
          domain: 'active.example.invalid',
          policy_id: 'Wave10LegacyNone',
          body: 'version: STSv1\r\nmode: none\r\nmax_age: 86400\r\n',
        },
      ]);
    } finally {
      database.close();
    }
  });

  it('retains exact pending bodies under a tenant-scoped policy-id history', () => {
    const database = databaseThrough('0014_mta_sts_versions.sql');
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
        body: 'version: STSv1\r\nmode: enforce\r\nmx: mx.example.invalid\r\nmax_age: 86400\r\n',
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

  it('supports idempotent removal claims and conditional delete after DNS removal', () => {
    const database = databaseThrough('0014_mta_sts_versions.sql');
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
        'removing:Removal3',
        'default',
        'removal.example.invalid',
        'Removal3',
        'removing:Removal3',
      ];
      expect(claim.run(...claimValues).changes).toBe(1);
      expect(claim.run(...claimValues).changes).toBe(1);

      const deleteCurrent = database.prepare(`
        DELETE FROM mta_sts_policy
        WHERE tenant_id = ? AND domain = ? AND policy_id = ? AND published_at = ?
      `);
      const deleteValues = [
        'default',
        'removal.example.invalid',
        'Removal3',
        'removing:Removal3',
      ];
      expect(deleteCurrent.run(...deleteValues).changes).toBe(1);
      expect(deleteCurrent.run(...deleteValues).changes).toBe(0);
      expect(
        database
          .prepare(
            `SELECT body FROM mta_sts_policy_version
             WHERE tenant_id = 'default' AND domain = 'removal.example.invalid'`,
          )
          .get(),
      ).toEqual({ body: 'version: STSv1\r\nmode: none\r\nmax_age: 0\r\n' });
    } finally {
      database.close();
    }
  });
});

function databaseThrough(lastMigration) {
  const database = new DatabaseSync(':memory:');
  for (const migration of readdirSync(migrationsDirectory)
    .filter((name) => name.endsWith('.sql') && name <= lastMigration)
    .sort()) {
    database.exec(readFileSync(join(migrationsDirectory, migration), 'utf8'));
  }
  return database;
}
