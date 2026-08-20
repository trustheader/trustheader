export interface DomainConnectRawRecord {
  readonly type: string;
  readonly name: string;
  readonly value: string;
}

export interface DomainConnectTemplateRecord {
  readonly type: string;
  readonly host: string;
  readonly data: string;
}

export interface DomainConnectTemplate {
  readonly syncBlock: boolean;
  readonly syncPubKeyDomain: string;
  readonly records: readonly DomainConnectTemplateRecord[];
}

export interface DomainConnectSigner {
  sign(unsignedQuery: string): Promise<string> | string;
}

export interface DomainConnectConfiguration {
  readonly applyEndpoint: string;
  readonly template: DomainConnectTemplate;
  readonly signer: DomainConnectSigner;
}

export interface CreateDomainConnectOnboardingInput {
  readonly rawRecords: readonly DomainConnectRawRecord[];
  readonly domain: string;
  readonly rua: string;
  readonly configuration?: DomainConnectConfiguration;
}

export interface DomainConnectReadBackEvidence {
  readonly observedAt: string;
  readonly records: readonly DomainConnectRawRecord[];
}

export type DomainConnectVerification =
  | {
      readonly status: 'unverified';
      readonly reason: 'redirect-completed-awaiting-dns-readback';
    }
  | {
      readonly status: 'unverified';
      readonly reason: 'dns-readback-does-not-match-expected-records';
    }
  | { readonly status: 'verified'; readonly observedAt: string };

export interface DomainConnectAwaitingVerification {
  readonly status: 'awaiting-redirect-verification';
  readonly rawRecords: readonly DomainConnectRawRecord[];
  readonly applyUrl: string;
  readonly verification: DomainConnectVerification;
}

export type DomainConnectOnboarding =
  | {
      readonly status: 'raw-records';
      readonly rawRecords: readonly DomainConnectRawRecord[];
      readonly reason: 'unavailable';
    }
  | DomainConnectAwaitingVerification;

export async function createDomainConnectOnboarding(
  input: CreateDomainConnectOnboardingInput,
): Promise<DomainConnectOnboarding> {
  const configuration = input.configuration;
  if (configuration === undefined) {
    return {
      status: 'raw-records',
      rawRecords: input.rawRecords,
      reason: 'unavailable',
    };
  }

  validateTemplate(configuration.template);
  const endpoint = new URL(configuration.applyEndpoint);
  if (
    endpoint.protocol !== 'https:' ||
    endpoint.search !== '' ||
    endpoint.hash !== ''
  ) {
    throw new Error('Domain Connect apply endpoint is invalid');
  }

  const unsignedQuery = new URLSearchParams([
    ['domain', input.domain],
    ['rua', input.rua],
    ['Key', configuration.template.syncPubKeyDomain],
  ]).toString();
  const signature = (await configuration.signer.sign(unsignedQuery)).trim();
  if (signature === '') throw new Error('Domain Connect signature is required');

  endpoint.search = `${unsignedQuery}&signature=${encodeURIComponent(signature)}`;
  return {
    status: 'awaiting-redirect-verification',
    rawRecords: input.rawRecords,
    applyUrl: endpoint.toString(),
    verification: {
      status: 'unverified',
      reason: 'redirect-completed-awaiting-dns-readback',
    },
  };
}

export function applyDomainConnectReadBack(
  onboarding: DomainConnectAwaitingVerification,
  evidence: DomainConnectReadBackEvidence,
): DomainConnectAwaitingVerification {
  const matches =
    onboarding.rawRecords.length > 0 &&
    onboarding.rawRecords.every((expected) =>
      evidence.records.some(
        (observed) =>
          observed.type.toLowerCase() === expected.type.toLowerCase() &&
          normalizeRecordName(observed.name) ===
            normalizeRecordName(expected.name) &&
          observed.value === expected.value,
      ),
    );
  return {
    ...onboarding,
    verification: matches
      ? { status: 'verified', observedAt: evidence.observedAt }
      : {
          status: 'unverified',
          reason: 'dns-readback-does-not-match-expected-records',
        },
  };
}

function normalizeRecordName(value: string): string {
  return value.trim().toLowerCase().replace(/\.$/u, '');
}

function validateTemplate(template: DomainConnectTemplate): void {
  if (template.syncBlock) {
    throw new Error('Domain Connect templates must set syncBlock to false');
  }
  if (!isHostname(template.syncPubKeyDomain)) {
    throw new Error('Domain Connect Key must name a public-key TXT hostname');
  }
  if (
    template.records.some((record) => record.type.toUpperCase() === 'APEXCNAME')
  ) {
    throw new Error('Domain Connect templates must not use APEXCNAME');
  }
  if (!template.records.some((record) => record.data.includes('%rua%'))) {
    throw new Error('Domain Connect template must declare the rua variable');
  }
}

function isHostname(value: string): boolean {
  const name = value.trim().replace(/\.$/u, '');
  return (
    name.length > 0 &&
    name.length <= 253 &&
    name
      .split('.')
      .every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/iu.test(label))
  );
}
