import { defineCheck } from '../../registry';
import { narrowAssessmentContext } from '../../context';
import { decodeTxtPresentation } from '../txt';
import type { Finding } from '../../../shared/types';

const NO_EXTERNAL_AUTHORISATION =
  'RFC 8460 defines no external-destination authorisation mechanism; external report destinations do not require a separate DNS authorisation record.';

export interface TlsRptDestination {
  readonly raw: string;
  readonly scheme: 'mailto' | 'https';
}

export interface ParsedTlsRptRecord {
  readonly raw: string;
  readonly destinations: readonly TlsRptDestination[];
  readonly valid: boolean;
  readonly errors: readonly string[];
}

export function parseTlsRptRecord(raw: string): ParsedTlsRptRecord {
  const errors: string[] = [];
  const destinations: TlsRptDestination[] = [];
  const fields = raw.split(';');
  if (!/^v=TLSRPTv1[ \t]*$/.test(fields.shift() ?? '')) {
    errors.push('The record must begin with the exact v=TLSRPTv1 version.');
  }

  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index]?.trim() ?? '';
    if (field === '' && index === fields.length - 1) continue;
    const separator = field.indexOf('=');
    if (separator < 1) {
      errors.push(`Field ${String(index + 2)} is not a key/value pair.`);
      continue;
    }
    const name = field.slice(0, separator);
    const value = field.slice(separator + 1);
    if (name.toLowerCase() !== 'rua') {
      if (
        !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/.test(name) ||
        !/^[\x21-\x3a\x3c\x3e-\x7e]+$/.test(value)
      ) {
        errors.push(
          `Field ${String(index + 2)} is not a valid extension field.`,
        );
      }
      continue;
    }
    for (const destinationValue of value.split(',')) {
      const destination = parseDestination(destinationValue.trim());
      if (destination === null) {
        errors.push('The rua field contains an invalid reporting URI.');
      } else {
        destinations.push(destination);
      }
    }
  }
  if (destinations.length === 0) {
    errors.push('The required rua field has no valid reporting URI.');
  }

  return Object.freeze({
    raw,
    destinations: Object.freeze(destinations),
    valid: errors.length === 0,
    errors: Object.freeze(errors),
  });
}

function parseDestination(value: string): TlsRptDestination | null {
  if (
    value === '' ||
    !/^[\x21-\x7e]+$/.test(value) ||
    /%(?![0-9a-f]{2})/i.test(value) ||
    /[!;]/.test(value)
  ) {
    return null;
  }
  let uri: URL;
  try {
    uri = new URL(value);
  } catch {
    return null;
  }
  if (uri.protocol === 'mailto:') {
    if (uri.pathname === '' || !uri.pathname.includes('@')) return null;
    return Object.freeze({ raw: value, scheme: 'mailto' as const });
  }
  if (uri.protocol === 'https:' && uri.hostname !== '') {
    return Object.freeze({ raw: value, scheme: 'https' as const });
  }
  return null;
}

export default defineCheck({
  id: 'tls-reporting',
  category: 'tls',
  severity: 'warn',
  title: 'TLS reporting record',
  rationale:
    'TLS reporting records direct aggregate transport-security reports to domain operators.',
  remediation:
    'Publish exactly one valid v=TLSRPTv1 TXT record at _smtp._tls with at least one reporting destination.',
  async run(value): Promise<Finding> {
    let context;
    try {
      context = narrowAssessmentContext(value);
    } catch {
      return finding(
        'skipped',
        null,
        'A domain and DNS resolver',
        `TLS reporting assessment requires a valid domain and resolver. ${NO_EXTERNAL_AUTHORISATION}`,
      );
    }

    let records: readonly string[];
    try {
      const response = await context.resolver.query(
        `_smtp._tls.${context.domain}`,
        'TXT',
      );
      if (
        response.transport !== 'json' ||
        (response.message.Status !== 0 && response.message.Status !== 3)
      ) {
        throw new Error('The TXT response is not conclusive.');
      }
      records = (response.message.Answer ?? [])
        .filter(({ type }) => type === 16)
        .map(({ data }) => {
          const decoded = decodeTxtPresentation(data, {
            allowUnquoted: true,
          });
          if (decoded === null) {
            throw new Error('The TXT presentation is malformed.');
          }
          return decoded;
        });
    } catch {
      return finding(
        'error',
        'DNS lookup failed',
        'A conclusive TLS reporting TXT response',
        `The TLS reporting record lookup could not be completed. ${NO_EXTERNAL_AUTHORISATION}`,
      );
    }

    const candidates = records.filter((record) =>
      record.startsWith('v=TLSRPTv1;'),
    );
    if (candidates.length !== 1) {
      return finding(
        'info',
        'TLS reporting is not implemented',
        'Exactly one v=TLSRPTv1 record',
        `${candidates.length === 0 ? 'No TLS reporting version record was found.' : 'More than one TLS reporting version record was found.'} RFC 8460 treats this as TLS reporting not being implemented, not as an error. ${NO_EXTERNAL_AUTHORISATION}`,
      );
    }

    const parsed = parseTlsRptRecord(candidates[0] ?? '');
    if (!parsed.valid) {
      return finding(
        'fail',
        'One malformed TLS reporting record',
        'One syntactically valid v=TLSRPTv1 record',
        `${parsed.errors.join(' ')} ${NO_EXTERNAL_AUTHORISATION}`,
      );
    }
    return finding(
      'pass',
      parsed.destinations.map(({ raw }) => raw).join(', '),
      'One valid TLS reporting record with supported destinations',
      `The record parsed successfully with ${String(parsed.destinations.length)} reporting destination${parsed.destinations.length === 1 ? '' : 's'}. ${NO_EXTERNAL_AUTHORISATION}`,
    );
  },
});

function finding(
  status: Finding['status'],
  observed: string | null,
  expected: string | null,
  detail: string,
): Finding {
  return {
    checkId: 'tls-reporting',
    status,
    observed,
    expected,
    detail,
  };
}
