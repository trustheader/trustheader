import { expect, it } from 'vitest';

import { createAlertEvaluationHandler } from '../../src/coordination/handlers';

it.each([
  'https://app.example.invalid/prefix',
  'https://user@app.example.invalid',
  'https://app.example.invalid?mode=test',
  'https://app.example.invalid#fragment',
])(
  'rejects unsafe application base URL %s before database work',
  async (url) => {
    const handler = createAlertEvaluationHandler(
      alertingEnvironment({ APPLICATION_BASE_URL: url }),
      { evaluators: [], listPolicyDomains: () => Promise.resolve([]) },
    );

    await expect(handler.runChunk(chunk())).rejects.toThrow(
      'application base URL is invalid',
    );
  },
);

it('treats an empty webhook signing secret as absent in both delivery adapters', async () => {
  const handler = createAlertEvaluationHandler(
    alertingEnvironment({ WEBHOOK_SIGNING_SECRET: '' }),
    { evaluators: [], listPolicyDomains: () => Promise.resolve([]) },
  );

  await expect(handler.runChunk(chunk())).rejects.toThrow('database sentinel');
});

function alertingEnvironment(overrides: Readonly<Record<string, unknown>>) {
  return {
    DB: {
      prepare: () => {
        throw new Error('database sentinel');
      },
    },
    CACHE: {},
    REFERENCE_DATA: {},
    DNS_RESOLVER_PRIMARY: 'https://resolver.example.invalid/dns-query',
    DNS_RESOLVER_SECONDARY: 'https://resolver-backup.example.invalid/dns-query',
    REPORTING_DOMAIN: 'reports.example.invalid',
    EMAIL: { send: () => Promise.resolve({ messageId: 'unused' }) },
    TENANT_COORDINATOR: {
      getByName: () => ({}),
    },
    APPLICATION_BASE_URL: 'https://app.example.invalid',
    ...overrides,
  } as never;
}

function chunk() {
  return {
    tenantId: 'default',
    leaseId: 'lease-1',
    cursor: null,
    deadlineAt: Date.now() + 10_000,
  };
}
