import { describe, expect, it, vi } from 'vitest';

import { createD1MonitoredDomainStore } from '../../src/data/domains';

describe('D1 monitored-domain store', () => {
  it('updates only ingest mode and active state with the tenant bound first', async () => {
    const run = vi.fn(() => Promise.resolve({ meta: { changes: 1 } }));
    const statement = {
      bind: vi.fn(() => ({ run })),
    };
    const prepare = vi.fn((sql: string) => {
      void sql;
      return statement;
    });
    const store = createD1MonitoredDomainStore({ prepare } as never);

    await expect(
      store.update('tenant-a', 'example.invalid', 'per-zone', 0),
    ).resolves.toBe(true);

    const sql = prepare.mock.calls[0]?.[0] ?? '';
    expect(sql).toContain('UPDATE monitored_domain');
    expect(sql).toContain('ingest_mode = ?2');
    expect(sql).toContain('is_active = ?3');
    expect(sql).toContain('WHERE tenant_id = ?1 AND domain = ?4');
    expect(sql).not.toContain('report_token');
    expect(statement.bind).toHaveBeenCalledWith(
      'tenant-a',
      'per-zone',
      0,
      'example.invalid',
    );
    expect(run).toHaveBeenCalledOnce();
  });

  it('returns false when no monitored domain matches the tenant and domain', async () => {
    const run = vi.fn(() => Promise.resolve({ meta: { changes: 0 } }));
    const statement = {
      bind: vi.fn(() => ({ run })),
    };
    const prepare = vi.fn((sql: string) => {
      void sql;
      return statement;
    });
    const store = createD1MonitoredDomainStore({ prepare } as never);

    await expect(
      store.update('tenant-b', 'absent.invalid', 'central', 1),
    ).resolves.toBe(false);
  });
});
