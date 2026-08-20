import { describe, expect, it } from 'vitest';

import {
  type DkimSelectorDatabase,
  type DkimSelectorObservationRow,
  type DkimSelectorQuery,
  listDkimSelectorObservations,
} from '../../src/storage/dkim-selectors';

describe('stored DKIM selector observations', () => {
  it('returns each selector with its sending source and report window', async () => {
    const issuedQueries: DkimSelectorQuery[] = [];
    const database: DkimSelectorDatabase = {
      all(
        query: DkimSelectorQuery,
      ): Promise<readonly DkimSelectorObservationRow[]> {
        issuedQueries.push(query);
        return Promise.resolve([
          {
            domain: 'example.invalid',
            selector: 'rotating-2026',
            source_ip: '192.0.2.10',
            first_seen: 1_735_689_600,
            last_seen: 1_767_225_600,
          },
          {
            domain: 'example.invalid',
            selector: 'rotating-2026',
            source_ip: '2001:db8::10',
            first_seen: 1_751_328_000,
            last_seen: 1_767_225_600,
          },
        ]);
      },
    };

    await expect(
      listDkimSelectorObservations(database, 'default', 'EXAMPLE.INVALID.'),
    ).resolves.toEqual([
      {
        domain: 'example.invalid',
        selector: 'rotating-2026',
        sourceIp: '192.0.2.10',
        firstSeen: 1_735_689_600,
        lastSeen: 1_767_225_600,
      },
      {
        domain: 'example.invalid',
        selector: 'rotating-2026',
        sourceIp: '2001:db8::10',
        firstSeen: 1_751_328_000,
        lastSeen: 1_767_225_600,
      },
    ]);
    expect(issuedQueries[0]?.params).toEqual(['default', 'example.invalid']);
    expect(issuedQueries[0]?.sql).toContain('auth.selector IS NOT NULL');
    expect(issuedQueries[0]?.sql).toContain(
      "report.authenticity_effective_disposition = 'include'",
    );
  });
});
