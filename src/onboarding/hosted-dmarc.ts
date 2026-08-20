import { writeDmarcRecord } from '../assessment/checks/dmarc/record';

export type HostedDmarcPolicy = 'none' | 'quarantine' | 'reject';

const MAX_DNS_TTL_SECONDS = 2_147_483_647;
const POLICY_RANK: Readonly<Record<HostedDmarcPolicy, number>> = {
  none: 0,
  quarantine: 1,
  reject: 2,
};

export interface CreateHostedDmarcModelInput {
  readonly domain: string;
  readonly policy: HostedDmarcPolicy;
  readonly aggregateReportUris: readonly string[];
  readonly policyTtlSeconds: number;
}

export interface HostedDmarcAdvisoryModel {
  readonly mode: 'advisory';
  readonly domain: string;
  readonly policy: HostedDmarcPolicy;
  readonly aggregateReportUris: readonly string[];
  readonly policyTtlSeconds: number;
  readonly history: readonly HostedDmarcChange[];
}

export interface HostedDmarcDelegationEnabledChange {
  readonly kind: 'delegation-enabled';
  readonly actor: string;
  readonly changedAt: string;
  readonly fromMode: 'advisory';
  readonly toMode: 'delegated';
}

export interface HostedDmarcPolicyChangedChange {
  readonly kind: 'policy-changed';
  readonly actor: string;
  readonly changedAt: string;
  readonly fromPolicy: HostedDmarcPolicy;
  readonly toPolicy: HostedDmarcPolicy;
  readonly fromRecordValue: string;
  readonly toRecordValue: string;
}

export type HostedDmarcChange =
  HostedDmarcDelegationEnabledChange | HostedDmarcPolicyChangedChange;

export interface HostedDmarcDelegatedModel {
  readonly mode: 'delegated';
  readonly domain: string;
  readonly policy: HostedDmarcPolicy;
  readonly aggregateReportUris: readonly string[];
  readonly policyTtlSeconds: number;
  readonly hostedRecordName: string;
  readonly delegationTtlSeconds: number;
  readonly history: readonly HostedDmarcChange[];
}

export interface EnableHostedDmarcDelegationInput {
  readonly hostedRecordName: string;
  readonly delegationTtlSeconds: number;
  readonly actor: string;
  readonly changedAt: string;
}

export type HostedDmarcModel =
  HostedDmarcAdvisoryModel | HostedDmarcDelegatedModel;

export interface UpdateHostedDmarcPolicyInput {
  readonly targetPolicy: HostedDmarcPolicy;
  readonly actor: string;
  readonly changedAt: string;
  readonly enforcementApproval?: 'rollout-readiness-reviewed';
}

export interface HostedDmarcPolicyUpdate {
  readonly model: HostedDmarcModel;
  readonly customerDnsActionRequired: boolean;
}

export interface HostedDmarcAdvisoryProjection {
  readonly mode: 'advisory';
  readonly customerDnsActionRequired: true;
  readonly recommendedRecord: {
    readonly name: string;
    readonly type: 'TXT';
    readonly value: string;
    readonly ttlSeconds: number;
  };
}

export interface HostedDmarcDelegatedProjection {
  readonly mode: 'delegated';
  readonly customerDelegationRecord: {
    readonly name: string;
    readonly type: 'CNAME';
    readonly value: string;
    readonly ttlSeconds: number;
  };
  readonly hostedPolicyRecord: {
    readonly name: string;
    readonly type: 'TXT';
    readonly value: string;
    readonly ttlSeconds: number;
  };
}

export function createHostedDmarcModel(
  input: CreateHostedDmarcModelInput,
): HostedDmarcAdvisoryModel {
  validateDnsTtl(input.policyTtlSeconds);
  return Object.freeze({
    mode: 'advisory',
    domain: normalizeDnsName(input.domain, 'Hosted DMARC domain'),
    policy: input.policy,
    aggregateReportUris: Object.freeze([...input.aggregateReportUris]),
    policyTtlSeconds: input.policyTtlSeconds,
    history: Object.freeze([]),
  });
}

export function enableHostedDmarcDelegation(
  model: HostedDmarcAdvisoryModel,
  input: EnableHostedDmarcDelegationInput,
): HostedDmarcDelegatedModel {
  validateDnsTtl(input.delegationTtlSeconds);
  const audit = auditAttribution(input.actor, input.changedAt);
  const change: HostedDmarcDelegationEnabledChange = Object.freeze({
    kind: 'delegation-enabled',
    actor: audit.actor,
    changedAt: audit.changedAt,
    fromMode: 'advisory',
    toMode: 'delegated',
  });
  return Object.freeze({
    ...model,
    mode: 'delegated',
    hostedRecordName: normalizeDnsName(
      input.hostedRecordName,
      'Hosted DMARC policy name',
    ),
    delegationTtlSeconds: input.delegationTtlSeconds,
    history: Object.freeze([...model.history, change]),
  });
}

export function updateHostedDmarcPolicy(
  model: HostedDmarcModel,
  input: UpdateHostedDmarcPolicyInput,
): HostedDmarcPolicyUpdate {
  const audit = auditAttribution(input.actor, input.changedAt);
  if (model.policy === input.targetPolicy) {
    throw new Error('Hosted DMARC policy is unchanged');
  }
  if (model.policy === 'none' && input.targetPolicy === 'reject') {
    throw new Error(
      'Hosted DMARC policy must pass through quarantine before reject enforcement',
    );
  }
  if (
    isTightening(model.policy, input.targetPolicy) &&
    input.enforcementApproval !== 'rollout-readiness-reviewed'
  ) {
    throw new Error(
      'Hosted DMARC rollout readiness must be reviewed before tightening policy',
    );
  }
  const fromRecordValue = dmarcRecordValue(model);
  const toRecordValue = dmarcRecordValue({
    ...model,
    policy: input.targetPolicy,
  });
  const change: HostedDmarcPolicyChangedChange = Object.freeze({
    kind: 'policy-changed',
    actor: audit.actor,
    changedAt: audit.changedAt,
    fromPolicy: model.policy,
    toPolicy: input.targetPolicy,
    fromRecordValue,
    toRecordValue,
  });
  const history: readonly HostedDmarcChange[] = Object.freeze([
    ...model.history,
    change,
  ]);
  const nextModel: HostedDmarcModel = Object.freeze({
    ...model,
    policy: input.targetPolicy,
    history,
  });
  return Object.freeze({
    model: nextModel,
    customerDnsActionRequired: model.mode === 'advisory',
  });
}

export function projectHostedDmarc(
  model: HostedDmarcModel,
): HostedDmarcAdvisoryProjection | HostedDmarcDelegatedProjection {
  if (model.mode === 'delegated') {
    return {
      mode: 'delegated',
      customerDelegationRecord: {
        name: `_dmarc.${model.domain}`,
        type: 'CNAME',
        value: model.hostedRecordName,
        ttlSeconds: model.delegationTtlSeconds,
      },
      hostedPolicyRecord: {
        name: model.hostedRecordName,
        type: 'TXT',
        value: dmarcRecordValue(model),
        ttlSeconds: model.policyTtlSeconds,
      },
    };
  }
  return {
    mode: 'advisory',
    customerDnsActionRequired: true,
    recommendedRecord: {
      name: `_dmarc.${model.domain}`,
      type: 'TXT',
      value: dmarcRecordValue(model),
      ttlSeconds: model.policyTtlSeconds,
    },
  };
}

function auditAttribution(
  actor: string,
  changedAt: string,
): { readonly actor: string; readonly changedAt: string } {
  const normalizedActor = actor.trim();
  if (normalizedActor === '') {
    throw new Error('Hosted DMARC change actor is required');
  }
  const parsed = new Date(changedAt);
  if (
    !Number.isFinite(parsed.getTime()) ||
    parsed.toISOString() !== changedAt
  ) {
    throw new Error(
      'Hosted DMARC change time must be a canonical ISO timestamp',
    );
  }
  return { actor: normalizedActor, changedAt };
}

function validateDnsTtl(value: number): void {
  if (!Number.isInteger(value) || value < 0 || value > MAX_DNS_TTL_SECONDS) {
    throw new Error('Hosted DMARC TTL must be a DNS 31-bit unsigned integer');
  }
}

function normalizeDnsName(value: string, label: string): string {
  const normalized = value.trim().toLowerCase().replace(/\.$/u, '');
  if (
    normalized.length === 0 ||
    normalized.length > 253 ||
    normalized.split('.').some((part) => !isDnsLabel(part))
  ) {
    throw new Error(`${label} is invalid`);
  }
  return normalized;
}

function isDnsLabel(value: string): boolean {
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(value);
}

function isTightening(
  fromPolicy: HostedDmarcPolicy,
  toPolicy: HostedDmarcPolicy,
): boolean {
  return POLICY_RANK[toPolicy] > POLICY_RANK[fromPolicy];
}

function dmarcRecordValue(model: HostedDmarcModel): string {
  return writeDmarcRecord({
    p: model.policy,
    t: 'n',
    rua: model.aggregateReportUris,
  });
}
