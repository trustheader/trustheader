import type {
  IngestAddressDirectoryResult,
  IngestRecipientIdentity,
} from '../shared/types';
import type { IngestAddressDirectory } from './address-directory';

const REPORT_TOKEN_PATTERN = /^[a-f0-9]{48}$/u;

export interface ParsedEnvelopeAddress {
  readonly localPart: string;
  readonly domain: string;
}

/**
 * Parses only the SMTP envelope address. This function deliberately performs
 * no directory or other binding lookup, so it is safe to call from email().
 */
export function parseEnvelopeAddress(
  value: unknown,
): ParsedEnvelopeAddress | null {
  if (typeof value !== 'string') return null;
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
    !/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/u.test(localPart) ||
    !isDnsName(domain)
  ) {
    return null;
  }
  return { localPart, domain };
}

/**
 * Converts an envelope recipient into the frozen queue identity. A null
 * result is the closed, unresolvable outcome for malformed input.
 */
export function parseIngestRecipientIdentity(
  envelopeRecipient: unknown,
  reportingDomain: unknown,
): IngestRecipientIdentity | null {
  const recipient = parseEnvelopeAddress(envelopeRecipient);
  if (recipient === null || typeof reportingDomain !== 'string') return null;

  const normalizedReportingDomain = normalizeDomain(reportingDomain);
  if (
    isDnsName(normalizedReportingDomain) &&
    recipient.domain === normalizedReportingDomain
  ) {
    const reportToken = recipient.localPart.slice(
      recipient.localPart.lastIndexOf('+') + 1,
    );
    if (!REPORT_TOKEN_PATTERN.test(reportToken)) return null;
    return {
      kind: 'central-token',
      reportToken,
      recipientDomain: normalizedReportingDomain,
    };
  }

  // Per-zone delivery is addressed at the monitored policy domain itself.
  // The reporting-domain namespace gate is owned by the email Worker; this
  // parser only extracts the identity and does not perform that gate again.
  return {
    kind: 'per-zone-domain',
    reportToken: null,
    recipientDomain: recipient.domain,
  };
}

export function normalizeIngestRecipientIdentity(
  value: unknown,
): IngestRecipientIdentity | null {
  if (!isRecord(value) || typeof value.kind !== 'string') return null;
  if (value.kind === 'central-token') {
    if (
      typeof value.reportToken !== 'string' ||
      typeof value.recipientDomain !== 'string'
    ) {
      return null;
    }
    const reportToken = value.reportToken.toLowerCase();
    const recipientDomain = normalizeDomain(value.recipientDomain);
    if (
      !REPORT_TOKEN_PATTERN.test(reportToken) ||
      !isDnsName(recipientDomain)
    ) {
      return null;
    }
    return { kind: 'central-token', reportToken, recipientDomain };
  }
  if (value.kind === 'per-zone-domain') {
    if (
      value.reportToken !== null ||
      typeof value.recipientDomain !== 'string'
    ) {
      return null;
    }
    const recipientDomain = normalizeDomain(value.recipientDomain);
    if (!isDnsName(recipientDomain)) return null;
    return { kind: 'per-zone-domain', reportToken: null, recipientDomain };
  }
  return null;
}

export function isIngestRecipientIdentity(
  value: unknown,
): value is IngestRecipientIdentity {
  return normalizeIngestRecipientIdentity(value) !== null;
}

export function sameIngestRecipientIdentity(
  left: unknown,
  right: unknown,
): boolean {
  const normalizedLeft = normalizeIngestRecipientIdentity(left);
  const normalizedRight = normalizeIngestRecipientIdentity(right);
  if (normalizedLeft === null || normalizedRight === null) return false;
  return (
    normalizedLeft.kind === normalizedRight.kind &&
    normalizedLeft.reportToken === normalizedRight.reportToken &&
    normalizedLeft.recipientDomain === normalizedRight.recipientDomain
  );
}

export interface IngestRecipientResolutionMessage {
  readonly tenantId: string;
  readonly envelopeTo: string;
  readonly recipientIdentity?: unknown;
}

/**
 * Resolves the recipient on the retriable side of the queue boundary.
 *
 * New messages carry the locally parsed identity. Legacy messages omit it and
 * are reconstructed from envelopeTo. The legacy tenant id is checked only for
 * that compatibility path; a new identity's directory result is authoritative
 * and supplies the effective tenant.
 */
export async function resolveIngestRecipient(
  message: IngestRecipientResolutionMessage,
  directory: Pick<IngestAddressDirectory, 'resolve'>,
  reportingDomain: string,
): Promise<IngestAddressDirectoryResult> {
  const envelopeIdentity = parseIngestRecipientIdentity(
    message.envelopeTo,
    reportingDomain,
  );
  const hasIdentity = message.recipientIdentity !== undefined;
  let identity: IngestRecipientIdentity;

  if (hasIdentity) {
    const suppliedIdentity = normalizeIngestRecipientIdentity(
      message.recipientIdentity,
    );
    if (suppliedIdentity === null || envelopeIdentity === null) {
      return { status: 'unknown' };
    }
    if (!sameIngestRecipientIdentity(suppliedIdentity, envelopeIdentity)) {
      return { status: 'ambiguous' };
    }
    identity = suppliedIdentity;
  } else {
    if (envelopeIdentity === null) return { status: 'unknown' };
    identity = envelopeIdentity;
  }

  let result: IngestAddressDirectoryResult;
  try {
    result = await directory.resolve(identity);
  } catch (error: unknown) {
    return { status: 'unavailable', detail: directoryErrorDetail(error) };
  }
  if (result.status !== 'resolved') return result;

  // The old queue shape carries a tenant id, while the email handler cannot
  // perform a tenant lookup. Do not let a legacy value silently route a report
  // across tenants; new messages use the directory's tenant as authority.
  if (!hasIdentity && message.tenantId !== result.tenantId) {
    return { status: 'ambiguous' };
  }
  return result;
}

export const resolveIngestMessageRecipient = resolveIngestRecipient;

export function normalizeDomain(value: string): string {
  return value.trim().toLowerCase().replace(/\.$/u, '');
}

export function isDnsName(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 253 &&
    value
      .split('.')
      .every(
        (label) =>
          label.length > 0 &&
          label.length <= 63 &&
          /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(label),
      )
  );
}

function directoryErrorDetail(error: unknown): string {
  const detail =
    error instanceof Error && error.message.trim() !== ''
      ? error.message
      : 'address directory lookup failed';
  return detail.slice(0, 240);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
