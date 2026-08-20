import { describe, expect, it } from 'vitest';

import { createD1MtaStsPolicyRepository } from '../../src/mta-sts/repository';
import type { MtaStsPolicyVersion } from '../../src/mta-sts/publication';

describe('D1 MTA-STS publication coordination', () => {
  it('translates an identical pending policy unique conflict into an already-pending claim', async () => {
    const queries: string[] = [];
    const database: Pick<D1Database, 'prepare' | 'batch'> = {
      prepare(query: string) {
        queries.push(query);
        return new PendingStatement();
      },
      batch() {
        return Promise.reject(
          new Error(
            'UNIQUE constraint failed: mta_sts_policy_version.tenant_id, mta_sts_policy_version.domain, mta_sts_policy_version.policy_id',
          ),
        );
      },
    };
    const repository = createD1MtaStsPolicyRepository(database);

    await expect(repository.writeCandidate(pendingVersion())).resolves.toBe(
      false,
    );
    expect(queries.some((query) => query.includes('published_at = ?'))).toBe(
      true,
    );
  });

  it('claims the projection before conditionally stamping its version', async () => {
    const queries: string[] = [];
    const database: Pick<D1Database, 'prepare' | 'batch'> = {
      prepare(query: string) {
        queries.push(query);
        return new PendingStatement();
      },
      batch<T>() {
        return Promise.resolve([successResult<T>(), successResult<T>()]);
      },
    };
    const repository = createD1MtaStsPolicyRepository(database);

    await expect(
      repository.markPublished(
        'tenant-a',
        'example.invalid',
        'Version2',
        '2026-08-20T00:00:00.000Z',
      ),
    ).resolves.toBe(true);
    expect(queries[0]).toContain('UPDATE mta_sts_policy');
    expect(queries[1]).toContain('UPDATE mta_sts_policy_version');
    expect(queries[1]).toContain('EXISTS');
  });
});

function pendingVersion(): MtaStsPolicyVersion {
  return {
    tenantId: 'tenant-a',
    document: {
      domain: 'example.invalid',
      policyId: 'Version2',
      mode: 'enforce',
      mxPatterns: ['mx.example.invalid'],
      maxAge: 86400,
      body: 'version: STSv1\r\nmode: enforce\r\nmx: mx.example.invalid\r\nmax_age: 86400\r\n',
    },
    createdAt: '2026-08-20T00:00:00.000Z',
    publishedAt: null,
  };
}

class PendingStatement implements D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement {
    void values;
    return this;
  }

  first<T = unknown>(colName?: string): Promise<T | null> {
    void colName;
    return Promise.resolve({ policy_id: 'Version2' } as T);
  }

  run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return Promise.reject(new Error('not used by this test'));
  }

  all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return Promise.reject(new Error('not used by this test'));
  }

  raw<T = unknown[]>(options: {
    columnNames: true;
  }): Promise<[string[], ...T[]]>;
  raw<T = unknown[]>(options?: { columnNames?: false }): Promise<T[]>;
  raw<T = unknown[]>(options?: {
    columnNames?: boolean;
  }): Promise<T[] | [string[], ...T[]]> {
    void options;
    return Promise.reject(new Error('not used by this test'));
  }
}

function successResult<T>(): D1Result<T> {
  return {
    success: true,
    meta: {
      duration: 0,
      size_after: 0,
      rows_read: 0,
      rows_written: 0,
      last_row_id: 0,
      changed_db: true,
      changes: 1,
    },
    results: [],
  };
}
