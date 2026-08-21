import { describe, expect, it, vi, type Mock } from 'vitest';

import { handleDomainsRequest } from '../../src/api/domains';
import type { DomainHandlerDependencies } from '../../src/api/domains';
import type { MonitoredDomainStore } from '../../src/data/domains';
import type { DomainDnsSnapshotStore } from '../../src/data/domain-snapshots';
import type { DomainCleanupStore } from '../../src/data/domain-cleanup';
import type { DomainDnsSnapshot } from '../../src/domains/snapshot';
import type { Resolver } from '../../src/shared/resolver';
import type { MonitoredDomainRow } from '../../src/shared/types';
import { createDelegationExitBundle } from '../../src/onboarding/delegation-exit';

const REPORTING = 'reports.example.invalid';
const TOKEN = 'b'.repeat(48);

const accessEnvironment = {
  ACCESS_TEAM_DOMAIN: 'https://team.cloudflareaccess.com',
  ACCESS_POLICY_AUD: 'a'.repeat(32),
};

function request(path: string, method = 'GET', requestBody?: unknown): Request {
  return new Request(`https://dashboard.example.invalid${path}`, {
    method,
    headers: {
      'cf-access-jwt-assertion': 'synthetic-access-token',
      ...(requestBody === undefined
        ? {}
        : { 'content-type': 'application/json' }),
    },
    ...(requestBody === undefined ? {} : { body: JSON.stringify(requestBody) }),
  });
}

function row(overrides: Partial<MonitoredDomainRow> = {}): MonitoredDomainRow {
  return {
    tenant_id: 'tenant-a',
    domain: 'other.invalid',
    added_at: '2026-08-18T00:00:00.000Z',
    ingest_mode: 'central',
    report_token: TOKEN,
    is_active: 1,
    intentionally_non_sending: null,
    ...overrides,
  };
}

function store(
  rows: MonitoredDomainRow[] = [],
  onInsert: () => void = () => undefined,
): MonitoredDomainStore & { insert: Mock; update: Mock; list: Mock } {
  return {
    list: vi.fn<MonitoredDomainStore['list']>(() => Promise.resolve(rows)),
    find: vi.fn<MonitoredDomainStore['find']>((_tenantId, domain) =>
      Promise.resolve(rows.find((item) => item.domain === domain) ?? null),
    ),
    insert: vi.fn<MonitoredDomainStore['insert']>(() => {
      onInsert();
      return Promise.resolve();
    }),
    update: vi.fn<MonitoredDomainStore['update']>(() => Promise.resolve(true)),
    remove: vi.fn<MonitoredDomainStore['remove']>(() => Promise.resolve(true)),
    retainedCounts: vi.fn<MonitoredDomainStore['retainedCounts']>(() =>
      Promise.resolve({ reports: 3, assessmentRuns: 2 }),
    ),
    observedMessageCount: vi.fn<
      NonNullable<MonitoredDomainStore['observedMessageCount']>
    >(() => Promise.resolve(0)),
  };
}

function txtResolver(answers: Record<string, string[]>): Resolver {
  const query = vi.fn((name: string): Promise<unknown> =>
    Promise.resolve({
      transport: 'json' as const,
      message: {
        Status: 0,
        Answer: (answers[name] ?? []).map((data) => ({
          name,
          type: 16,
          TTL: 60,
          data: `"${data}"`,
        })),
      },
    }),
  );
  return { query } as unknown as Resolver;
}

function snapshots(
  initial: DomainDnsSnapshot | null = null,
): DomainDnsSnapshotStore & { persist: Mock; latest: Mock } {
  let current = initial;
  return {
    persist: vi.fn<DomainDnsSnapshotStore['persist']>((snapshot) => {
      current = snapshot;
      return Promise.resolve();
    }),
    latest: vi.fn<DomainDnsSnapshotStore['latest']>(() =>
      Promise.resolve(current),
    ),
  };
}

function cleanupStore(): DomainCleanupStore & {
  removeAndEnqueue: Mock;
  retry: Mock;
} {
  return {
    removeAndEnqueue: vi.fn(() => Promise.resolve(true)),
    due: vi.fn(() => Promise.resolve([])),
    hasCentralReference: vi.fn(() => Promise.resolve(false)),
    complete: vi.fn(() => Promise.resolve()),
    retain: vi.fn(() => Promise.resolve()),
    retry: vi.fn(() => Promise.resolve()),
  };
}

function verifiedSnapshot(
  trigger: DomainDnsSnapshot['trigger'] = 'scheduled',
): DomainDnsSnapshot {
  return {
    id: 'snapshot-1',
    tenantId: 'tenant-a',
    domain: 'other.invalid',
    observedAt: '2026-08-19T00:00:00.000Z',
    trigger,
    records: [
      {
        recordKind: 'dmarc',
        lookupName: '_dmarc.other.invalid',
        recordType: 'TXT',
        selectorKey: '',
        answerIndex: 0,
        state: 'present',
        value: `"v=DMARC1; p=none; rua=mailto:${TOKEN}@${REPORTING}"`,
        preference: null,
        errorCode: null,
      },
      {
        recordKind: 'external-authorization',
        lookupName: `other.invalid._report._dmarc.${REPORTING}`,
        recordType: 'TXT',
        selectorKey: '',
        answerIndex: 0,
        state: 'present',
        value: '"v=DMARC1;"',
        preference: null,
        errorCode: null,
      },
    ],
  };
}

function dependencies(
  overrides: Partial<DomainHandlerDependencies> = {},
): DomainHandlerDependencies {
  return {
    accessEnvironment,
    accessVerification: {
      verifyToken: vi.fn(() => Promise.resolve({ sub: 'user-1' })),
    },
    tenantId: 'tenant-a',
    reportingDomain: REPORTING,
    domains: store(),
    snapshots: snapshots(),
    cleanup: cleanupStore(),
    createVerificationResolver: () => txtResolver({}),
    now: () => new Date('2026-08-18T12:00:00.000Z'),
    createReportToken: () => TOKEN,
    ...overrides,
  };
}

interface RecordShape {
  kind: string;
  name: string;
  type: string;
  value: string;
  publishedBy: string;
  rationale: string;
}

interface VerificationShape {
  status: string;
  checkedAt: string;
  records: RecordShape[];
  missingRecords: RecordShape[];
}

interface DetailShape {
  domain: string;
  reportAddress: string;
  health: Record<string, unknown> | null;
  requiredRecords: RecordShape[];
  verification: VerificationShape | null;
  intentionallyNonSending: boolean | null;
  recommendation: {
    complete: boolean;
    group: { kind: string; records: unknown[] };
  };
}

async function dataOf(response: Response): Promise<unknown> {
  const body: { data?: unknown } = await response.json();
  return body.data;
}

describe('domain management API', () => {
  it('rejects an unauthenticated request before touching storage', async () => {
    const domains = store();
    const response = await handleDomainsRequest(
      new Request('https://dashboard.example.invalid/api/v1/domains'),
      dependencies({ domains }),
    );
    expect(response.status).toBe(401);
    expect(domains.list.mock.calls).toHaveLength(0);
  });

  it('lists monitored domains with their report address', async () => {
    const response = await handleDomainsRequest(
      request('/api/v1/domains'),
      dependencies({ domains: store([row()]) }),
    );
    expect(response.status).toBe(200);
    const data = (await dataOf(response)) as { domains: unknown[] };
    expect(data.domains).toEqual([
      {
        domain: 'other.invalid',
        ingestMode: 'central',
        reportingDomain: REPORTING,
        reportAddress: `${TOKEN}@${REPORTING}`,
        addedAt: '2026-08-18T00:00:00.000Z',
        isActive: true,
        intentionallyNonSending: null,
        health: null,
      },
    ]);
  });

  it('returns the stored delegation exit bundle for a monitored domain', async () => {
    const bundle = createDelegationExitBundle({
      domain: 'other.invalid',
      dmarcRecord: `v=DMARC1; p=none; rua=mailto:${TOKEN}@${REPORTING}`,
      tlsRptRecord: `v=TLSRPTv1; rua=mailto:${TOKEN}@${REPORTING}`,
      mtaStsPolicy: {
        id: 'Policy1',
        mode: 'testing',
        maxAgeSeconds: 86400,
        mxPatterns: ['mx.other.invalid'],
        publishedAt: '2026-08-18T01:00:00.000Z',
      },
      changeHistory: [],
    });
    const loadDelegationExitBundle = vi.fn(() => Promise.resolve(bundle));

    const response = await handleDomainsRequest(
      request('/api/v1/domains/other.invalid/exit'),
      dependencies({
        domains: store([row()]),
        loadDelegationExitBundle,
      }),
    );

    expect(response.status).toBe(200);
    await expect(dataOf(response)).resolves.toEqual({ bundle });
    expect(loadDelegationExitBundle).toHaveBeenCalledWith(
      'tenant-a',
      'other.invalid',
      {
        dmarcRecord: `v=DMARC1; p=none; rua=mailto:${TOKEN}@${REPORTING}`,
        tlsRptRecord: `v=TLSRPTv1; rua=mailto:${TOKEN}@${REPORTING}`,
      },
    );
  });

  it('rejects PATCH on a delegation exit route without mutating the domain', async () => {
    const domains = store([row()]);
    const response = await handleDomainsRequest(
      request('/api/v1/domains/other.invalid/exit', 'PATCH', {
        isActive: false,
      }),
      dependencies({ domains }),
    );

    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET');
    expect(domains.update.mock.calls).toHaveLength(0);
  });

  it('keeps missing intent unknown and exposes a non-publishable recommendation', async () => {
    const legacyRow = row();
    delete legacyRow.intentionally_non_sending;
    const response = await handleDomainsRequest(
      request('/api/v1/domains/other.invalid'),
      dependencies({ domains: store([legacyRow]) }),
    );
    const data = (await dataOf(response)) as { domain: DetailShape };

    expect(data.domain.intentionallyNonSending).toBeNull();
    expect(data.domain.recommendation).toMatchObject({
      complete: false,
      group: { kind: 'evidence-unavailable' },
    });
  });

  it('persists an explicit non-sending assertion and returns the grouped hardening set', async () => {
    const domains = store([row()]);
    const response = await handleDomainsRequest(
      request('/api/v1/domains/other.invalid', 'PATCH', {
        intentionallyNonSending: true,
      }),
      dependencies({ domains }),
    );
    const data = (await dataOf(response)) as { domain: DetailShape };

    expect(response.status).toBe(200);
    expect(domains.update.mock.calls[0]).toEqual([
      'tenant-a',
      'other.invalid',
      'central',
      1,
      1,
    ]);
    expect(data.domain.intentionallyNonSending).toBe(true);
    expect(data.domain.recommendation).toMatchObject({
      complete: true,
      group: { kind: 'non-sending-hardening' },
    });
    expect(data.domain.recommendation.group.records).toHaveLength(3);
  });

  it('allows intent to be cleared back to unknown without treating it as sending', async () => {
    const domains = store([row({ intentionally_non_sending: 1 })]);
    const response = await handleDomainsRequest(
      request('/api/v1/domains/other.invalid', 'PATCH', {
        intentionallyNonSending: null,
      }),
      dependencies({ domains }),
    );
    const data = (await dataOf(response)) as { domain: DetailShape };

    expect(response.status).toBe(200);
    expect(domains.update.mock.calls[0]?.[4]).toBeNull();
    expect(data.domain.intentionallyNonSending).toBeNull();
    expect(data.domain.recommendation.complete).toBe(false);
  });

  it('persists an explicit sending assertion without generating no-mail records', async () => {
    const domains = store([row()]);
    const response = await handleDomainsRequest(
      request('/api/v1/domains/other.invalid', 'PATCH', {
        intentionallyNonSending: false,
      }),
      dependencies({ domains }),
    );
    const data = (await dataOf(response)) as {
      domain: DetailShape;
      change: { consequence: string };
    };

    expect(response.status).toBe(200);
    expect(domains.update.mock.calls[0]?.[4]).toBe(0);
    expect(data.domain.intentionallyNonSending).toBe(false);
    expect(data.domain.recommendation).toMatchObject({
      complete: false,
      group: { kind: 'evidence-unavailable' },
    });
    expect(data.change.consequence).toContain('marks the domain as sending');
  });

  it('projects stored health without resolving DNS and marks only results older than 36 hours stale', async () => {
    const createResolver = vi.fn(() => {
      throw new Error('GET list must not resolve DNS');
    });
    const snapshot = verifiedSnapshot();

    const response = await handleDomainsRequest(
      request('/api/v1/domains'),
      dependencies({
        domains: store([row()]),
        snapshots: snapshots(snapshot),
        createVerificationResolver: createResolver,
        now: () => new Date('2026-08-20T12:00:00.001Z'),
      }),
    );

    const data = (await dataOf(response)) as {
      domains: { health: Record<string, unknown> | null }[];
    };
    expect(data.domains[0]?.health).toEqual({
      status: 'verified',
      observedAt: snapshot.observedAt,
      isStale: true,
      staleAfterHours: 36,
      actionNeededCount: 0,
      uncheckedCount: 0,
      externalAuthorization: { required: true, status: 'published' },
    });
    expect(createResolver).not.toHaveBeenCalled();
  });

  it('keeps action-needed and unchecked counts separate at the exact staleness boundary', async () => {
    const snapshot = verifiedSnapshot();
    const response = await handleDomainsRequest(
      request('/api/v1/domains'),
      dependencies({
        domains: store([row()]),
        snapshots: snapshots({
          ...snapshot,
          records: snapshot.records.map((record) =>
            record.recordKind === 'dmarc'
              ? { ...record, state: 'absent' as const, value: null }
              : {
                  ...record,
                  state: 'unresolved' as const,
                  value: null,
                  errorCode: 'dns-error',
                },
          ),
        }),
        now: () => new Date('2026-08-20T12:00:00.000Z'),
      }),
    );
    const data = (await dataOf(response)) as {
      domains: { health: Record<string, unknown> | null }[];
    };

    expect(data.domains[0]?.health).toMatchObject({
      status: 'incomplete',
      isStale: false,
      actionNeededCount: 1,
      uncheckedCount: 1,
    });
  });

  it('adds a domain and returns the exact records to publish', async () => {
    const domains = store();
    const response = await handleDomainsRequest(
      request('/api/v1/domains', 'POST', {
        domain: 'Other.Invalid',
        ingestMode: 'central',
      }),
      dependencies({ domains }),
    );
    expect(response.status).toBe(201);
    const data = (await dataOf(response)) as { domain: DetailShape };
    expect(data.domain.requiredRecords).toEqual([
      expect.objectContaining({
        kind: 'dmarc-policy',
        name: '_dmarc.other.invalid',
        value: `v=DMARC1; p=none; rua=mailto:${TOKEN}@${REPORTING}`,
        publishedBy: 'customer',
      }),
      expect.objectContaining({
        kind: 'external-authorization',
        name: `other.invalid._report._dmarc.${REPORTING}`,
        publishedBy: 'platform',
      }),
    ]);
    expect(data.domain.verification).toMatchObject({ status: 'incomplete' });
  });

  it('previews an ingest-mode change without writing and states every DNS consequence', async () => {
    const domains = store([row()]);
    const publisher = {
      publish: vi.fn(),
      remove: vi.fn(),
    };

    const response = await handleDomainsRequest(
      request('/api/v1/domains/other.invalid', 'PATCH', {
        ingestMode: 'per-zone',
        preview: true,
      }),
      dependencies({ domains, authorizationPublisher: publisher }),
    );
    const data = (await dataOf(response)) as {
      change: Record<string, unknown>;
    };

    expect(response.status).toBe(200);
    expect(data.change).toMatchObject({
      currentIngestMode: 'central',
      requestedIngestMode: 'per-zone',
      currentIsActive: true,
      requestedIsActive: true,
      currentReportAddress: `${TOKEN}@${REPORTING}`,
      resultingReportAddress: 'dmarc@other.invalid',
      effect: 'report-address-changed',
      reportTokenPreserved: true,
    });
    expect(data.change.requiredRecordChanges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ action: 'update' }),
        expect.objectContaining({ action: 'withdraw' }),
      ]),
    );
    expect(domains.update.mock.calls).toHaveLength(0);
    expect(publisher.publish).not.toHaveBeenCalled();
    expect(publisher.remove).not.toHaveBeenCalled();
  });

  it('rejects an unacknowledged report-address change without writing', async () => {
    const domains = store([row()]);
    const response = await handleDomainsRequest(
      request('/api/v1/domains/other.invalid', 'PATCH', {
        ingestMode: 'per-zone',
      }),
      dependencies({ domains }),
    );

    expect(response.status).toBe(400);
    expect(domains.update.mock.calls).toHaveLength(0);
  });

  it('updates the row before withdrawing the obsolete platform record and preserves the report token', async () => {
    const order: string[] = [];
    const domains = store([row()]);
    domains.update.mockImplementationOnce(() => {
      order.push('update');
      return Promise.resolve(true);
    });
    const publisher = {
      publish: vi.fn(),
      remove: vi.fn(() => {
        order.push('remove');
        return Promise.resolve({ status: 'deleted' as const });
      }),
    };

    const response = await handleDomainsRequest(
      request('/api/v1/domains/other.invalid', 'PATCH', {
        ingestMode: 'per-zone',
        acknowledgeAddressChange: true,
      }),
      dependencies({ domains, authorizationPublisher: publisher }),
    );
    const data = (await dataOf(response)) as {
      domain: { reportAddress: string; ingestMode: string };
    };

    expect(response.status).toBe(200);
    expect(order.slice(0, 2)).toEqual(['update', 'remove']);
    expect(domains.update.mock.calls[0]).toEqual([
      'tenant-a',
      'other.invalid',
      'per-zone',
      1,
      null,
    ]);
    expect(data.domain).toMatchObject({
      ingestMode: 'per-zone',
      reportAddress: 'dmarc@other.invalid',
    });
  });

  it('deactivates without changing DNS and retains the existing report address', async () => {
    const domains = store([row()]);
    const publisher = { publish: vi.fn(), remove: vi.fn() };
    const response = await handleDomainsRequest(
      request('/api/v1/domains/other.invalid', 'PATCH', {
        isActive: false,
      }),
      dependencies({ domains, authorizationPublisher: publisher }),
    );
    const data = (await dataOf(response)) as {
      domain: { isActive: boolean; reportAddress: string };
      change: { consequence: string };
    };

    expect(response.status).toBe(200);
    expect(domains.update.mock.calls[0]).toEqual([
      'tenant-a',
      'other.invalid',
      'central',
      0,
      null,
    ]);
    expect(data.domain).toMatchObject({
      isActive: false,
      reportAddress: `${TOKEN}@${REPORTING}`,
    });
    expect(data.change.consequence).toContain('changes no DNS');
    expect(publisher.publish).not.toHaveBeenCalled();
    expect(publisher.remove).not.toHaveBeenCalled();
  });

  it('rejects missing verification configuration before mutating the row', async () => {
    const domains = store([row()]);
    const missingResolver = { ...dependencies({ domains }) };
    delete missingResolver.createVerificationResolver;
    const response = await handleDomainsRequest(
      request('/api/v1/domains/other.invalid', 'PATCH', { isActive: false }),
      missingResolver,
    );

    expect(response.status).toBe(500);
    expect(domains.update.mock.calls).toHaveLength(0);
  });

  it('reports a committed mutation as successful when its follow-up snapshot fails', async () => {
    const domains = store([row()]);
    const snapshotStore = snapshots(verifiedSnapshot());
    snapshotStore.persist.mockRejectedValueOnce(new Error('D1 unavailable'));
    const response = await handleDomainsRequest(
      request('/api/v1/domains/other.invalid', 'PATCH', { isActive: false }),
      dependencies({ domains, snapshots: snapshotStore }),
    );
    const data = (await dataOf(response)) as {
      domain: { isActive: boolean };
    };

    expect(response.status).toBe(200);
    expect(domains.update.mock.calls).toHaveLength(1);
    expect(data.domain.isActive).toBe(false);
  });

  it('inserts and publishes before snapshotting for response guidance', async () => {
    const order: string[] = [];
    const domains = store([], () => order.push('insert'));
    const snapshotStore = snapshots();
    snapshotStore.persist.mockImplementationOnce(() => {
      order.push('snapshot');
      return Promise.resolve();
    });
    const publisher = {
      publish: vi.fn(() => {
        order.push('publish');
        return Promise.resolve({ status: 'created' as const });
      }),
      remove: vi.fn(() =>
        Promise.resolve({ status: 'already-absent' as const }),
      ),
    };
    await handleDomainsRequest(
      request('/api/v1/domains', 'POST', {
        domain: 'other.invalid',
        ingestMode: 'central',
      }),
      dependencies({
        domains,
        snapshots: snapshotStore,
        authorizationPublisher: publisher,
      }),
    );
    expect(order).toEqual(['insert', 'publish', 'snapshot']);
  });

  it('captures and persists onboarding DNS before deriving guidance without a second lookup', async () => {
    const resolver = txtResolver({
      '_dmarc.other.invalid': [
        `v=DMARC1; p=none; rua=mailto:${TOKEN}@${REPORTING}`,
      ],
      [`other.invalid._report._dmarc.${REPORTING}`]: ['v=DMARC1;'],
    });
    const snapshotStore = snapshots();

    const response = await handleDomainsRequest(
      request('/api/v1/domains', 'POST', {
        domain: 'other.invalid',
        ingestMode: 'central',
      }),
      dependencies({
        snapshots: snapshotStore,
        createVerificationResolver: () => resolver,
      }),
    );

    const persisted = snapshotStore.persist.mock.calls[0]?.[0] as
      DomainDnsSnapshot | undefined;
    expect(response.status).toBe(201);
    expect(persisted?.trigger).toBe('onboarding');
    expect((resolver.query as Mock).mock.calls).toHaveLength(
      new Set(
        persisted?.records.map(
          (record) => `${record.lookupName}\u0000${record.recordType}`,
        ),
      ).size,
    );
  });

  it('still returns the domain when the authorization DNS write fails', async () => {
    const publisher = {
      publish: vi.fn(() =>
        Promise.resolve({ status: 'failed' as const, detail: 'refused' }),
      ),
      remove: vi.fn(() =>
        Promise.resolve({ status: 'already-absent' as const }),
      ),
    };
    const response = await handleDomainsRequest(
      request('/api/v1/domains', 'POST', {
        domain: 'other.invalid',
        ingestMode: 'central',
      }),
      dependencies({ authorizationPublisher: publisher }),
    );
    expect(response.status).toBe(201);
  });

  it('keeps the inserted domain repairable when snapshot persistence fails', async () => {
    const domains = store();
    const snapshotStore = snapshots();
    snapshotStore.persist.mockRejectedValueOnce(new Error('D1 unavailable'));

    const response = await handleDomainsRequest(
      request('/api/v1/domains', 'POST', {
        domain: 'other.invalid',
        ingestMode: 'central',
      }),
      dependencies({ domains, snapshots: snapshotStore }),
    );

    expect(response.status).toBe(500);
    expect(domains.insert.mock.calls).toHaveLength(1);
    expect(snapshotStore.persist.mock.calls).toHaveLength(1);
  });

  it('publishes no record for a domain whose reporting domain is internal', async () => {
    const publisher = {
      publish: vi.fn(),
      remove: vi.fn(() =>
        Promise.resolve({ status: 'already-absent' as const }),
      ),
    };
    await handleDomainsRequest(
      request('/api/v1/domains', 'POST', {
        domain: 'example.invalid',
        ingestMode: 'central',
      }),
      dependencies({ authorizationPublisher: publisher }),
    );
    expect(publisher.publish).not.toHaveBeenCalled();
  });

  it('rejects a duplicate domain and writes nothing', async () => {
    const domains = store([row()]);
    const response = await handleDomainsRequest(
      request('/api/v1/domains', 'POST', {
        domain: 'other.invalid',
        ingestMode: 'central',
      }),
      dependencies({ domains }),
    );
    expect(response.status).toBe(400);
    expect(domains.insert.mock.calls).toHaveLength(0);
  });

  it.each([
    { domain: 'other.invalid' },
    { domain: 'other.invalid', ingestMode: 'sideways' },
    { domain: 'not a domain', ingestMode: 'central' },
    { domain: 'other.invalid', ingestMode: 'central', extra: 1 },
  ])('rejects invalid add input %j', async (requestBody) => {
    const domains = store();
    const response = await handleDomainsRequest(
      request('/api/v1/domains', 'POST', requestBody),
      dependencies({ domains }),
    );
    expect(response.status).toBe(400);
    expect(domains.insert.mock.calls).toHaveLength(0);
  });

  it('verifies published records against live DNS', async () => {
    const response = await handleDomainsRequest(
      request('/api/v1/domains/other.invalid/verify', 'POST'),
      dependencies({
        domains: store([row()]),
        createVerificationResolver: () =>
          txtResolver({
            '_dmarc.other.invalid': [
              `v=DMARC1; p=none; rua=mailto:${TOKEN}@${REPORTING}`,
            ],
            [`other.invalid._report._dmarc.${REPORTING}`]: ['v=DMARC1;'],
          }),
      }),
    );
    const data = (await dataOf(response)) as {
      verification: VerificationShape;
    };
    expect(data.verification.status).toBe('verified');
    expect(data.verification.missingRecords).toEqual([]);
  });

  it('persists an on-demand refresh and returns verification from that observation', async () => {
    const snapshotStore = snapshots();
    const response = await handleDomainsRequest(
      request('/api/v1/domains/other.invalid/verify', 'POST'),
      dependencies({
        domains: store([row()]),
        snapshots: snapshotStore,
        createVerificationResolver: () =>
          txtResolver({
            '_dmarc.other.invalid': [
              `v=DMARC1; p=none; rua=mailto:${TOKEN}@${REPORTING}`,
            ],
            [`other.invalid._report._dmarc.${REPORTING}`]: ['v=DMARC1;'],
          }),
      }),
    );
    const data = (await dataOf(response)) as {
      verification: VerificationShape;
    };

    expect(response.status).toBe(200);
    expect(data.verification.status).toBe('verified');
    expect(snapshotStore.persist.mock.calls[0]?.[0]).toMatchObject({
      trigger: 'on-demand',
    });
  });

  it('reads detail verification from the latest snapshot without resolving again', async () => {
    const createResolver = vi.fn(() => {
      throw new Error('GET detail must not resolve DNS');
    });
    const snapshotStore = snapshots(verifiedSnapshot());

    const response = await handleDomainsRequest(
      request('/api/v1/domains/other.invalid'),
      dependencies({
        domains: store([row()]),
        snapshots: snapshotStore,
        createVerificationResolver: createResolver,
      }),
    );
    const data = (await dataOf(response)) as { domain: DetailShape };

    expect(response.status).toBe(200);
    expect(data.domain.verification).toMatchObject({ status: 'verified' });
    expect(data.domain.health).toMatchObject({
      status: 'verified',
      observedAt: '2026-08-19T00:00:00.000Z',
      isStale: false,
      staleAfterHours: 36,
      actionNeededCount: 0,
      uncheckedCount: 0,
    });
    expect(createResolver).not.toHaveBeenCalled();
    expect(snapshotStore.latest.mock.calls).toEqual([
      ['tenant-a', 'other.invalid'],
    ]);
  });

  it('keeps a detail read available when the stored snapshot domain is invalid', async () => {
    const snapshot = verifiedSnapshot();

    await expect(
      handleDomainsRequest(
        request('/api/v1/domains/other.invalid'),
        dependencies({
          domains: store([row()]),
          snapshots: snapshots({ ...snapshot, domain: 'not a domain' }),
        }),
      ),
    ).resolves.toMatchObject({ status: 200 });
  });

  it('treats an undecodable present TXT value as unverifiable, not missing', async () => {
    const malformed = verifiedSnapshot();
    const records = malformed.records.map((record) =>
      record.recordKind === 'dmarc'
        ? { ...record, value: '"unterminated' }
        : record,
    );
    const response = await handleDomainsRequest(
      request('/api/v1/domains/other.invalid'),
      dependencies({
        domains: store([row()]),
        snapshots: snapshots({ ...malformed, records }),
      }),
    );
    const data = (await dataOf(response)) as { domain: DetailShape };

    expect(data.domain.verification?.status).toBe('unverifiable');
    expect(data.domain.verification?.missingRecords).toEqual([]);
  });

  it('names the exact missing record when DNS is incomplete', async () => {
    const response = await handleDomainsRequest(
      request('/api/v1/domains/other.invalid/verify', 'POST'),
      dependencies({
        domains: store([row()]),
        createVerificationResolver: () =>
          txtResolver({
            [`other.invalid._report._dmarc.${REPORTING}`]: ['v=DMARC1;'],
          }),
      }),
    );
    const data = (await dataOf(response)) as {
      verification: VerificationShape;
    };
    expect(data.verification.status).toBe('incomplete');
    expect(data.verification.missingRecords).toHaveLength(1);
    expect(data.verification.missingRecords.map((item) => item.name)).toEqual([
      '_dmarc.other.invalid',
    ]);
  });

  it('reports unverifiable rather than missing when DNS cannot be reached', async () => {
    const failing = {
      query: vi.fn(() => Promise.reject(new Error('resolver down'))),
    } as unknown as Resolver;
    const response = await handleDomainsRequest(
      request('/api/v1/domains/other.invalid/verify', 'POST'),
      dependencies({
        domains: store([row()]),
        createVerificationResolver: () => failing,
      }),
    );
    const data = (await dataOf(response)) as {
      verification: VerificationShape;
    };
    expect(data.verification.status).toBe('unverifiable');
  });

  it('states the retention outcome when removing a domain', async () => {
    const response = await handleDomainsRequest(
      request('/api/v1/domains/other.invalid', 'DELETE'),
      dependencies({ domains: store([row()]) }),
    );
    const data = (await dataOf(response)) as {
      removal: Record<string, unknown>;
    };
    expect(data.removal).toMatchObject({
      reportsRetained: 3,
      assessmentRunsRetained: 2,
      archiveRetained: true,
      ingestDisposition: 'rejected-as-unknown',
    });
  });

  it('accepts a DELETE request with an empty body stream', async () => {
    const domains = store([row()]);
    const response = await handleDomainsRequest(
      new Request(
        'https://dashboard.example.invalid/api/v1/domains/other.invalid',
        {
          method: 'DELETE',
          headers: { 'cf-access-jwt-assertion': 'synthetic-access-token' },
          body: new Uint8Array(),
        },
      ),
      dependencies({ domains }),
    );

    expect(response.status).toBe(200);
  });

  it('removes the domain durably before recording provider deletion failure for retry', async () => {
    const domains = store([row()]);
    const cleanup = cleanupStore();
    const publisher = {
      publish: vi.fn(),
      remove: vi.fn(() =>
        Promise.resolve({ status: 'failed' as const, detail: 'refused' }),
      ),
    };

    const response = await handleDomainsRequest(
      request('/api/v1/domains/other.invalid', 'DELETE'),
      dependencies({ domains, cleanup, authorizationPublisher: publisher }),
    );

    expect(response.status).toBe(200);
    expect(cleanup.removeAndEnqueue.mock.calls[0]).toEqual([
      'tenant-a',
      'other.invalid',
      expect.objectContaining({
        recordName: `other.invalid._report._dmarc.${REPORTING}`,
        recordValue: 'v=DMARC1;',
      }),
    ]);
    expect(cleanup.retry.mock.calls).toHaveLength(1);
  });

  it('returns not-found for a domain this tenant does not monitor', async () => {
    const response = await handleDomainsRequest(
      request('/api/v1/domains/absent.invalid'),
      dependencies({ domains: store([]) }),
    );
    expect(response.status).toBe(404);
  });

  it('rejects an unsupported method', async () => {
    const response = await handleDomainsRequest(
      request('/api/v1/domains', 'PUT'),
      dependencies(),
    );
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET, POST');
  });
});
