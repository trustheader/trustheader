export interface HostedMtaStsCnameRecord {
  readonly name: string;
  readonly type: 'CNAME';
  readonly target: string;
  readonly purpose:
    | 'MTA-STS discovery'
    | 'Hosted policy endpoint'
    | 'Certificate validation and renewal';
  readonly explanation: string;
}

export interface CnameReadback {
  readonly status: 'present' | 'absent' | 'unresolved';
  readonly target?: string;
}

export interface CnameReadbackResolver {
  readonly query: (name: string) => Promise<CnameReadback>;
}

export type ProvisioningStatus = 'pending' | 'active' | 'blocked' | 'failed';

export interface HostedMtaStsProvisioning {
  readonly ownership: { readonly status: ProvisioningStatus };
  readonly certificate: { readonly status: ProvisioningStatus };
}

export interface CreateHostedMtaStsOnboardingInput {
  readonly domain: string;
  readonly delegationDomain: string;
  readonly resolver: CnameReadbackResolver;
  readonly provisioning: HostedMtaStsProvisioning;
}

export interface HostedMtaStsOnboarding {
  readonly disclosure: string;
  readonly records: readonly HostedMtaStsCnameRecord[];
  readonly verification: {
    readonly status: 'verified' | 'incomplete' | 'unresolved';
    readonly missing: readonly HostedMtaStsCnameRecord[];
    readonly unresolved: readonly HostedMtaStsCnameRecord[];
  };
  readonly progress: {
    readonly ownership: ProvisioningStatus;
    readonly certificate: ProvisioningStatus;
    readonly ready: boolean;
    readonly stalled: null | {
      readonly step:
        | 'dns-delegation'
        | 'dns-readback'
        | 'ownership-validation'
        | 'certificate-issuance';
      readonly guidance: string;
    };
  };
}

/**
 * Projects customer DNS obligations and observes them through an injected
 * resolver. This function never creates DNS records or custom hostnames.
 */
export async function createHostedMtaStsOnboarding(
  input: CreateHostedMtaStsOnboardingInput,
): Promise<HostedMtaStsOnboarding> {
  const domain = normalizeDomain(input.domain);
  const delegationDomain = normalizeDomain(input.delegationDomain);
  const records = recordsFor(domain, delegationDomain);
  const verification = await verify(records, input.resolver);
  const progress = progressFor(verification, input.provisioning);

  return {
    disclosure: `These CNAMEs delegate MTA-STS discovery, policy hosting, and certificate-validation renewal for mta-sts.${domain} to the hosted policy service. They do not grant access to the rest of ${domain}.`,
    records,
    verification,
    progress,
  };
}

function recordsFor(
  domain: string,
  delegationDomain: string,
): readonly HostedMtaStsCnameRecord[] {
  const discoveryName = `_mta-sts.${domain}`;
  const policyName = `mta-sts.${domain}`;
  const challengeName = `_acme-challenge.${policyName}`;
  return [
    {
      name: discoveryName,
      type: 'CNAME',
      target: `${discoveryName}.${delegationDomain}`,
      purpose: 'MTA-STS discovery',
      explanation: `Lets the hosted policy service publish the MTA-STS discovery record for ${domain}.`,
    },
    {
      name: policyName,
      type: 'CNAME',
      target: `${policyName}.${delegationDomain}`,
      purpose: 'Hosted policy endpoint',
      explanation: `Routes MTA-STS policy fetches for ${domain} to the hosted policy service.`,
    },
    {
      name: challengeName,
      type: 'CNAME',
      target: `${challengeName}.${delegationDomain}`,
      purpose: 'Certificate validation and renewal',
      explanation: `Lets the hosted policy service complete and renew the certificate for mta-sts.${domain}.`,
    },
  ];
}

async function verify(
  records: readonly HostedMtaStsCnameRecord[],
  resolver: CnameReadbackResolver,
): Promise<HostedMtaStsOnboarding['verification']> {
  const missing: HostedMtaStsCnameRecord[] = [];
  const unresolved: HostedMtaStsCnameRecord[] = [];
  for (const record of records) {
    try {
      const observed = await resolver.query(record.name);
      if (observed.status === 'unresolved') {
        unresolved.push(record);
      } else if (
        observed.status === 'absent' ||
        observed.target === undefined ||
        normalizeCnameTarget(observed.target) !== record.target
      ) {
        missing.push(record);
      }
    } catch {
      unresolved.push(record);
    }
  }
  return {
    status:
      missing.length > 0
        ? 'incomplete'
        : unresolved.length > 0
          ? 'unresolved'
          : 'verified',
    missing,
    unresolved,
  };
}

function progressFor(
  verification: HostedMtaStsOnboarding['verification'],
  provisioning: HostedMtaStsProvisioning,
): HostedMtaStsOnboarding['progress'] {
  const ownership = provisioning.ownership.status;
  const certificate = provisioning.certificate.status;
  const stalled = stalledStep(verification, ownership, certificate);
  return {
    ownership,
    certificate,
    ready:
      verification.status === 'verified' &&
      ownership === 'active' &&
      certificate === 'active',
    stalled,
  };
}

function stalledStep(
  verification: HostedMtaStsOnboarding['verification'],
  ownership: ProvisioningStatus,
  certificate: ProvisioningStatus,
): HostedMtaStsOnboarding['progress']['stalled'] {
  if (verification.missing.length > 0) {
    return {
      step: 'dns-delegation',
      guidance:
        'Publish each named CNAME with its exact target, then verify again.',
    };
  }
  if (verification.unresolved.length > 0) {
    return {
      step: 'dns-readback',
      guidance:
        'DNS read-back did not complete. Retry verification before treating the delegation as published.',
    };
  }
  if (ownership !== 'active') {
    return {
      step: 'ownership-validation',
      guidance:
        'The delegation is visible, but hostname ownership validation is not active yet. Check the provider validation detail before retrying.',
    };
  }
  if (certificate !== 'active') {
    return {
      step: 'certificate-issuance',
      guidance:
        'Hostname ownership is active, but the certificate for the literal mta-sts hostname is not active yet. Wait for issuance or correct the provider-reported validation error.',
    };
  }
  return null;
}

function normalizeDomain(value: string): string {
  const name = value.trim().toLowerCase().replace(/\.$/u, '');
  if (
    name.length === 0 ||
    name.length > 253 ||
    name
      .split('.')
      .some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))
  ) {
    throw new Error('Domain name is invalid');
  }
  return name;
}

function normalizeCnameTarget(value: string): string {
  return value.trim().toLowerCase().replace(/\.$/u, '');
}
