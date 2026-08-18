import type { Resolver } from '../../../shared/resolver';
import { parseMxRecords } from '../mx/dns';

export const DEFAULT_MAX_AGE_SECONDS = 1_209_600;
export const DEFAULT_MAX_AGE_JUSTIFICATION =
  'Fourteen days follows the protocol guidance to cache for weeks or longer while keeping the rollback window bounded for a newly generated policy.';

export interface MtastsPolicyGenerationInput {
  readonly domain: string;
  readonly resolver: Resolver;
  readonly id?: string;
  readonly maxAge?: number;
  readonly promoteToEnforce?: boolean;
}

export interface MtastsPolicyPreview {
  readonly status: 'preview';
  readonly requiresPublicationConfirmation: true;
  readonly domain: string;
  readonly id: string;
  readonly dnsRecord: string;
  readonly mode: 'testing' | 'enforce';
  readonly mx: readonly string[];
  readonly maxAge: number;
  readonly maxAgeJustification: string;
  readonly contentType: 'text/plain';
  readonly body: string;
}

export async function generateMtastsPolicyPreview(
  input: MtastsPolicyGenerationInput,
): Promise<MtastsPolicyPreview> {
  if (input.id !== undefined && !/^[A-Za-z0-9]{1,32}$/.test(input.id)) {
    throw new Error('Policy id must be 1 to 32 alphanumeric characters.');
  }
  if (
    input.maxAge !== undefined &&
    (!Number.isInteger(input.maxAge) ||
      input.maxAge < 0 ||
      input.maxAge > 31_557_600)
  ) {
    throw new Error(
      'Policy max_age must be an integer from 0 to 31557600 seconds.',
    );
  }
  const domain = normalizeDomain(input.domain);
  const response = await input.resolver.query(domain, 'MX');
  if (response.transport !== 'json' || response.message.Status !== 0) {
    throw new Error('MX lookup did not return a conclusive response.');
  }
  const mx = [
    ...new Set(
      [...parseMxRecords(response.message)]
        .sort(
          (left, right) =>
            left.preference - right.preference ||
            left.host.localeCompare(right.host),
        )
        .map(({ host }) => requiredMxHost(host)),
    ),
  ];
  if (mx.length === 0) {
    throw new Error('A policy requires at least one explicit MX host.');
  }
  const mode = input.promoteToEnforce === true ? 'enforce' : 'testing';
  const maxAge = input.maxAge ?? DEFAULT_MAX_AGE_SECONDS;
  const body = [
    'version: STSv1',
    `mode: ${mode}`,
    ...mx.map((host) => `mx: ${host}`),
    `max_age: ${String(maxAge)}`,
    '',
  ].join('\r\n');
  const id = input.id ?? (await generatePolicyId(body));

  return Object.freeze({
    status: 'preview',
    requiresPublicationConfirmation: true,
    domain,
    id,
    dnsRecord: `v=STSv1; id=${id}`,
    mode,
    mx: Object.freeze(mx),
    maxAge,
    maxAgeJustification: DEFAULT_MAX_AGE_JUSTIFICATION,
    contentType: 'text/plain',
    body,
  });
}

async function generatePolicyId(body: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body)),
  );
  return [...digest.subarray(0, 8)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

function normalizeDomain(value: string): string {
  const domain = value.trim().replace(/\.$/, '').toLowerCase();
  if (
    domain.length === 0 ||
    domain.length > 253 ||
    domain.split('.').some((label) => !validDnsLabel(label))
  ) {
    throw new Error('Policy domain is invalid.');
  }
  return domain;
}

function requiredMxHost(value: string): string {
  if (
    value.length === 0 ||
    value.length > 253 ||
    value.split('.').some((label) => !validDnsLabel(label))
  ) {
    throw new Error('MX lookup returned an invalid host.');
  }
  return value;
}

function validDnsLabel(label: string): boolean {
  return (
    label.length >= 1 &&
    label.length <= 63 &&
    /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)
  );
}
