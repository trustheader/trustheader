import { describe, expect, it, vi } from 'vitest';

import { createD1ExportTenantLister } from '../../../src/features/exports/processor';
import type { ExportPersistenceDatabase } from '../../../src/features/exports/persistence';

describe('scheduled export tenant listing', () => {
  it('bounds the query and skips malformed rows without dropping valid tenants', async () => {
    const all = vi.fn(() =>
      Promise.resolve([
        { tenant_id: 'tenant-a' },
        { tenant_id: '' },
        { tenant_id: null },
        { tenant_id: 'tenant-b' },
      ]),
    );
    const database = { all } as unknown as ExportPersistenceDatabase;

    await expect(createD1ExportTenantLister(database)()).resolves.toEqual([
      'tenant-a',
      'tenant-b',
    ]);
    expect(all).toHaveBeenCalledWith({
      sql: 'SELECT tenant_id FROM tenant ORDER BY tenant_id LIMIT ?1',
      params: [1_000],
    });
  });
});
