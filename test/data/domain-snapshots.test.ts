import { describe, expect, it, vi } from 'vitest';

import { createD1DomainSnapshotStore } from '../../src/data/domain-snapshots';

describe('D1 domain snapshot store', () => {
  it('reads the latest snapshot within its tenant scope', async () => {
    const first = vi.fn(() =>
      Promise.resolve({
        id: 'newest',
        tenant_id: 'tenant-a',
        domain: 'example.invalid',
        observed_at: '2026-08-19T00:00:00.000Z',
        trigger: 'scheduled',
      }),
    );
    const all = vi.fn(() => Promise.resolve({ results: [] }));
    const prepare = vi.fn(() => ({
      bind: vi.fn(() => ({ first, all, run: vi.fn() })),
    }));
    const snapshots = createD1DomainSnapshotStore({ prepare } as never);

    await expect(
      snapshots.latest('tenant-a', 'example.invalid'),
    ).resolves.toMatchObject({
      id: 'newest',
      tenantId: 'tenant-a',
      domain: 'example.invalid',
      records: [],
    });
    expect(prepare).toHaveBeenCalledWith(
      expect.stringContaining('ORDER BY observed_at DESC'),
    );
    expect(prepare).toHaveBeenCalledWith(
      expect.stringContaining('WHERE tenant_id = ? AND domain = ?'),
    );
  });
});
