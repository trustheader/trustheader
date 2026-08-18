export type FillRandom = (bytes: Uint8Array) => Uint8Array;

const REPORT_TOKEN_PATTERN = /^[a-f0-9]{48}$/;

export type IngestMode = 'central' | 'per-zone';

/**
 * Returns whether an SMTP envelope recipient belongs to the configured
 * reporting namespace. Malformed recipients and malformed reporting domains
 * fail closed.
 */
export function isRecipientWithinReportingDomain(
  envelopeRecipient: string,
  reportingDomain: string,
): boolean {
  const recipient = parseEnvelopeAddress(envelopeRecipient);
  const normalizedReportingDomain = normalizeDomain(reportingDomain);
  if (recipient === null || !isDnsName(normalizedReportingDomain)) {
    return false;
  }
  return (
    recipient.domain === normalizedReportingDomain ||
    recipient.domain.endsWith(`.${normalizedReportingDomain}`)
  );
}

export function isValidEnvelopeAddress(value: string): boolean {
  return parseEnvelopeAddress(value) !== null;
}

export interface IngestAddressRoute {
  readonly tenantId: string;
  readonly domain: string;
  readonly ingestMode: IngestMode;
  readonly reportToken: string;
  readonly active: boolean;
}

export type IngestAddressResolution =
  | {
      readonly status: 'resolved';
      readonly tenantId: string;
      readonly domain: string;
      readonly ingestMode: IngestMode;
    }
  | { readonly status: 'invalid' | 'unknown' | 'removed' | 'ambiguous' };

/** Generates a 192-bit token that is safe in an unquoted email local-part. */
export function generateReportToken(
  fillRandom: FillRandom = (bytes) => crypto.getRandomValues(bytes),
): string {
  const bytes = fillRandom(new Uint8Array(24));
  if (bytes.byteLength !== 24) {
    throw new Error('report-token randomness must contain exactly 24 bytes');
  }
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join(
    '',
  );
}

export function createCentralReportAddress(
  reportToken: string,
  reportingDomain: string,
): string {
  const normalizedToken = reportToken.trim().toLowerCase();
  const normalizedDomain = normalizeDomain(reportingDomain);
  if (!REPORT_TOKEN_PATTERN.test(normalizedToken)) {
    throw new Error(
      'report token must be a 192-bit lowercase hexadecimal value',
    );
  }
  if (!isDnsName(normalizedDomain)) {
    throw new Error('reporting domain is invalid');
  }
  return `${normalizedToken}@${normalizedDomain}`;
}

export interface ExternalAuthorizationRecord {
  readonly name: string;
  readonly value: 'v=DMARC1;';
}

export function createExternalAuthorizationRecord(
  policyDomain: string,
  reportingDomain: string,
): ExternalAuthorizationRecord {
  const policy = toAsciiDnsName(policyDomain);
  const destination = toAsciiDnsName(reportingDomain);
  if (policy === null || destination === null) {
    throw new Error('external authorization domains are invalid');
  }
  const name = `${policy}._report._dmarc.${destination}`;
  if (name.length > 253) {
    throw new Error('external authorization name exceeds the DNS limit');
  }
  return { name, value: 'v=DMARC1;' };
}

export function resolveIngestAddress(
  envelopeRecipient: string,
  reportingDomain: string,
  routes: readonly IngestAddressRoute[],
): IngestAddressResolution {
  const recipient = parseEnvelopeAddress(envelopeRecipient);
  if (recipient === null) return { status: 'invalid' };
  const token = recipient.localPart.split('+').at(-1) ?? '';
  const isCentral = recipient.domain === normalizeDomain(reportingDomain);
  if (isCentral && !REPORT_TOKEN_PATTERN.test(token)) {
    return { status: 'invalid' };
  }
  const matches = routes.filter((route) =>
    isCentral
      ? route.ingestMode === 'central' &&
        route.reportToken.toLowerCase() === token
      : route.ingestMode === 'per-zone' &&
        normalizeDomain(route.domain) === recipient.domain,
  );
  if (matches.length === 0) return { status: 'unknown' };
  const active = matches.filter((route) => route.active);
  if (active.length === 0) return { status: 'removed' };
  if (active.length > 1) return { status: 'ambiguous' };
  const route = active[0];
  if (route === undefined) return { status: 'unknown' };
  return {
    status: 'resolved',
    tenantId: route.tenantId,
    domain: normalizeDomain(route.domain),
    ingestMode: route.ingestMode,
  };
}

function parseEnvelopeAddress(
  value: string,
): { localPart: string; domain: string } | null {
  const normalized = value.trim().toLowerCase();
  const separator = normalized.lastIndexOf('@');
  if (
    separator <= 0 ||
    separator !== normalized.indexOf('@') ||
    separator === normalized.length - 1 ||
    separator > 64 ||
    normalized.length > 254
  ) {
    return null;
  }
  const localPart = normalized.slice(0, separator);
  const domain = normalizeDomain(normalized.slice(separator + 1));
  if (
    !/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/.test(localPart) ||
    !isDnsName(domain)
  ) {
    return null;
  }
  return {
    localPart,
    domain,
  };
}

function normalizeDomain(value: string): string {
  return value.trim().toLowerCase().replace(/\.$/, '');
}

function isDnsName(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 253 &&
    value
      .split('.')
      .every(
        (label) =>
          label.length > 0 &&
          label.length <= 63 &&
          /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label),
      )
  );
}

function toAsciiDnsName(value: string): string | null {
  const candidate = value.trim().replace(/\.$/, '');
  if (candidate === '' || !/^[\p{L}\p{N}\p{M}.-]+$/u.test(candidate)) {
    return null;
  }
  try {
    const hostname = new URL(`https://${candidate}`).hostname
      .toLowerCase()
      .replace(/\.$/, '');
    return isDnsName(hostname) && !isIpv4Literal(hostname) ? hostname : null;
  } catch {
    return null;
  }
}

function isIpv4Literal(value: string): boolean {
  const labels = value.split('.');
  return labels.length === 4 && labels.every((label) => /^\d+$/.test(label));
}
