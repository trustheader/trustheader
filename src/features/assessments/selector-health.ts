export type SelectorEvidenceState =
  'present' | 'absent' | 'unresolved' | 'ambiguous';

export type SelectorEvidenceProvenance =
  'catalogue' | 'operator' | 'observed-in-report';

/**
 * One DNS snapshot's complete RRset for a selector. `answers` contains TXT
 * resource records, not the character-strings within a single TXT record.
 */
export interface SelectorSnapshotInput {
  readonly selector: string;
  readonly observedAt: string;
  readonly state: Exclude<SelectorEvidenceState, 'ambiguous'>;
  readonly answers: readonly string[];
}

export interface SelectorDiscoveryClaim {
  readonly selector: string;
  readonly discoveredBy: SelectorEvidenceProvenance;
}

export interface SelectorSnapshotEvidence {
  readonly selector: string;
  readonly state: SelectorEvidenceState;
  readonly answerCount: number;
  readonly observedAt: string;
  readonly keyType: 'rsa' | 'ed25519' | 'unknown' | null;
  readonly keyBits: number | null;
  readonly isRevoked: boolean | null;
  readonly isTestMode: boolean | null;
  readonly flags: readonly string[];
  readonly firstObservedAt: string | null;
  readonly lastChangedAt: string | null;
  readonly discoveredBy: SelectorEvidenceProvenance;
}

/**
 * Reduces an already-read, ordered selector snapshot history. This module
 * deliberately has no resolver dependency: selector health is a read
 * projection over the immutable snapshot store.
 */
export function projectSelectorSnapshotEvidence(
  snapshots: readonly SelectorSnapshotInput[],
  claims: readonly SelectorDiscoveryClaim[] = [],
): readonly SelectorSnapshotEvidence[] {
  const histories = new Map<string, SelectorSnapshotInput[]>();
  for (const snapshot of snapshots) {
    const selector = requiredSelector(snapshot.selector);
    const observedAt = requiredTimestamp(snapshot.observedAt);
    if (!Array.isArray(snapshot.answers)) {
      throw new Error('Selector snapshot answers are invalid');
    }
    const history = histories.get(selector) ?? [];
    history.push({ ...snapshot, selector, observedAt });
    histories.set(selector, history);
  }

  const provenance = new Map<string, SelectorEvidenceProvenance>();
  for (const claim of claims) {
    const selector = requiredSelector(claim.selector);
    if (!isProvenance(claim.discoveredBy)) {
      throw new Error('Selector discovery provenance is invalid');
    }
    const current = provenance.get(selector);
    if (
      current === undefined ||
      provenanceStrength(claim.discoveredBy) > provenanceStrength(current)
    ) {
      provenance.set(selector, claim.discoveredBy);
    }
  }

  return Object.freeze(
    [...histories.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([selector, history]) =>
        evidenceFromHistory(
          selector,
          history,
          provenance.get(selector) ?? 'catalogue',
        ),
      ),
  );
}

function evidenceFromHistory(
  selector: string,
  snapshots: readonly SelectorSnapshotInput[],
  discoveredBy: SelectorEvidenceProvenance,
): SelectorSnapshotEvidence {
  const ordered = [...snapshots].sort(
    (left, right) =>
      Date.parse(left.observedAt) - Date.parse(right.observedAt) ||
      left.observedAt.localeCompare(right.observedAt),
  );
  const latest = ordered.at(-1);
  if (latest === undefined) throw new Error('Selector history is empty');

  let firstObservedAt: string | null = null;
  let lastChangedAt: string | null = null;
  let previousMaterial: string | null = null;
  let materialCount = 0;

  for (const snapshot of ordered) {
    const material = selectorMaterial(snapshot);
    if (material === null) continue;
    firstObservedAt ??= snapshot.observedAt;
    if (previousMaterial !== null && material !== previousMaterial) {
      lastChangedAt = snapshot.observedAt;
    }
    previousMaterial = material;
    materialCount += 1;
  }

  const current = currentEvidence(latest);
  return Object.freeze({
    selector,
    ...current,
    firstObservedAt,
    lastChangedAt: materialCount < 2 ? null : lastChangedAt,
    discoveredBy,
  });
}

function currentEvidence(
  snapshot: SelectorSnapshotInput,
): Omit<
  SelectorSnapshotEvidence,
  'selector' | 'firstObservedAt' | 'lastChangedAt' | 'discoveredBy'
> {
  if (snapshot.state === 'unresolved') {
    return {
      state: 'unresolved',
      answerCount: 0,
      observedAt: snapshot.observedAt,
      keyType: null,
      keyBits: null,
      isRevoked: null,
      isTestMode: null,
      flags: Object.freeze([]),
    };
  }
  if (snapshot.state === 'absent') {
    return {
      state: 'absent',
      answerCount: 0,
      observedAt: snapshot.observedAt,
      keyType: null,
      keyBits: null,
      isRevoked: false,
      isTestMode: false,
      flags: Object.freeze([]),
    };
  }
  if (snapshot.answers.length !== 1) {
    return {
      state: 'ambiguous',
      answerCount: snapshot.answers.length,
      observedAt: snapshot.observedAt,
      keyType: null,
      keyBits: null,
      isRevoked: null,
      isTestMode: null,
      flags: Object.freeze([]),
    };
  }
  const record = parseDkimRecord(snapshot.answers[0] ?? '');
  return {
    state: 'present',
    answerCount: 1,
    observedAt: snapshot.observedAt,
    keyType: record.keyType,
    keyBits:
      record.keyType === 'ed25519' || record.key === null
        ? null
        : keyBits(record.key),
    isRevoked: record.key === '',
    isTestMode: record.flags.includes('y'),
    flags: Object.freeze(record.flags),
  };
}

function selectorMaterial(snapshot: SelectorSnapshotInput): string | null {
  if (snapshot.state !== 'present' || snapshot.answers.length !== 1)
    return null;
  const record = parseDkimRecord(snapshot.answers[0] ?? '');
  return `${record.keyType ?? 'unknown'}:${record.key ?? ''}`;
}

function parseDkimRecord(value: string): {
  readonly keyType: 'rsa' | 'ed25519' | 'unknown' | null;
  readonly key: string | null;
  readonly flags: readonly string[];
} {
  const joined = joinTxtCharacterStrings(value);
  const tags = new Map<string, string>();
  for (const segment of joined.split(';')) {
    const [name, ...rest] = segment.split('=');
    if (name === undefined || rest.length === 0) continue;
    tags.set(name.trim().toLowerCase(), rest.join('=').trim());
  }
  const keyType = tags.get('k')?.toLowerCase() ?? 'rsa';
  const flags = (tags.get('t') ?? '')
    .split(':')
    .map((flag) => flag.trim().toLowerCase())
    .filter((flag) => flag !== '');
  return {
    keyType: keyType === 'rsa' || keyType === 'ed25519' ? keyType : 'unknown',
    key: tags.get('p') ?? null,
    flags,
  };
}

function joinTxtCharacterStrings(value: string): string {
  const quoted = [...value.matchAll(/"((?:[^"\\]|\\.)*)"/gu)];
  if (quoted.length === 0) return value.trim();
  return quoted
    .map((match) => (match[1] ?? '').replace(/\\(.)/gu, '$1'))
    .join('');
}

function keyBits(key: string): number | null {
  const normalized = key.replace(/\s/gu, '');
  if (normalized === '') return null;
  try {
    const decoded = Uint8Array.from(atob(normalized), (character) =>
      character.charCodeAt(0),
    );
    const outer = readDer(decoded, 0);
    if (outer?.tag !== 0x30) return null;
    const first = readDer(decoded, outer.contentStart);
    if (first === null) return null;
    const modulus =
      first.tag === 0x02
        ? first
        : first.tag === 0x30
          ? rsaModulusFromSubjectPublicKeyInfo(decoded, first.next)
          : null;
    if (modulus?.tag !== 0x02) return null;
    const value = decoded.slice(modulus.contentStart, modulus.next);
    const significant = value.find((octet) => octet !== 0);
    if (significant === undefined) return null;
    return (
      (value.length - value.indexOf(significant) - 1) * 8 +
      bitLength(significant)
    );
  } catch {
    return null;
  }
}

function rsaModulusFromSubjectPublicKeyInfo(
  bytes: Uint8Array,
  afterAlgorithm: number,
): DerElement | null {
  const bitString = readDer(bytes, afterAlgorithm);
  if (bitString?.tag !== 0x03 || bitString.contentStart >= bitString.next) {
    return null;
  }
  const rsa = readDer(bytes, bitString.contentStart + 1);
  if (rsa?.tag !== 0x30) return null;
  return readDer(bytes, rsa.contentStart);
}

interface DerElement {
  readonly tag: number;
  readonly contentStart: number;
  readonly next: number;
}

function readDer(bytes: Uint8Array, offset: number): DerElement | null {
  const tag = bytes[offset];
  const firstLength = bytes[offset + 1];
  if (tag === undefined || firstLength === undefined) return null;
  if ((firstLength & 0x80) === 0) {
    const contentStart = offset + 2;
    const next = contentStart + firstLength;
    return next <= bytes.length ? { tag, contentStart, next } : null;
  }
  const lengthBytes = firstLength & 0x7f;
  if (
    lengthBytes === 0 ||
    lengthBytes > 4 ||
    offset + 2 + lengthBytes > bytes.length
  ) {
    return null;
  }
  let length = 0;
  for (let index = 0; index < lengthBytes; index += 1) {
    length = length * 256 + (bytes[offset + 2 + index] ?? 0);
  }
  const contentStart = offset + 2 + lengthBytes;
  const next = contentStart + length;
  return next <= bytes.length ? { tag, contentStart, next } : null;
}

function bitLength(value: number): number {
  let bits = 0;
  let remaining = value;
  while (remaining > 0) {
    bits += 1;
    remaining >>>= 1;
  }
  return bits;
}

function isProvenance(value: string): value is SelectorEvidenceProvenance {
  return (
    value === 'catalogue' ||
    value === 'operator' ||
    value === 'observed-in-report'
  );
}

function provenanceStrength(value: SelectorEvidenceProvenance): number {
  if (value === 'observed-in-report') return 3;
  if (value === 'operator') return 2;
  return 1;
}

function requiredSelector(value: string): string {
  const normalized = value.trim().toLowerCase();
  if (normalized === '') throw new Error('Selector is required');
  return normalized;
}

function requiredTimestamp(value: string): string {
  if (Number.isNaN(Date.parse(value))) {
    throw new Error('Selector snapshot timestamp is invalid');
  }
  return value;
}
