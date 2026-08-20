/* global URL */

import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url));
const migration = readFileSync(
  join(repositoryRoot, 'migrations', '0001_initial.sql'),
  'utf8',
);
const seed = readFileSync(
  join(repositoryRoot, 'test', 'fixtures', 'dx', 'seed.sql'),
  'utf8',
);

function counts(database) {
  return Object.fromEntries(
    [
      'tenant',
      'monitored_domain',
      'report',
      'dmarc_row',
      'dmarc_auth_dkim',
      'dmarc_auth_spf',
      'source',
      'source_label',
      'assessment_run',
      'assessment_finding',
      'mta_sts_policy',
      'tlsrpt_policy',
      'tlsrpt_failure',
      'alert_rule',
      'alert_event',
    ].map((table) => [
      table,
      database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count,
    ]),
  );
}

describe('local seed fixture', () => {
  it('is repeatable and contains only synthetic reserved-domain data', () => {
    const database = new DatabaseSync(':memory:');

    try {
      database.exec(migration);
      database.exec(seed);
      const firstCounts = counts(database);
      database.exec(seed);

      expect(counts(database)).toEqual(firstCounts);
      expect(
        database
          .prepare(
            "SELECT domain FROM monitored_domain WHERE tenant_id = 'default'",
          )
          .get().domain,
      ).toBe('example.invalid');
      expect(seed).not.toMatch(/tenant_id\s*=\s*['"]demo['"]/i);
      expect(seed).not.toMatch(/@(?:gmail|outlook|yahoo)\./i);
      expect(seed).not.toMatch(/\b(?:account|zone|tenant)-[0-9a-f]{8,}\b/i);
    } finally {
      database.close();
    }
  });
});
