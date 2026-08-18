import type { ParsedDkimRecord } from './record';

export type DkimKeyInspection =
  | {
      readonly status: 'valid';
      readonly keyType: 'rsa';
      readonly bits: number;
    }
  | {
      readonly status: 'valid';
      readonly keyType: 'ed25519';
      readonly bits: 256;
    }
  | {
      readonly status: 'revoked' | 'invalid' | 'unsupported';
      readonly keyType: string;
      readonly bits: null;
      readonly issue: string;
    };

export async function inspectDkimPublicKey(
  record: ParsedDkimRecord,
  subtle: SubtleCrypto = crypto.subtle,
): Promise<DkimKeyInspection> {
  if (!record.valid) {
    return invalid(record.tags.k, 'The DKIM key record is invalid.');
  }
  if (record.revoked) {
    return {
      status: 'revoked',
      keyType: record.tags.k,
      bits: null,
      issue: 'The selector has been explicitly revoked.',
    };
  }

  const bytes = decodeBase64(record.tags.p);
  if (bytes === null) {
    return invalid(record.tags.k, 'The public key is not valid base64.');
  }
  if (record.tags.k === 'rsa') {
    const bits = rsaModulusBits(bytes);
    return bits === null
      ? invalid('rsa', 'The RSA public key is not valid DER.')
      : { status: 'valid', keyType: 'rsa', bits };
  }
  if (record.tags.k === 'ed25519') {
    if (bytes.byteLength !== 32) {
      return invalid(
        'ed25519',
        'An Ed25519 public key must contain exactly 32 bytes.',
      );
    }
    try {
      await subtle.importKey('raw', bytes, { name: 'Ed25519' }, false, [
        'verify',
      ]);
    } catch {
      return invalid(
        'ed25519',
        'The Ed25519 public key could not be imported by the runtime.',
      );
    }
    return { status: 'valid', keyType: 'ed25519', bits: 256 };
  }
  return {
    status: 'unsupported',
    keyType: record.tags.k,
    bits: null,
    issue: `The DKIM key type ${record.tags.k} is not supported.`,
  };
}

interface DerNode {
  readonly tag: number;
  readonly start: number;
  readonly end: number;
}

const RSA_ENCRYPTION_OID = new Uint8Array([
  0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01,
]);

function invalid(keyType: string, issue: string): DkimKeyInspection {
  return { status: 'invalid', keyType, bits: null, issue };
}

function decodeBase64(encoded: string): Uint8Array | null {
  let binary: string;
  try {
    binary = atob(encoded);
  } catch {
    return null;
  }
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function rsaModulusBits(bytes: Uint8Array): number | null {
  try {
    const root = readNode(bytes, 0);
    if (root.tag !== 0x30 || root.end !== bytes.length) return null;
    let rsaSequence = root;
    const rootChildren = children(bytes, root);
    if (rootChildren[0]?.tag !== 0x02) {
      if (rootChildren.length !== 2) return null;
      const algorithm = rootChildren[0];
      const bitString = rootChildren[1];
      if (
        algorithm?.tag !== 0x30 ||
        bitString?.tag !== 0x03 ||
        bytes[bitString.start] !== 0
      ) {
        return null;
      }
      const algorithmFields = children(bytes, algorithm);
      const oid = algorithmFields[0];
      let invalidParameters = false;
      if (algorithmFields.length === 2) {
        const parameters = algorithmFields[1];
        if (parameters === undefined) return null;
        invalidParameters =
          parameters.tag !== 0x05 || parameters.start !== parameters.end;
      }
      if (
        oid?.tag !== 0x06 ||
        !equalBytes(bytes.subarray(oid.start, oid.end), RSA_ENCRYPTION_OID) ||
        invalidParameters ||
        algorithmFields.length > 2
      ) {
        return null;
      }
      rsaSequence = readNode(bytes, bitString.start + 1);
      if (rsaSequence.tag !== 0x30 || rsaSequence.end !== bitString.end) {
        return null;
      }
    }

    const fields = children(bytes, rsaSequence);
    const modulus = fields[0];
    const exponent = fields[1];
    if (
      fields.length !== 2 ||
      modulus?.tag !== 0x02 ||
      exponent?.tag !== 0x02 ||
      exponent.start === exponent.end
    ) {
      return null;
    }
    let modulusStart = modulus.start;
    if (bytes[modulusStart] === 0) modulusStart += 1;
    if (
      modulusStart >= modulus.end ||
      bytes[modulusStart] === 0 ||
      (((bytes[modulusStart] ?? 0) & 0x80) === 0 &&
        modulusStart !== modulus.start)
    ) {
      return null;
    }
    return (modulus.end - modulusStart) * 8;
  } catch {
    return null;
  }
}

function readNode(bytes: Uint8Array, offset: number): DerNode {
  const tag = bytes[offset];
  const firstLength = bytes[offset + 1];
  if (tag === undefined || firstLength === undefined || tag === 0) {
    throw new Error('Invalid DER node.');
  }
  let start = offset + 2;
  let length = firstLength;
  if ((firstLength & 0x80) !== 0) {
    const lengthBytes = firstLength & 0x7f;
    if (lengthBytes === 0 || lengthBytes > 4 || bytes[offset + 2] === 0) {
      throw new Error('Invalid DER length.');
    }
    length = 0;
    start += lengthBytes;
    for (let index = 0; index < lengthBytes; index += 1) {
      const byte = bytes[offset + 2 + index];
      if (byte === undefined) throw new Error('Truncated DER length.');
      length = length * 256 + byte;
    }
    if (length < 128) throw new Error('Non-minimal DER length.');
  }
  const end = start + length;
  if (end > bytes.length || end < start)
    throw new Error('Truncated DER value.');
  return { tag, start, end };
}

function children(bytes: Uint8Array, parent: DerNode): DerNode[] {
  const nodes: DerNode[] = [];
  let offset = parent.start;
  while (offset < parent.end) {
    const node = readNode(bytes, offset);
    if (node.end > parent.end) throw new Error('DER child exceeds parent.');
    nodes.push(node);
    offset = node.end;
  }
  if (offset !== parent.end) throw new Error('Malformed DER sequence.');
  return nodes;
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  return (
    left.length === right.length &&
    left.every((byte, index) => byte === right[index])
  );
}
