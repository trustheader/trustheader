import { expect, it } from 'vitest';

import {
  AlertMaintenanceProcessor,
  createD1AlertMaintenanceStore,
  type AlertMaintenanceStore,
  type FrozenAlertDigest,
  type PendingAlertDigest,
  type RetryableEventChannel,
} from '../../src/alerting/maintenance';
import type { AlertDatabase } from '../../src/alerting/repository';

it('rejects a non-canonical attempt timestamp before issuing SQL', async () => {
  let calls = 0;
  const database: AlertDatabase = {
    all: () => {
      calls += 1;
      return Promise.reject(new Error('database must not be called'));
    },
    first: () => {
      calls += 1;
      return Promise.reject(new Error('database must not be called'));
    },
    batch: () => {
      calls += 1;
      return Promise.reject(new Error('database must not be called'));
    },
  };
  const store = createD1AlertMaintenanceStore(database);

  await expect(
    store.appendAttempt('default', {
      attemptId: 'attempt-noncanonical-time',
      eventId: null,
      digestId: null,
      channelId: 'primary',
      attemptNumber: 1,
      at: '2026-08-19T03:01:00Z',
      outcome: 'delivered',
      statusCode: 200,
      detail: null,
    }),
  ).rejects.toThrow('alert attempt time is invalid');
  expect(calls).toBe(0);
});

it('retries only the failed event channel through attempts two and three', async () => {
  let now = Date.parse('2026-08-19T10:00:05.000Z');
  const operations: string[] = [];
  const work: RetryableEventChannel = retryWork();
  const store = eventStore(work, operations);
  const processor = new AlertMaintenanceProcessor({
    store,
    coordinator: {
      confirmEvent(key, token) {
        operations.push(`confirm:${key}:${token}`);
        return Promise.resolve(true);
      },
      scheduleNextRun(_kind, at) {
        operations.push(`schedule:${String(at)}`);
        return Promise.resolve();
      },
    },
    eventDelivery: {
      deliver(channelId, ...args: unknown[]) {
        const identity = args[1] as { readonly eventId?: unknown } | undefined;
        operations.push(`identity:${String(identity?.eventId)}`);
        operations.push(`deliver:${channelId}`);
        return Promise.resolve({
          outcome:
            operations.filter((value) => value.startsWith('deliver:'))
              .length === 1
              ? 'retryable-failure'
              : 'permanent-failure',
          statusCode: 503,
          detail: 'Synthetic failure.',
        });
      },
    },
    digestDelivery: unreachableDigestDelivery(),
    now: () => new Date(now),
    id: () => `attempt-${String(operations.length)}`,
  });

  await processor.processEventRetries('default');
  expect(operations).toEqual([
    'identity:17',
    'deliver:webhook-primary',
    'attempt:2:retryable-failure',
    `schedule:${String(now + 10_000)}`,
  ]);

  now += 10_000;
  await processor.processEventRetries('default');
  expect(operations.slice(4)).toEqual([
    'identity:17',
    'deliver:webhook-primary',
    'attempt:3:permanent-failure',
    'state:failed',
    'confirm:event-key:claim-token',
  ]);
});

it('keeps partial success delivered and never guesses a legacy null claim token', async () => {
  const operations: string[] = [];
  const store = eventStore(
    {
      ...retryWork(),
      claimToken: null,
      deliveryState: 'delivered',
      anotherChannelDelivered: true,
    },
    operations,
  );
  const processor = new AlertMaintenanceProcessor({
    store,
    coordinator: {
      confirmEvent: () => Promise.reject(new Error('must not confirm')),
      scheduleNextRun: () => Promise.resolve(),
    },
    eventDelivery: {
      deliver: () =>
        Promise.resolve({
          outcome: 'permanent-failure',
          statusCode: 400,
          detail: null,
        }),
    },
    digestDelivery: unreachableDigestDelivery(),
    now: () => new Date('2026-08-19T10:00:05.000Z'),
    id: () => 'attempt-2',
  });

  await processor.processEventRetries('default');
  expect(operations).toEqual(['attempt:2:permanent-failure']);
});

it('reconciles a persisted successful attempt after a parent-state crash', async () => {
  const operations: string[] = [];
  const store = eventStore(
    {
      ...retryWork(),
      lastOutcome: 'delivered',
      attemptNumber: 2,
    },
    operations,
  );
  const processor = new AlertMaintenanceProcessor({
    store,
    coordinator: {
      confirmEvent(key, token) {
        operations.push(`confirm:${key}:${token}`);
        return Promise.resolve(true);
      },
      scheduleNextRun: () => Promise.resolve(),
    },
    eventDelivery: {
      deliver: () => Promise.reject(new Error('must not redeliver')),
    },
    digestDelivery: unreachableDigestDelivery(),
    now: () => new Date('2026-08-19T10:00:05.000Z'),
  });

  await processor.processEventRetries('default');
  expect(operations).toEqual([
    'state:delivered',
    'confirm:event-key:claim-token',
  ]);
});

it('recovers a persisted obligation with no attempts after a dispatch crash', async () => {
  const operations: string[] = [];
  const processor = new AlertMaintenanceProcessor({
    store: eventStore(
      {
        ...retryWork(),
        attemptNumber: 1,
        lastAttemptAt: null,
        lastOutcome: null,
      },
      operations,
    ),
    coordinator: {
      confirmEvent(key, token) {
        operations.push(`confirm:${key}:${token}`);
        return Promise.resolve(true);
      },
      scheduleNextRun: () => Promise.resolve(),
    },
    eventDelivery: {
      deliver(channelId) {
        operations.push(`deliver:${channelId}`);
        return Promise.resolve({
          outcome: 'delivered',
          statusCode: 204,
          detail: null,
        });
      },
    },
    digestDelivery: unreachableDigestDelivery(),
    now: () => new Date('2026-08-19T10:00:05.000Z'),
    id: () => 'attempt-1',
  });

  await processor.processEventRetries('default');

  expect(operations).toEqual([
    'deliver:webhook-primary',
    'attempt:1:delivered',
    'state:delivered',
    'confirm:event-key:claim-token',
  ]);
});

it('does not let a missing retry timestamp block the remaining obligation', async () => {
  const operations: string[] = [];
  const processor = new AlertMaintenanceProcessor({
    store: eventStore(
      {
        ...retryWork(),
        lastAttemptAt: null,
        lastOutcome: 'retryable-failure',
      },
      operations,
    ),
    coordinator: {
      confirmEvent: () => Promise.resolve(true),
      scheduleNextRun: () => Promise.resolve(),
    },
    eventDelivery: {
      deliver: () =>
        Promise.resolve({
          outcome: 'permanent-failure',
          statusCode: 400,
          detail: null,
        }),
    },
    digestDelivery: unreachableDigestDelivery(),
    now: () => new Date('2026-08-19T10:00:05.000Z'),
    id: () => 'attempt-2',
  });

  await processor.processEventRetries('default');

  expect(operations).toEqual(['attempt:2:permanent-failure', 'state:failed']);
});

it('reschedules without starting another obligation when the chunk deadline is reached', async () => {
  const operations: string[] = [];
  const now = Date.parse('2026-08-19T10:00:05.000Z');
  const processor = new AlertMaintenanceProcessor({
    store: eventStore(retryWork(), operations),
    coordinator: {
      confirmEvent: () => Promise.reject(new Error('must not confirm')),
      scheduleNextRun(_kind, at) {
        operations.push(`schedule:${String(at)}`);
        return Promise.resolve();
      },
    },
    eventDelivery: {
      deliver: () => Promise.reject(new Error('must not deliver')),
    },
    digestDelivery: unreachableDigestDelivery(),
    now: () => new Date(now),
  });

  await processor.processEventRetries('default', { deadlineAt: now + 500 });

  expect(operations).toEqual([`schedule:${String(now)}`]);
});

it('freezes a digest once, retries it as a whole, then carries its members', async () => {
  let now = Date.parse('2026-08-19T11:00:00.000Z');
  const operations: string[] = [];
  let pending: PendingAlertDigest = {
    digestId: 'digest-1',
    channelId: 'email-primary',
    periodStart: '2026-08-19T09:00:00.000Z',
    periodEnd: '2026-08-19T09:00:00.000Z',
    attemptNumber: 0,
    lastAttemptAt: null,
    lastOutcome: null,
  };
  const digest: FrozenAlertDigest = {
    ...pending,
    periodEnd: new Date(now).toISOString(),
    members: [
      {
        eventId: 7,
        ruleType: 'failure-spike',
        policyDomain: 'example.invalid',
        eventType: 'failure-spike',
        severity: 'warn',
        detail: null,
        createdAt: '2026-08-19T09:00:00.000Z',
      },
    ],
  };
  const store: AlertMaintenanceStore = {
    listEventDeliveryObligations: () => Promise.resolve([]),
    listPendingDigests: () => Promise.resolve([pending]),
    freezeDigest(_tenantId, _digestId, periodEnd) {
      operations.push(`freeze:${periodEnd}`);
      pending = { ...pending, periodEnd };
      return Promise.resolve({ ...digest, periodEnd });
    },
    loadDigest() {
      operations.push('load');
      return Promise.resolve({ ...digest, ...pending });
    },
    appendAttempt(_tenantId, attempt) {
      operations.push(`attempt:${String(attempt.attemptNumber)}`);
      pending = {
        ...pending,
        attemptNumber: attempt.attemptNumber,
        lastAttemptAt: attempt.at,
        lastOutcome: attempt.outcome,
      };
      return Promise.resolve();
    },
    setEventDeliveryState: () => Promise.reject(new Error('event path')),
    setDigestDelivered: () => Promise.reject(new Error('must not deliver')),
    failDigestAndCarryForward(_tenantId, digestId, nextDigestId) {
      operations.push(`carry:${digestId}:${nextDigestId}`);
      return Promise.resolve();
    },
  };
  const processor = new AlertMaintenanceProcessor({
    store,
    coordinator: {
      confirmEvent: () => Promise.reject(new Error('event path')),
      scheduleNextRun(_kind, at) {
        operations.push(`schedule:${String(at)}`);
        return Promise.resolve();
      },
    },
    eventDelivery: { deliver: () => Promise.reject(new Error('event path')) },
    digestDelivery: {
      deliver(value) {
        operations.push(`deliver:${String(value.members.length)}`);
        return Promise.resolve({
          outcome: 'retryable-failure',
          statusCode: 503,
          detail: null,
        });
      },
    },
    now: () => new Date(now),
    id: () =>
      pending.attemptNumber < 3
        ? `attempt-${String(pending.attemptNumber + 1)}`
        : 'digest-2',
  });

  await processor.processDigests('default');
  now += 5_000;
  await processor.processDigests('default');
  now += 10_000;
  await processor.processDigests('default');

  expect(
    operations.filter((value) => value.startsWith('freeze:')),
  ).toHaveLength(1);
  expect(operations.filter((value) => value === 'deliver:1')).toHaveLength(3);
  expect(operations.at(-1)).toBe('carry:digest-1:digest-2');
});

function retryWork(): RetryableEventChannel {
  return {
    eventId: 17,
    eventKey: 'event-key',
    claimToken: 'claim-token',
    deliveryState: 'pending',
    request: {
      tenantId: 'default',
      ruleId: 2,
      ruleType: 'failure-spike',
      eventKey: 'event-key',
      policyDomain: 'example.invalid',
      eventType: 'failure-spike',
      severity: 'critical',
      detail: null,
      delivery: 'immediate',
      channelIds: ['webhook-primary'],
      dedupeWindowSeconds: 300,
    },
    channelId: 'webhook-primary',
    attemptNumber: 2,
    lastAttemptAt: '2026-08-19T10:00:00.000Z',
    lastOutcome: 'retryable-failure',
    anotherChannelDelivered: false,
  };
}

function eventStore(
  initial: RetryableEventChannel,
  operations: string[],
): AlertMaintenanceStore {
  let work: RetryableEventChannel | null = initial;
  return {
    listEventDeliveryObligations: () =>
      Promise.resolve(work === null ? [] : [work]),
    listPendingDigests: () => Promise.resolve([]),
    freezeDigest: () => Promise.reject(new Error('digest path')),
    loadDigest: () => Promise.reject(new Error('digest path')),
    appendAttempt(_tenantId, attempt) {
      operations.push(
        `attempt:${String(attempt.attemptNumber)}:${attempt.outcome}`,
      );
      work =
        attempt.outcome === 'retryable-failure' && attempt.attemptNumber < 3
          ? {
              ...initial,
              attemptNumber: attempt.attemptNumber + 1,
              lastAttemptAt: attempt.at,
              lastOutcome: attempt.outcome,
            }
          : null;
      return Promise.resolve();
    },
    setEventDeliveryState(_tenantId, _eventId, state) {
      operations.push(`state:${state}`);
      return Promise.resolve();
    },
    setDigestDelivered: () => Promise.reject(new Error('digest path')),
    failDigestAndCarryForward: () => Promise.reject(new Error('digest path')),
  };
}

function unreachableDigestDelivery() {
  return { deliver: () => Promise.reject(new Error('digest path')) };
}
