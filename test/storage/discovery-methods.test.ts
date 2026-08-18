import { describe, expect, it } from 'vitest';

import {
  listDiscoveryMethodsByReceiver,
  type DiscoveryMethodSqlQuery,
} from '../../src/storage/discovery-methods';

describe('receiver discovery-method reporting', () => {
  it('groups recognized methods by normalized reporter-email domain', async () => {
    let query: DiscoveryMethodSqlQuery | undefined;
    const summaries = await listDiscoveryMethodsByReceiver(
      {
        all(value) {
          query = value;
          return Promise.resolve([
            {
              receiver: 'receiver.example',
              discovery_method: 'psl',
              report_count: 2,
            },
            {
              receiver: 'receiver.example',
              discovery_method: 'treewalk',
              report_count: 5,
            },
          ]);
        },
      },
      'tenant-a',
      'Example.Invalid.',
    );

    expect(query?.sql).toContain('lower(substr(reporter_email');
    expect(query?.sql).toContain("discovery_method IN ('psl', 'treewalk')");
    expect(query?.params).toEqual(['tenant-a', 'example.invalid']);
    expect(summaries).toEqual([
      {
        receiver: 'receiver.example',
        psl: 2,
        treewalk: 5,
        total: 7,
      },
    ]);
  });

  it('rejects malformed aggregate rows rather than reporting them', async () => {
    await expect(
      listDiscoveryMethodsByReceiver(
        {
          all: () =>
            Promise.resolve([
              {
                receiver: '',
                discovery_method: 'psl',
                report_count: 1,
              },
            ]),
        },
        'tenant-a',
        'example.invalid',
      ),
    ).rejects.toThrow('invalid row');
  });
});
