import { describe, expect, it, vi } from 'vitest';

import { createD1MonitoredDomainStore } from '../../src/data/domains';

describe('D1 monitored-domain store', () => {
  it('updates only ingest mode and active state with the tenant bound first', async () => {
    const statements: { sql: string; values: unknown[] }[] = [];
    const prepare = vi.fn((sql: string) => {
      const statement = {
        sql,
        values: [] as unknown[],
        bind(...values: unknown[]) {
          statement.values = values;
          statements.push(statement);
          return statement;
        },
      };
      return statement;
    });
    const batch = vi.fn((items: readonly unknown[]) => {
      void items;
      return Promise.resolve([
        { meta: { changes: 1 } },
        { meta: { changes: 1 } },
        { meta: { changes: 1 } },
      ]);
    });
    const store = createD1MonitoredDomainStore({ prepare, batch } as never);

    await expect(
      store.update('tenant-a', 'example.invalid', 'per-zone', 0),
    ).resolves.toBe(true);

    const monitoredUpdate = statements.find((item) =>
      item.sql.includes('UPDATE monitored_domain'),
    );
    const sql = monitoredUpdate?.sql ?? '';
    expect(sql).toContain('UPDATE monitored_domain');
    expect(sql).toContain('ingest_mode = ?2');
    expect(sql).toContain('is_active = ?3');
    expect(sql).toContain('WHERE tenant_id = ?1 AND domain = ?4');
    expect(sql).not.toContain('report_token');
    expect(monitoredUpdate?.values).toEqual([
      'tenant-a',
      'per-zone',
      0,
      'example.invalid',
    ]);
    expect(batch).toHaveBeenCalledOnce();
    expect(batch.mock.calls[0]?.[0]).toHaveLength(3);
  });

  it('returns false when no monitored domain matches the tenant and domain', async () => {
    const statement = {
      bind: vi.fn(() => statement),
    };
    const prepare = vi.fn((sql: string) => {
      void sql;
      return statement;
    });
    const batch = vi.fn((items: readonly unknown[]) => {
      void items;
      return Promise.resolve([
        { meta: { changes: 0 } },
        { meta: { changes: 0 } },
        { meta: { changes: 0 } },
      ]);
    });
    const store = createD1MonitoredDomainStore({ prepare, batch } as never);

    await expect(
      store.update('tenant-b', 'absent.invalid', 'central', 1),
    ).resolves.toBe(false);
  });
});
