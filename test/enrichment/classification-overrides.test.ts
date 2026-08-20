import { describe, expect, it } from 'vitest';

import {
  classifySourceWithPersistedOverride,
  createSourceClassificationOverrideRepository,
  replaceClassificationOverrideTag,
} from '../../src/enrichment/classification-overrides';
import type {
  SourceDatabase,
  SourceQuery,
} from '../../src/features/sources/repository';

describe('persisted source-classification overrides', () => {
  it.each([
    'authorised-sender',
    'forwarder',
    'misconfigured',
    'unknown',
  ] as const)(
    'encodes any classification without discarding operator tags: %s',
    (value) => {
      expect(
        replaceClassificationOverrideTag(['reviewed', 'mail-flow'], value),
      ).toEqual(['mail-flow', 'reviewed', `source-classification:${value}`]);
    },
  );

  it('persists by tenant and is respected after a repository reload', async () => {
    const database = new MemorySourceDecisionDatabase([
      ['tenant-a', '192.0.2.45'],
      ['tenant-b', '192.0.2.45'],
    ]);
    const writer = createSourceClassificationOverrideRepository(database);

    await writer.save({
      tenantId: 'tenant-a',
      sourceIp: '192.0.2.45',
      classification: 'forwarder',
      decidedAt: '2026-08-20T05:00:00.000Z',
      decidedBy: 'service-token:test',
    });

    const reloaded = createSourceClassificationOverrideRepository(database);
    await expect(reloaded.load('tenant-a', '192.0.2.45')).resolves.toBe(
      'forwarder',
    );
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
      confidence: 'high',
      inferred: false,
    });
  });

  it('keeps the automatic unknown result when no persisted override exists', async () => {
    const repository = createSourceClassificationOverrideRepository(
      new MemorySourceDecisionDatabase([['tenant-a', '192.0.2.45']]),
    );

    await expect(
      classifySourceWithPersistedOverride(
        repository,
        'tenant-a',
        '192.0.2.45',
        automaticInput(),
      ),
    ).resolves.toMatchObject({
      classification: 'unknown',
      inferred: true,
    });
  });

  it('uses audit-first atomic statements and D1 result metadata', async () => {
    const batches: (readonly SourceQuery[])[] = [];
    const database = new MemorySourceDecisionDatabase([
      ['tenant-a', '192.0.2.45'],
    ]);
    database.captureBatches = batches;

    await createSourceClassificationOverrideRepository(database).save({
      tenantId: 'tenant-a',
      sourceIp: '192.0.2.45',
      classification: 'forwarder',
      decidedAt: '2026-08-20T05:00:00.000Z',
      decidedBy: 'service-token:test',
    });

    expect(batches).toHaveLength(1);
    expect(batches[0]?.[0]?.sql).toContain(
      'INSERT INTO source_decision_history',
    );
    expect(batches[0]?.[1]?.sql).toContain('INSERT INTO source_decision');
    expect(batches[0]?.every((query) => !query.sql.includes('changes()'))).toBe(
      true,
    );
  });

  it('does not treat reordered stored tags as an unchanged ordered value', async () => {
    const database = new MemorySourceDecisionDatabase([
      ['tenant-a', '192.0.2.45'],
    ]);
    database.seedDecision({
      tenantId: 'tenant-a',
      sourceIp: '192.0.2.45',
      tags: ['source-classification:forwarder', 'reviewed'],
    });

    await createSourceClassificationOverrideRepository(database).save({
      tenantId: 'tenant-a',
      sourceIp: '192.0.2.45',
      classification: 'forwarder',
      decidedAt: '2026-08-20T05:00:00.000Z',
      decidedBy: 'service-token:test',
    });

    expect(database.batchCalls).toBe(1);
    expect(database.storedTags('tenant-a', '192.0.2.45')).toEqual([
      'reviewed',
      'source-classification:forwarder',
    ]);
  });
});

function automaticInput() {
  return {
    forwarding: {
      label: 'inconclusive' as const,
      confidence: 'low' as const,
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

interface StoredDecision {
  readonly tenant_id: string;
  readonly source_ip: string;
  readonly decision: 'unreviewed';
  readonly tags: string;
  readonly note: null;
  readonly muted_until: null;
  readonly forwarding_verdict: null;
  readonly decided_at: string;
  readonly decided_by: string;
}

class MemorySourceDecisionDatabase implements SourceDatabase {
  private readonly sources: ReadonlySet<string>;
  private readonly decisions = new Map<string, StoredDecision>();
  captureBatches: (readonly SourceQuery[])[] | null = null;
  batchCalls = 0;

  constructor(sources: readonly (readonly [string, string])[]) {
    this.sources = new Set(
      sources.map(([tenant, source]) => key(tenant, source)),
    );
  }

  first<T>(query: SourceQuery): Promise<T | null> {
    const tenant = String(query.params[0]);
    const source = String(query.params[1]);
    if (query.sql.includes('FROM source_decision')) {
      return Promise.resolve(
        (this.decisions.get(key(tenant, source)) ?? null) as T | null,
      );
    }
    return Promise.resolve(
      (this.sources.has(key(tenant, source))
        ? { tenant_id: tenant }
        : null) as T | null,
    );
  }

  all<T>(): Promise<readonly T[]> {
    return Promise.resolve([]);
  }

  run(): Promise<void> {
    return Promise.resolve();
  }

  seedDecision(input: {
    readonly tenantId: string;
    readonly sourceIp: string;
    readonly tags: readonly string[];
  }): void {
    this.decisions.set(key(input.tenantId, input.sourceIp), {
      tenant_id: input.tenantId,
      source_ip: input.sourceIp,
      decision: 'unreviewed',
      tags: JSON.stringify(input.tags),
      note: null,
      muted_until: null,
      forwarding_verdict: null,
      decided_at: '2026-08-20T04:59:00.000Z',
      decided_by: 'service-token:prior',
    });
  }

  storedTags(tenantId: string, sourceIp: string): readonly string[] {
    const stored = this.decisions.get(key(tenantId, sourceIp));
    return stored === undefined ? [] : (JSON.parse(stored.tags) as string[]);
  }

  batch(queries: readonly SourceQuery[]) {
    this.batchCalls += 1;
    this.captureBatches?.push(queries);
    const currentWrite = queries[1];
    if (currentWrite === undefined) return Promise.resolve([]);
    const inserting = currentWrite.sql.includes('INSERT INTO source_decision');
    const values = currentWrite.params;
    const tenant = String(values[inserting ? 0 : 3]);
    const source = String(values[inserting ? 1 : 4]);
    this.decisions.set(key(tenant, source), {
      tenant_id: tenant,
      source_ip: source,
      decision: 'unreviewed',
      tags: String(values[inserting ? 2 : 0]),
      note: null,
      muted_until: null,
      forwarding_verdict: null,
      decided_at: String(values[inserting ? 3 : 1]),
      decided_by: String(values[inserting ? 4 : 2]),
    });
    return Promise.resolve([{ changes: 1 }, { changes: 1 }]);
  }
}

function key(tenantId: string, sourceIp: string): string {
  return `${tenantId}\u0000${sourceIp}`;
}
