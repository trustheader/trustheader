import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, URL } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  classifySourceWithPersistedOverride,
  createSourceClassificationOverrideRepository,
} from '../../src/enrichment/classification-overrides';

const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url));

describe('classification overrides against the applied schema', () => {
  it('reloads every classification from migration 0009 without crossing tenants', async () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      sqlite.exec(
        readFileSync(
          join(repositoryRoot, 'migrations/0001_initial.sql'),
          'utf8',
        ),
      );
      sqlite.exec(
        readFileSync(
          join(repositoryRoot, 'migrations/0009_source_decisions.sql'),
          'utf8',
        ),
      );
      seedSources(sqlite);
      const database = sqliteSourceDatabase(sqlite);
      const writer = createSourceClassificationOverrideRepository(database);
      const classifications = [
        'authorised-sender',
        'misconfigured',
        'unknown',
        'forwarder',
      ];

      for (const [index, classification] of classifications.entries()) {
        await writer.save({
          tenantId: 'tenant-a',
          sourceIp: '192.0.2.45',
          classification,
          decidedAt: new Date(Date.UTC(2026, 7, 20, 5, index)).toISOString(),
          decidedBy: 'service-token:schema-test',
        });
        const reloaded = createSourceClassificationOverrideRepository(database);
        await expect(reloaded.load('tenant-a', '192.0.2.45')).resolves.toBe(
          classification,
        );
      }

      const reloaded = createSourceClassificationOverrideRepository(database);
      await expect(reloaded.load('tenant-b', '192.0.2.45')).resolves.toBeNull();
      await expect(
        classifySourceWithPersistedOverride(
          reloaded,
          'tenant-a',
          '192.0.2.45',
          automaticInput(),
        ),
      ).resolves.toMatchObject({
        classification: 'forwarder',
        inferred: false,
      });
      expect(
        sqlite
          .prepare(
            'SELECT tags FROM source_decision WHERE tenant_id = ? AND source_ip = ?',
          )
          .get('tenant-a', '192.0.2.45'),
      ).toEqual({
        tags: '["reviewed","source-classification:forwarder"]',
      });
      expect(
        sqlite
          .prepare(
            'SELECT COUNT(*) AS count FROM source_decision_history WHERE tenant_id = ?',
          )
          .get('tenant-a'),
      ).toEqual({ count: 4 });
      expect(
        sqlite
          .prepare(
            'SELECT COUNT(*) AS count FROM source_decision WHERE tenant_id = ?',
          )
          .get('tenant-b'),
      ).toEqual({ count: 0 });
    } finally {
      sqlite.close();
    }
  });

  it('rolls back the decision when its audit insert fails', async () => {
    const sqlite = appliedSchema();
    try {
      sqlite.exec(`
        CREATE TRIGGER fail_classification_audit
        BEFORE INSERT ON source_decision_history
        BEGIN
          SELECT RAISE(FAIL, 'injected audit failure');
        END;
      `);
      const repository = createSourceClassificationOverrideRepository(
        sqliteSourceDatabase(sqlite),
      );

      await expect(
        repository.save({
          tenantId: 'tenant-a',
          sourceIp: '192.0.2.45',
          classification: 'forwarder',
          decidedAt: '2026-08-20T05:00:00.000Z',
          decidedBy: 'service-token:schema-test',
        }),
      ).rejects.toThrow('injected audit failure');

      expect(decisionTags(sqlite)).toBe('["reviewed"]');
      expect(historyCount(sqlite)).toBe(0);
    } finally {
      sqlite.close();
    }
  });

  it('retries an optimistic conflict without writing a false audit row', async () => {
    const sqlite = appliedSchema();
    let batchCalls = 0;
    try {
      const database = sqliteSourceDatabase(sqlite, () => {
        batchCalls += 1;
        if (batchCalls !== 1) return;
        sqlite
          .prepare(
            `UPDATE source_decision
             SET tags = ?, decided_at = ?, decided_by = ?
             WHERE tenant_id = ? AND source_ip = ?`,
          )
          .run(
            '["concurrent","reviewed"]',
            '2026-08-20T04:59:30.000Z',
            'service-token:concurrent',
            'tenant-a',
            '192.0.2.45',
          );
      });

      await createSourceClassificationOverrideRepository(database).save({
        tenantId: 'tenant-a',
        sourceIp: '192.0.2.45',
        classification: 'forwarder',
        decidedAt: '2026-08-20T05:00:00.000Z',
        decidedBy: 'service-token:schema-test',
      });

      expect(batchCalls).toBe(2);
      expect(decisionTags(sqlite)).toBe(
        '["concurrent","reviewed","source-classification:forwarder"]',
      );
      expect(historyCount(sqlite)).toBe(1);
    } finally {
      sqlite.close();
    }
  });
});

function automaticInput() {
  return {
    forwarding: {
      label: 'inconclusive',
      confidence: 'low',
      signals: [],
      likelyForwardedMessages: 0,
      likelyUnauthorisedMessages: 0,
      evaluatedFailureMessages: 0,
      periodsObserved: 0,
    },
    fcrdnsOk: null,
    knownForwarder: false,
  };
}

function sqliteSourceDatabase(sqlite, beforeBatch = () => {}) {
  return {
    first(query) {
      return Promise.resolve(
        sqlite.prepare(query.sql).get(...query.params) ?? null,
      );
    },
    all(query) {
      return Promise.resolve(sqlite.prepare(query.sql).all(...query.params));
    },
    run(query) {
      sqlite.prepare(query.sql).run(...query.params);
      return Promise.resolve();
    },
    batch(queries) {
      beforeBatch();
      sqlite.exec('BEGIN');
      const results = [];
      try {
        for (const query of queries) {
          const result = sqlite.prepare(query.sql).run(...query.params);
          results.push({ changes: Number(result.changes) });
        }
        sqlite.exec('COMMIT');
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
      return Promise.resolve(results);
    },
  };
}

function appliedSchema() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(
    readFileSync(join(repositoryRoot, 'migrations/0001_initial.sql'), 'utf8'),
  );
  sqlite.exec(
    readFileSync(
      join(repositoryRoot, 'migrations/0009_source_decisions.sql'),
      'utf8',
    ),
  );
  seedSources(sqlite);
  return sqlite;
}

function decisionTags(sqlite) {
  return sqlite
    .prepare(
      'SELECT tags FROM source_decision WHERE tenant_id = ? AND source_ip = ?',
    )
    .get('tenant-a', '192.0.2.45').tags;
}

function historyCount(sqlite) {
  return sqlite
    .prepare(
      'SELECT COUNT(*) AS count FROM source_decision_history WHERE tenant_id = ?',
    )
    .get('tenant-a').count;
}

function seedSources(sqlite) {
  sqlite.exec(`
    INSERT INTO tenant (tenant_id, name, created_at) VALUES
      ('tenant-a', 'Tenant A', '2026-08-20T00:00:00.000Z'),
      ('tenant-b', 'Tenant B', '2026-08-20T00:00:00.000Z');
    INSERT INTO source (
      tenant_id, ip, ptr, fcrdns_ok, asn, as_org, provider_key,
      classification, first_seen, last_seen
    ) VALUES
      ('tenant-a', '192.0.2.45', NULL, NULL, NULL, NULL, NULL, NULL,
       '2026-08-20T00:00:00.000Z', '2026-08-20T00:00:00.000Z'),
      ('tenant-b', '192.0.2.45', NULL, NULL, NULL, NULL, NULL, NULL,
       '2026-08-20T00:00:00.000Z', '2026-08-20T00:00:00.000Z');
    INSERT INTO source_decision (
      tenant_id, source_ip, decision, tags, note, muted_until,
      forwarding_verdict, decided_at, decided_by
    ) VALUES (
      'tenant-a', '192.0.2.45', 'unreviewed', '["reviewed"]', NULL, NULL,
      NULL, '2026-08-20T04:59:00.000Z', 'service-token:schema-test'
    );
  `);
}
