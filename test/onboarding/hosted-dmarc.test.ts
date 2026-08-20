import { describe, expect, it } from 'vitest';

import {
  createHostedDmarcModel,
  enableHostedDmarcDelegation,
  projectHostedDmarc,
  updateHostedDmarcPolicy,
} from '../../src/onboarding/hosted-dmarc';

describe('hosted DMARC delegation model', () => {
  it('projects a non-delegated policy as advisory customer DNS with the configured TTL', () => {
    const model = createHostedDmarcModel({
      domain: 'customer.example',
      policy: 'none',
      aggregateReportUris: ['mailto:reports@reports.example'],
      policyTtlSeconds: 900,
    });

    expect(projectHostedDmarc(model)).toEqual({
      mode: 'advisory',
      customerDnsActionRequired: true,
      recommendedRecord: {
        name: '_dmarc.customer.example',
        type: 'TXT',
        value: 'v=DMARC1; p=none; t=n; rua=mailto:reports@reports.example',
        ttlSeconds: 900,
      },
    });
  });

  it('opts in without changing policy and projects separate delegation and hosted TTLs', () => {
    const advisory = createHostedDmarcModel({
      domain: 'customer.example',
      policy: 'none',
      aggregateReportUris: ['mailto:reports@reports.example'],
      policyTtlSeconds: 900,
    });

    const delegated = enableHostedDmarcDelegation(advisory, {
      hostedRecordName: 'tenant.policy.hosted.example',
      delegationTtlSeconds: 3600,
      actor: 'operator-1',
      changedAt: '2026-08-20T20:45:00.000Z',
    });

    expect(projectHostedDmarc(delegated)).toEqual({
      mode: 'delegated',
      customerDelegationRecord: {
        name: '_dmarc.customer.example',
        type: 'CNAME',
        value: 'tenant.policy.hosted.example',
        ttlSeconds: 3600,
      },
      hostedPolicyRecord: {
        name: 'tenant.policy.hosted.example',
        type: 'TXT',
        value: 'v=DMARC1; p=none; t=n; rua=mailto:reports@reports.example',
        ttlSeconds: 900,
      },
    });
    expect(delegated.history).toEqual([
      {
        kind: 'delegation-enabled',
        actor: 'operator-1',
        changedAt: '2026-08-20T20:45:00.000Z',
        fromMode: 'advisory',
        toMode: 'delegated',
      },
    ]);
    expect(advisory.history).toEqual([]);
    expect(advisory.policy).toBe('none');
  });

  it('updates the hosted policy without requiring another customer DNS action', () => {
    const delegated = enableHostedDmarcDelegation(
      createHostedDmarcModel({
        domain: 'customer.example',
        policy: 'none',
        aggregateReportUris: ['mailto:reports@reports.example'],
        policyTtlSeconds: 900,
      }),
      {
        hostedRecordName: 'tenant.policy.hosted.example',
        delegationTtlSeconds: 3600,
        actor: 'operator-1',
        changedAt: '2026-08-20T20:45:00.000Z',
      },
    );

    const update = updateHostedDmarcPolicy(delegated, {
      targetPolicy: 'quarantine',
      actor: 'operator-2',
      changedAt: '2026-08-20T21:00:00.000Z',
      enforcementApproval: 'rollout-readiness-reviewed',
    });

    expect(update.customerDnsActionRequired).toBe(false);
    expect(projectHostedDmarc(update.model)).toEqual({
      mode: 'delegated',
      customerDelegationRecord: {
        name: '_dmarc.customer.example',
        type: 'CNAME',
        value: 'tenant.policy.hosted.example',
        ttlSeconds: 3600,
      },
      hostedPolicyRecord: {
        name: 'tenant.policy.hosted.example',
        type: 'TXT',
        value:
          'v=DMARC1; p=quarantine; t=n; rua=mailto:reports@reports.example',
        ttlSeconds: 900,
      },
    });
    expect(update.model.history.at(-1)).toEqual({
      kind: 'policy-changed',
      actor: 'operator-2',
      changedAt: '2026-08-20T21:00:00.000Z',
      fromPolicy: 'none',
      toPolicy: 'quarantine',
      fromRecordValue:
        'v=DMARC1; p=none; t=n; rua=mailto:reports@reports.example',
      toRecordValue:
        'v=DMARC1; p=quarantine; t=n; rua=mailto:reports@reports.example',
    });
    expect(delegated.policy).toBe('none');
    expect(delegated.history).toHaveLength(1);
  });

  it('rejects a direct jump from monitoring to reject enforcement', () => {
    const advisory = createHostedDmarcModel({
      domain: 'customer.example',
      policy: 'none',
      aggregateReportUris: ['mailto:reports@reports.example'],
      policyTtlSeconds: 900,
    });

    expect(() =>
      updateHostedDmarcPolicy(advisory, {
        targetPolicy: 'reject',
        actor: 'operator-1',
        changedAt: '2026-08-20T21:00:00.000Z',
        enforcementApproval: 'rollout-readiness-reviewed',
      }),
    ).toThrow('must pass through quarantine');
    expect(advisory.policy).toBe('none');
    expect(advisory.history).toEqual([]);
  });

  it('requires reviewed rollout readiness before tightening policy', () => {
    const advisory = createHostedDmarcModel({
      domain: 'customer.example',
      policy: 'none',
      aggregateReportUris: ['mailto:reports@reports.example'],
      policyTtlSeconds: 900,
    });

    expect(() =>
      updateHostedDmarcPolicy(advisory, {
        targetPolicy: 'quarantine',
        actor: 'operator-1',
        changedAt: '2026-08-20T21:00:00.000Z',
      }),
    ).toThrow('rollout readiness must be reviewed');
    expect(advisory.policy).toBe('none');
    expect(advisory.history).toEqual([]);
  });

  it('freezes every retained state and audit-history boundary', () => {
    const advisory = createHostedDmarcModel({
      domain: 'customer.example',
      policy: 'none',
      aggregateReportUris: ['mailto:reports@reports.example'],
      policyTtlSeconds: 900,
    });
    const delegated = enableHostedDmarcDelegation(advisory, {
      hostedRecordName: 'tenant.policy.hosted.example',
      delegationTtlSeconds: 3600,
      actor: 'operator-1',
      changedAt: '2026-08-20T20:45:00.000Z',
    });
    const updated = updateHostedDmarcPolicy(delegated, {
      targetPolicy: 'quarantine',
      actor: 'operator-2',
      changedAt: '2026-08-20T21:00:00.000Z',
      enforcementApproval: 'rollout-readiness-reviewed',
    }).model;

    expect(Object.isFrozen(advisory)).toBe(true);
    expect(Object.isFrozen(advisory.aggregateReportUris)).toBe(true);
    expect(Object.isFrozen(advisory.history)).toBe(true);
    expect(Object.isFrozen(delegated)).toBe(true);
    expect(Object.isFrozen(delegated.history)).toBe(true);
    expect(Object.isFrozen(delegated.history[0])).toBe(true);
    expect(Object.isFrozen(updated)).toBe(true);
    expect(Object.isFrozen(updated.history)).toBe(true);
    expect(updated.history.every((entry) => Object.isFrozen(entry))).toBe(true);
  });

  it.each([-1, 1.5, 2_147_483_648])(
    'rejects an invalid DNS TTL value of %s seconds',
    (policyTtlSeconds) => {
      expect(() =>
        createHostedDmarcModel({
          domain: 'customer.example',
          policy: 'none',
          aggregateReportUris: ['mailto:reports@reports.example'],
          policyTtlSeconds,
        }),
      ).toThrow('TTL');
    },
  );

  it.each([
    {
      actor: ' ',
      changedAt: '2026-08-20T20:45:00.000Z',
      error: 'actor',
    },
    {
      actor: 'operator-1',
      changedAt: 'not-a-time',
      error: 'time',
    },
  ])(
    'rejects invalid audit $error attribution',
    ({ actor, changedAt, error }) => {
      const advisory = createHostedDmarcModel({
        domain: 'customer.example',
        policy: 'none',
        aggregateReportUris: ['mailto:reports@reports.example'],
        policyTtlSeconds: 900,
      });

      expect(() =>
        enableHostedDmarcDelegation(advisory, {
          hostedRecordName: 'tenant.policy.hosted.example',
          delegationTtlSeconds: 3600,
          actor,
          changedAt,
        }),
      ).toThrow(error);
      expect(advisory.history).toEqual([]);
    },
  );

  it('does not manufacture audit history for an unchanged policy', () => {
    const advisory = createHostedDmarcModel({
      domain: 'customer.example',
      policy: 'none',
      aggregateReportUris: ['mailto:reports@reports.example'],
      policyTtlSeconds: 900,
    });

    expect(() =>
      updateHostedDmarcPolicy(advisory, {
        targetPolicy: 'none',
        actor: 'operator-1',
        changedAt: '2026-08-20T21:00:00.000Z',
      }),
    ).toThrow('unchanged');
    expect(advisory.history).toEqual([]);
  });

  it('keeps staged policy guidance fully available in advisory mode', () => {
    const advisory = createHostedDmarcModel({
      domain: 'customer.example',
      policy: 'none',
      aggregateReportUris: ['mailto:reports@reports.example'],
      policyTtlSeconds: 900,
    });
    const quarantine = updateHostedDmarcPolicy(advisory, {
      targetPolicy: 'quarantine',
      actor: 'operator-1',
      changedAt: '2026-08-20T21:00:00.000Z',
      enforcementApproval: 'rollout-readiness-reviewed',
    });
    const reject = updateHostedDmarcPolicy(quarantine.model, {
      targetPolicy: 'reject',
      actor: 'operator-2',
      changedAt: '2026-08-21T21:00:00.000Z',
      enforcementApproval: 'rollout-readiness-reviewed',
    });

    expect(quarantine.customerDnsActionRequired).toBe(true);
    expect(reject.customerDnsActionRequired).toBe(true);
    expect(projectHostedDmarc(reject.model)).toMatchObject({
      mode: 'advisory',
      customerDnsActionRequired: true,
      recommendedRecord: {
        value: 'v=DMARC1; p=reject; t=n; rua=mailto:reports@reports.example',
        ttlSeconds: 900,
      },
    });
    expect(reject.model.history).toHaveLength(2);
  });

  it('normalizes the customer domain and hosted policy name before projection', () => {
    const advisory = createHostedDmarcModel({
      domain: 'Customer.Example.',
      policy: 'none',
      aggregateReportUris: ['mailto:reports@reports.example'],
      policyTtlSeconds: 900,
    });
    const delegated = enableHostedDmarcDelegation(advisory, {
      hostedRecordName: 'Tenant.Policy.Hosted.Example.',
      delegationTtlSeconds: 3600,
      actor: 'operator-1',
      changedAt: '2026-08-20T21:00:00.000Z',
    });

    expect(projectHostedDmarc(delegated)).toMatchObject({
      customerDelegationRecord: {
        name: '_dmarc.customer.example',
        value: 'tenant.policy.hosted.example',
      },
      hostedPolicyRecord: { name: 'tenant.policy.hosted.example' },
    });
  });

  it('rejects an invalid customer domain', () => {
    expect(() =>
      createHostedDmarcModel({
        domain: 'bad..customer.example',
        policy: 'none',
        aggregateReportUris: ['mailto:reports@reports.example'],
        policyTtlSeconds: 900,
      }),
    ).toThrow('domain is invalid');
  });

  it('rejects an invalid hosted policy name', () => {
    const advisory = createHostedDmarcModel({
      domain: 'customer.example',
      policy: 'none',
      aggregateReportUris: ['mailto:reports@reports.example'],
      policyTtlSeconds: 900,
    });

    expect(() =>
      enableHostedDmarcDelegation(advisory, {
        hostedRecordName: '_policy.hosted.example',
        delegationTtlSeconds: 3600,
        actor: 'operator-1',
        changedAt: '2026-08-20T21:00:00.000Z',
      }),
    ).toThrow('policy name is invalid');
    expect(advisory.history).toEqual([]);
  });
});
