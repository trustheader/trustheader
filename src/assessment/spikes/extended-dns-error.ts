import type { DnsResponse, Resolver } from '../../shared/resolver';

/**
 * Raw JSON evidence is kept separate from DohJsonMessage so this spike does
 * not add an unverified EDE field to the resolver's public response contract.
 */
export interface JsonDohEvidence {
  status: number | null;
  comment: string | readonly string[] | null;
  topLevelFields: readonly string[];
}

/**
 * Captures exactly what a JSON DoH response exposed for a later evidence-led
 * conclusion. It deliberately does not infer an EDE code from prose.
 */
export function captureJsonDohEvidence(payload: unknown): JsonDohEvidence {
  if (!isRecord(payload)) {
    return { status: null, comment: null, topLevelFields: Object.freeze([]) };
  }

  return {
    status: typeof payload.Status === 'number' ? payload.Status : null,
    comment: captureComment(payload.Comment),
    topLevelFields: Object.freeze(Object.keys(payload).sort()),
  };
}

/**
 * The canonical resolver already supports the RFC 8484 path required to read
 * an OPT pseudo-record without changing its JSON response interface.
 */
export function requestWireformatEdeProbe(
  resolver: Resolver,
  name: string,
): Promise<DnsResponse> {
  return resolver.query(name, 'A', { dnssec: true, transport: 'wire' });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function captureComment(value: unknown): string | readonly string[] | null {
  if (typeof value === 'string') {
    return value;
  }
  if (
    !Array.isArray(value) ||
    !value.every((entry) => typeof entry === 'string')
  ) {
    return null;
  }
  return Object.freeze([...value]);
}
