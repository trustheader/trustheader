import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, URL } from 'node:url';

import { describe, expect, it } from 'vitest';

import { buildRolloutAssessment } from '../../../src/features/rollout';
import {
  applySenderOnboardingResolution,
  loadSenderOnboardingQueue,
  loadSenderInventoryForRollout,
} from '../../../src/features/sources/onboarding-repository';

const repositoryRoot = fileURLToPath(new URL('../../..', import.meta.url));

describe('durable sender onboarding queue', () => {
  it('projects tenant-scoped detected evidence and visible queue age', async () => {
    const sqlite = createDatabase();
    try {
      seedTenantSource(sqlite, {
        tenantId: 'default',
        sourceIp: '192.0.2.45',
        domain: 'example.invalid',
        firstSeen: '2026-06-01T00:00:00.000Z',
        periodStart: 1_769_904_000,
        periodEnd: 1_772_582_400,
        messageCount: 40,
        dkim: 'pass',
        spf: 'fail',
      });
      seedTenantSource(sqlite, {
        tenantId: 'tenant-b',
        sourceIp: '192.0.2.45',
        domain: 'other.invalid',
        firstSeen: '2026-07-01T00:00:00.000Z',
        periodStart: 1_772_496_000,
        periodEnd: 1_772_582_400,
        messageCount: 999,
        dkim: 'fail',
        spf: 'fail',
      });

      const queue = await loadSenderOnboardingQueue(
        sqliteSourceDatabase(sqlite),
        'default',
        '2026-08-20T00:00:00.000Z',
      );

      expect(queue).toEqual([
        expect.objectContaining({
          sourceIp: '192.0.2.45',
          state: 'detected',
          queueAgeDays: 80,
          stateChangedAt: '2026-06-01T00:00:00.000Z',
          messageCount: 40,
          authentication: { dkim: 'pass', spf: 'fail' },
          enrichment: expect.objectContaining({
            ptr: 'mail.example.invalid',
            asn: 64_500,
            networkOperator: 'Example Network',
          }),
          policyDomains: [
            expect.objectContaining({
              domain: 'example.invalid',
              messageCount: 40,
              authentication: 'pass',
              periodsObserved: 1,
            }),
          ],
        }),
      ]);
    } finally {
      sqlite.close();
    }
  });

  it('persists investigation and resolution, then feeds the resolution into classification', async () => {
    const sqlite = createDatabase();
    try {
      seedTenantSource(sqlite, {
        tenantId: 'default',
        sourceIp: '192.0.2.45',
        domain: 'example.invalid',
        firstSeen: '2026-08-01T00:00:00.000Z',
        periodStart: 1_754_006_400,
        periodEnd: 1_754_092_800,
        messageCount: 4,
        dkim: 'fail',
        spf: 'fail',
      });
      const database = sqliteSourceDatabase(sqlite);

      await applySenderOnboardingResolution(database, {
        tenantId: 'default',
        sourceIp: '192.0.2.45',
        resolution: { kind: 'needs-investigation' },
        decidedAt: '2026-08-20T09:00:00.000Z',
        decidedBy: 'service-token:test',
      });
      await expect(
        loadSenderOnboardingQueue(
          database,
          'default',
          '2026-08-20T10:00:00.000Z',
        ),
      ).resolves.toEqual([
        expect.objectContaining({
          state: 'needs-investigation',
          resolution: 'needs-investigation',
          stateChangedAt: '2026-08-20T09:00:00.000Z',
        }),
      ]);

      await applySenderOnboardingResolution(database, {
        tenantId: 'default',
        sourceIp: '192.0.2.45',
        resolution: { kind: 'mark-forwarder' },
        decidedAt: '2026-08-20T10:00:00.000Z',
        decidedBy: 'service-token:test',
      });
      await expect(
        loadSenderOnboardingQueue(
          database,
          'default',
          '2026-08-20T11:00:00.000Z',
        ),
      ).resolves.toEqual([
        expect.objectContaining({
          state: 'resolved',
          resolution: 'marked-forwarder',
          classification: 'forwarder',
          stateChangedAt: '2026-08-20T10:00:00.000Z',
        }),
      ]);

      const decision = sqlite
        .prepare(
          `SELECT decision, tags, forwarding_verdict
           FROM source_decision
           WHERE tenant_id = ? AND source_ip = ?`,
        )
        .get('default', '192.0.2.45');
      expect(decision).toEqual({
        decision: 'third-party',
        tags: '["source-classification:forwarder"]',
        forwarding_verdict: 'confirmed',
      });
      expect(
        sqlite
          .prepare(
            `SELECT COUNT(*) AS count
             FROM source_decision_history
             WHERE tenant_id = ? AND source_ip = ?`,
          )
          .get('default', '192.0.2.45'),
      ).toEqual({ count: 2 });
    } finally {
      sqlite.close();
    }
  });
});

describe('complete sender inventory for rollout', () => {
  it('exports every source with conservative auth status and observation evidence', async () => {
    const sqlite = createDatabase();
    try {
      for (let index = 1; index <= 101; index += 1) {
        const octet3 = Math.floor(index / 250);
        const octet4 = (index % 250) + 1;
        seedTenantSource(sqlite, {
          tenantId: 'default',
          sourceIp: `192.0.${String(octet3 + 2)}.${String(octet4)}`,
          domain: 'example.invalid',
          firstSeen: '2026-06-01T00:00:00.000Z',
          periodStart: 1_769_904_000,
          periodEnd: 1_772_582_400,
          messageCount: index,
          dkim: index === 101 ? 'fail' : index === 100 ? 'temperror' : 'pass',
          spf: index === 101 ? 'fail' : index === 100 ? 'none' : 'fail',
          reportId: index,
          rowId: index,
        });
      }
      const database = sqliteSourceDatabase(sqlite);
      await applySenderOnboardingResolution(database, {
        tenantId: 'default',
        sourceIp: '192.0.2.2',
        resolution: { kind: 'authorise', spfInclude: null },
        decidedAt: '2026-08-20T00:00:00.000Z',
        decidedBy: 'service-token:test',
      });

      const inventory = await loadSenderInventoryForRollout(
        database,
        'default',
        'example.invalid',
      );

      expect(inventory?.sources).toHaveLength(101);
      expect(inventory).toMatchObject({
        domain: 'example.invalid',
        observedSince: '2026-02-01T00:00:00.000Z',
        observedUntil: '2026-03-04T00:00:00.000Z',
      });
      expect(
        inventory?.sources.find(({ sourceIp }) => sourceIp === '192.0.2.2'),
      ).toMatchObject({
        sourceIp: '192.0.2.2',
        classification: 'authorised-sender',
        authentication: 'pass',
        periodsObserved: 1,
      });
      expect(
        inventory?.sources.find(({ sourceIp }) => sourceIp === '192.0.2.102'),
      ).toMatchObject({
        authentication: 'fail',
      });
      expect(
        inventory?.sources.find(({ sourceIp }) => sourceIp === '192.0.2.101'),
      ).toMatchObject({
        authentication: 'unknown',
      });

      const rollout = buildRolloutAssessment({
        policyDomain: 'example.invalid',
        inventory,
        reportObservations: [],
        currentPolicy: {
          record: 'v=DMARC1; p=none; rua=mailto:reports@example.invalid',
          observedAt: '2026-03-04T00:00:00.000Z',
        },
        now: '2026-03-05T00:00:00.000Z',
      });
      expect(rollout.observationWindow).toMatchObject({
        observedDays: 31,
        adequate: true,
      });
      expect(rollout.blockers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: 'low-frequency-sender' }),
          expect.objectContaining({ kind: 'unauthenticated-sender' }),
        ]),
      );
    } finally {
      sqlite.close();
    }
  });
});

function createDatabase() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(
    readFileSync(join(repositoryRoot, 'migrations/0001_initial.sql'), 'utf8'),
  );
  sqlite.exec(
    'ALTER TABLE report ADD COLUMN authenticity_effective_disposition TEXT',
  );
  sqlite.exec(
    readFileSync(
      join(repositoryRoot, 'migrations/0009_source_decisions.sql'),
      'utf8',
    ),
  );
  sqlite.exec(`
    INSERT INTO tenant (tenant_id, name, created_at)
    VALUES ('tenant-b', 'Second tenant', '2026-06-01T00:00:00.000Z');
    INSERT INTO monitored_domain (
      tenant_id, domain, added_at, ingest_mode, report_token, is_active
    ) VALUES
      ('default', 'example.invalid', '2026-06-01T00:00:00.000Z', 'central', 'token-a', 1),
      ('tenant-b', 'other.invalid', '2026-07-01T00:00:00.000Z', 'central', 'token-b', 1);
  `);
  return sqlite;
}

function seedTenantSource(
  sqlite,
  {
    tenantId,
    sourceIp,
    domain,
    firstSeen,
    periodStart,
    periodEnd,
    messageCount,
    dkim,
    spf,
    reportId = tenantId === 'default' ? 1 : 10_001,
    rowId = tenantId === 'default' ? 1 : 10_001,
  },
) {
  sqlite
    .prepare(
      `INSERT INTO source (
        tenant_id, ip, ptr, fcrdns_ok, asn, as_org, provider_key,
        classification, first_seen, last_seen
      ) VALUES (?, ?, ?, 1, 64500, 'Example Network', 'example-platform',
                NULL, ?, '2026-08-20T00:00:00.000Z')`,
    )
    .run(tenantId, sourceIp, `mail.${domain}`, firstSeen);
  sqlite
    .prepare(
      `INSERT INTO report (
        id, tenant_id, report_type, reporter_org, reporter_email,
        external_report_id, policy_domain, period_start, period_end,
        r2_key, schema_generation, received_at, record_count
      ) VALUES (?, ?, 'dmarc-aggregate', 'Example Receiver', ?, ?, ?, ?, ?, ?,
                'rfc9990', '2026-08-20T00:00:00.000Z', 1)`,
    )
    .run(
      reportId,
      tenantId,
      `receiver-${String(reportId)}@example.invalid`,
      `report-${String(reportId)}`,
      domain,
      periodStart,
      periodEnd,
      `raw/dmarc-aggregate/2026-08-20/${String(reportId)}.xml`,
    );
  sqlite
    .prepare(
      `INSERT INTO dmarc_row (
        id, tenant_id, report_id, source_ip, count, disposition,
        dkim_evaluated, spf_evaluated, header_from, envelope_from, envelope_to
      ) VALUES (?, ?, ?, ?, ?, 'none', ?, ?, ?, NULL, NULL)`,
    )
    .run(rowId, tenantId, reportId, sourceIp, messageCount, dkim, spf, domain);
}

function sqliteSourceDatabase(sqlite) {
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
