import { describe, expect, it, vi } from 'vitest';

import {
  createIngestAddressDirectory,
  parseIngestRecipientIdentity,
  resolveIngestRecipient,
  type IngestAddressDirectory,
  type IngestAddressDirectoryDatabase,
  type IngestAddressDirectoryRow,
} from '../../src/ingest/addressing';

const REPORTING_DOMAIN = 'reports.example.invalid';
const CENTRAL_TOKEN = '000102030405060708090a0b0c0d0e0f1011121314151617';

describe('ingest recipient identity', () => {
  it('parses central catch-all and subaddressed recipients without I/O', () => {
    expect(
      parseIngestRecipientIdentity(
        `${CENTRAL_TOKEN}@${REPORTING_DOMAIN}`,
        REPORTING_DOMAIN,
      ),
    ).toEqual({
      kind: 'central-token',
      reportToken: CENTRAL_TOKEN,
      recipientDomain: REPORTING_DOMAIN,
    });
    expect(
      parseIngestRecipientIdentity(
        `aggregate+${CENTRAL_TOKEN.toUpperCase()}@REPORTS.EXAMPLE.INVALID.`,
        'REPORTS.EXAMPLE.INVALID',
      ),
    ).toEqual({
      kind: 'central-token',
      reportToken: CENTRAL_TOKEN,
      recipientDomain: REPORTING_DOMAIN,
    });
  });

  it('parses a per-zone recipient as the monitored policy domain', () => {
    expect(
      parseIngestRecipientIdentity(
        'reports@policy.example.invalid',
        REPORTING_DOMAIN,
      ),
    ).toEqual({
      kind: 'per-zone-domain',
      reportToken: null,
      recipientDomain: 'policy.example.invalid',
    });
  });

  it.each([
    'not-an-address',
    'bad local@reports.example.invalid',
    `not-a-token@${REPORTING_DOMAIN}`,
  ])('returns a closed null result for malformed recipient %s', (recipient) => {
    expect(
      parseIngestRecipientIdentity(recipient, REPORTING_DOMAIN),
    ).toBeNull();
  });
});

describe('total ingest address directory', () => {
  it('resolves central and per-zone identities to the field-complete result', async () => {
    const central = createIngestAddressDirectory(
      databaseWithRows([centralRow()]),
    );
    await expect(
      central.resolve({
        kind: 'central-token',
        reportToken: CENTRAL_TOKEN,
        recipientDomain: REPORTING_DOMAIN,
      }),
    ).resolves.toEqual({
      status: 'resolved',
      tenantId: 'tenant-a',
      policyDomain: 'policy.example.invalid',
      ingestMode: 'central',
    });

    const perZone = createIngestAddressDirectory(
      databaseWithRows([perZoneRow()]),
    );
    await expect(
      perZone.resolve({
        kind: 'per-zone-domain',
        reportToken: null,
        recipientDomain: 'zone.example.invalid',
      }),
    ).resolves.toEqual({
      status: 'resolved',
      tenantId: 'tenant-b',
      policyDomain: 'zone.example.invalid',
      ingestMode: 'per-zone',
    });
  });

  it('returns ambiguous for an active collision instead of choosing a row', async () => {
    const directory = createIngestAddressDirectory(
      databaseWithRows([
        centralRow(),
        centralRow({
          tenant_id: 'tenant-b',
          policy_domain: 'other.example.invalid',
        }),
      ]),
    );

    await expect(directory.resolve(centralIdentity())).resolves.toEqual({
      status: 'ambiguous',
    });
  });

  it.each([
    ['inactive', 'inactive'],
    ['removed', 'removed'],
  ] as const)('preserves the %s tombstone outcome', async (state, status) => {
    const directory = createIngestAddressDirectory(
      databaseWithRows([centralRow({ state })]),
    );

    await expect(directory.resolve(centralIdentity())).resolves.toEqual({
      status,
    });
  });

  it('returns unknown for an address absent from the directory', async () => {
    const directory = createIngestAddressDirectory(databaseWithRows([]));

    await expect(directory.resolve(centralIdentity())).resolves.toEqual({
      status: 'unknown',
    });
  });

  it('keeps storage failures retryable and classifies corrupt rows as permanent ambiguity', async () => {
    const failingDatabase: IngestAddressDirectoryDatabase = {
      all: () => Promise.reject(new Error('D1 temporarily unavailable')),
    };
    const failing = createIngestAddressDirectory(failingDatabase);
    await expect(failing.resolve(centralIdentity())).resolves.toEqual({
      status: 'unavailable',
      detail: 'D1 temporarily unavailable',
    });

    const corrupt = createIngestAddressDirectory(
      databaseWithRows([{ ...centralRow(), state: 'not-a-state' }]),
    );
    await expect(corrupt.resolve(centralIdentity())).resolves.toEqual({
      status: 'ambiguous',
    });
  });
});

describe('processor-facing recipient resolver', () => {
  it('uses the directory tenant for a new identity rather than the legacy fallback', async () => {
    const directory = directoryWithRows([centralRow()]);

    await expect(
      resolveIngestRecipient(
        {
          tenantId: 'default',
          envelopeTo: `${CENTRAL_TOKEN}@${REPORTING_DOMAIN}`,
          recipientIdentity: centralIdentity(),
        },
        directory,
        REPORTING_DOMAIN,
      ),
    ).resolves.toEqual({
      status: 'resolved',
      tenantId: 'tenant-a',
      policyDomain: 'policy.example.invalid',
      ingestMode: 'central',
    });
  });

  it('reconstructs a legacy identity and rejects a tenant disagreement', async () => {
    const directory = directoryWithRows([centralRow()]);
    const legacy = {
      tenantId: 'tenant-a',
      envelopeTo: `${CENTRAL_TOKEN}@${REPORTING_DOMAIN}`,
    };
    await expect(
      resolveIngestRecipient(legacy, directory, REPORTING_DOMAIN),
    ).resolves.toEqual({
      status: 'resolved',
      tenantId: 'tenant-a',
      policyDomain: 'policy.example.invalid',
      ingestMode: 'central',
    });

    await expect(
      resolveIngestRecipient(
        { ...legacy, tenantId: 'tenant-b' },
        directory,
        REPORTING_DOMAIN,
      ),
    ).resolves.toEqual({ status: 'ambiguous' });
  });

  it('does not look up malformed or envelope-disagreeing identities', async () => {
    const resolve = vi.fn<IngestAddressDirectory['resolve']>(() =>
      Promise.resolve({
        status: 'resolved',
        tenantId: 'tenant-a',
        policyDomain: 'policy.example.invalid',
        ingestMode: 'central',
      }),
    );
    const directory: IngestAddressDirectory = { resolve };

    await expect(
      resolveIngestRecipient(
        {
          tenantId: 'tenant-a',
          envelopeTo: `${CENTRAL_TOKEN}@${REPORTING_DOMAIN}`,
          recipientIdentity: {
            kind: 'central-token',
            reportToken: 'not-a-token',
            recipientDomain: REPORTING_DOMAIN,
          },
        },
        directory,
        REPORTING_DOMAIN,
      ),
    ).resolves.toEqual({ status: 'unknown' });

    await expect(
      resolveIngestRecipient(
        {
          tenantId: 'tenant-a',
          envelopeTo: `${CENTRAL_TOKEN}@${REPORTING_DOMAIN}`,
          recipientIdentity: {
            kind: 'central-token',
            reportToken: 'ffffffffffffffffffffffffffffffffffffffffffffffff',
            recipientDomain: REPORTING_DOMAIN,
          },
        },
        directory,
        REPORTING_DOMAIN,
      ),
    ).resolves.toEqual({ status: 'ambiguous' });

    await expect(
      resolveIngestRecipient(
        {
          tenantId: 'tenant-a',
          envelopeTo: 'malformed recipient',
        },
        directory,
        REPORTING_DOMAIN,
      ),
    ).resolves.toEqual({ status: 'unknown' });
    expect(resolve).not.toHaveBeenCalled();
  });

  it('preserves unavailable as retryable when a directory implementation throws', async () => {
    const directory: IngestAddressDirectory = {
      resolve: () => Promise.reject(new Error('directory is down')),
    };

    await expect(
      resolveIngestRecipient(
        {
          tenantId: 'tenant-a',
          envelopeTo: `${CENTRAL_TOKEN}@${REPORTING_DOMAIN}`,
          recipientIdentity: centralIdentity(),
        },
        directory,
        REPORTING_DOMAIN,
      ),
    ).resolves.toEqual({
      status: 'unavailable',
      detail: 'directory is down',
    });
  });
});

function centralIdentity() {
  return {
    kind: 'central-token' as const,
    reportToken: CENTRAL_TOKEN,
    recipientDomain: REPORTING_DOMAIN,
  };
}

function centralRow(
  overrides: Partial<IngestAddressDirectoryRow> = {},
): IngestAddressDirectoryRow {
  return {
    tenant_id: 'tenant-a',
    policy_domain: 'policy.example.invalid',
    ingest_mode: 'central',
    address_kind: 'central-token',
    address_key: CENTRAL_TOKEN,
    state: 'active',
    ...overrides,
  };
}

function perZoneRow(): IngestAddressDirectoryRow {
  return {
    tenant_id: 'tenant-b',
    policy_domain: 'zone.example.invalid',
    ingest_mode: 'per-zone',
    address_kind: 'per-zone-domain',
    address_key: 'zone.example.invalid',
    state: 'active',
  };
}

function databaseWithRows(
  rows: readonly unknown[],
): IngestAddressDirectoryDatabase {
  return {
    all<T>(): Promise<readonly T[]> {
      return Promise.resolve(rows.map((row) => row as T));
    },
  };
}

function directoryWithRows(rows: readonly unknown[]): IngestAddressDirectory {
  return createIngestAddressDirectory(databaseWithRows(rows));
}
