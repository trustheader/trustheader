import type { Resolver } from '../../../shared/resolver';
import { decodeTxtPresentation } from '../txt';

export interface TxtLookup {
  readonly name: string;
  readonly records: readonly string[];
  readonly responseCode: number;
}

export async function lookupTxt(
  resolver: Resolver,
  name: string,
): Promise<TxtLookup> {
  const normalized = normalizeDnsQueryName(name);
  if (normalized === null) {
    throw new Error('DNS TXT lookup name is invalid.');
  }
  const response = await resolver.query(normalized, 'TXT');
  if (response.transport !== 'json') {
    throw new Error('DMARC checks require structured DNS responses.');
  }
  if (response.message.Status !== 0 && response.message.Status !== 3) {
    throw new Error(
      `DNS TXT lookup returned response code ${String(response.message.Status)}.`,
    );
  }
  return Object.freeze({
    name: normalized,
    records: Object.freeze(
      (response.message.Answer ?? [])
        .filter((answer) => answer.type === 16)
        .map(({ data }) => {
          const decoded = decodeTxtPresentation(data, {
            allowUnquoted: true,
          });
          if (decoded === null) {
            throw new Error(
              'DNS TXT response contains malformed character strings.',
            );
          }
          return decoded;
        }),
    ),
    responseCode: response.message.Status,
  });
}

export function normalizeDnsQueryName(name: string): string | null {
  const normalized = name.trim().replace(/\.$/, '').toLowerCase();
  if (normalized === '' || normalized.length > 253) return null;
  const labels = normalized.split('.');
  if (
    labels.some(
      (label) =>
        label.length === 0 || label.length > 63 || !/^[a-z0-9_-]+$/.test(label),
    )
  ) {
    return null;
  }
  return normalized;
}
