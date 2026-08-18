import { describe, expect, it } from 'vitest';

import { inspectDkimPublicKey } from '../../../../src/assessment/checks/dkim/key';
import { parseDkimRecord } from '../../../../src/assessment/checks/dkim/record';

describe('DKIM public-key inspection', () => {
  it('measures an RSA modulus without counting its DER sign byte', async () => {
    const record = parseDkimRecord(`p=${rsaSubjectPublicKeyInfo(2_048)}`);

    await expect(inspectDkimPublicKey(record)).resolves.toEqual({
      status: 'valid',
      keyType: 'rsa',
      bits: 2_048,
    });
  });

  it('accepts a well-formed raw Ed25519 public key', async () => {
    const record = parseDkimRecord(
      'v=DKIM1; k=ed25519; p=11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo=',
    );

    await expect(inspectDkimPublicKey(record)).resolves.toEqual({
      status: 'valid',
      keyType: 'ed25519',
      bits: 256,
    });
  });
});

function rsaSubjectPublicKeyInfo(modulusBits: number): string {
  const modulus = new Uint8Array(modulusBits / 8);
  modulus.fill(0x5a);
  modulus[0] = 0x80;
  const rsaPublicKey = der(0x30, [
    der(0x02, [new Uint8Array([0]), modulus]),
    der(0x02, [new Uint8Array([0x01, 0x00, 0x01])]),
  ]);
  const rsaAlgorithm = new Uint8Array([
    0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01,
    0x01, 0x05, 0x00,
  ]);
  const subjectPublicKeyInfo = der(0x30, [
    rsaAlgorithm,
    der(0x03, [new Uint8Array([0]), rsaPublicKey]),
  ]);
  let binary = '';
  for (const byte of subjectPublicKeyInfo) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function der(tag: number, parts: readonly Uint8Array[]): Uint8Array {
  const contentLength = parts.reduce((sum, part) => sum + part.length, 0);
  const length = derLength(contentLength);
  const encoded = new Uint8Array(1 + length.length + contentLength);
  encoded[0] = tag;
  encoded.set(length, 1);
  let offset = 1 + length.length;
  for (const part of parts) {
    encoded.set(part, offset);
    offset += part.length;
  }
  return encoded;
}

function derLength(length: number): Uint8Array {
  if (length < 128) return new Uint8Array([length]);
  const octets: number[] = [];
  let remaining = length;
  while (remaining > 0) {
    octets.unshift(remaining & 0xff);
    remaining >>>= 8;
  }
  return new Uint8Array([0x80 | octets.length, ...octets]);
}
