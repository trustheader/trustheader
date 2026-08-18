import type { DohJsonMessage, DohJsonRecord } from '../../../shared/resolver';

export interface WireRecord {
  readonly name: string;
  readonly section: 'answer' | 'authority' | 'additional';
  readonly type: number;
  readonly classCode: number;
  readonly ttl: number;
  readonly data: Uint8Array;
}

export interface WireMessage {
  readonly status: number;
  readonly authenticatedData: boolean;
  readonly records: readonly WireRecord[];
  readonly extendedDnsErrors: readonly string[];
}

export interface DnskeyData {
  readonly flags: number;
  readonly algorithm: number;
  readonly publicKey: Uint8Array;
}

export interface DsData {
  readonly keyTag: number;
  readonly algorithm: number;
  readonly digestType: number;
  readonly digest: Uint8Array;
}

export interface RrsigData {
  readonly typeCovered: number;
  readonly algorithm: number;
  readonly expiration: number;
  readonly inception: number;
  readonly keyTag: number;
}

export interface Nsec3Data {
  readonly hashAlgorithm: number;
  readonly flags: number;
  readonly iterations: number;
  readonly salt: Uint8Array;
}

export function jsonRecords(
  message: DohJsonMessage,
  type: number,
): readonly DohJsonRecord[] {
  return (message.Answer ?? []).filter((record) => record.type === type);
}

export function jsonStatus(message: DohJsonMessage): number {
  return message.Status;
}

export function parseWireMessage(buffer: ArrayBuffer): WireMessage {
  const bytes = new Uint8Array(buffer);
  if (bytes.length < 12) {
    throw new Error('DNS wire response is truncated');
  }
  const view = new DataView(buffer);
  const flags = view.getUint16(2);
  const questionCount = view.getUint16(4);
  const answerCount = view.getUint16(6);
  const authorityCount = view.getUint16(8);
  const additionalCount = view.getUint16(10);
  let offset = 12;
  for (let index = 0; index < questionCount; index += 1) {
    const question = readName(bytes, offset);
    offset = question.next + 4;
    if (offset > bytes.length) {
      throw new Error('DNS wire question is truncated');
    }
  }

  const records: WireRecord[] = [];
  const extendedDnsErrors: string[] = [];
  const sections: readonly (readonly [WireRecord['section'], number])[] = [
    ['answer', answerCount],
    ['authority', authorityCount],
    ['additional', additionalCount],
  ];
  for (const [section, recordCount] of sections) {
    for (let index = 0; index < recordCount; index += 1) {
      const name = readName(bytes, offset);
      offset = name.next;
      if (offset + 10 > bytes.length) {
        throw new Error('DNS wire record is truncated');
      }
      const type = view.getUint16(offset);
      const classCode = view.getUint16(offset + 2);
      const ttl = view.getUint32(offset + 4);
      const length = view.getUint16(offset + 8);
      const dataStart = offset + 10;
      const dataEnd = dataStart + length;
      if (dataEnd > bytes.length) {
        throw new Error('DNS wire record data is truncated');
      }
      const data = bytes.slice(dataStart, dataEnd);
      if (type === 41) {
        extendedDnsErrors.push(...parseExtendedDnsErrors(data));
      } else {
        records.push({
          name: name.value,
          section,
          type,
          classCode,
          ttl,
          data,
        });
      }
      offset = dataEnd;
    }
  }
  return {
    status: flags & 0x000f,
    authenticatedData: (flags & 0x0020) !== 0,
    records,
    extendedDnsErrors,
  };
}

export function parseDnskey(record: WireRecord): DnskeyData | null {
  if (record.type !== 48 || record.data.length < 4) {
    return null;
  }
  return {
    flags: readUint16(record.data, 0),
    algorithm: record.data[3] ?? 0,
    publicKey: record.data.slice(4),
  };
}

export function parseDs(record: WireRecord): DsData | null {
  if (record.type !== 43 || record.data.length < 4) {
    return null;
  }
  return {
    keyTag: readUint16(record.data, 0),
    algorithm: record.data[2] ?? 0,
    digestType: record.data[3] ?? 0,
    digest: record.data.slice(4),
  };
}

export function parseRrsig(record: WireRecord): RrsigData | null {
  if (record.type !== 46 || record.data.length < 18) {
    return null;
  }
  return {
    typeCovered: readUint16(record.data, 0),
    algorithm: record.data[2] ?? 0,
    expiration: readUint32(record.data, 8),
    inception: readUint32(record.data, 12),
    keyTag: readUint16(record.data, 16),
  };
}

export function parseNsec3(record: WireRecord): Nsec3Data | null {
  if (record.type !== 50 || record.data.length < 5) {
    return null;
  }
  const saltLength = record.data[4] ?? 0;
  if (record.data.length < 5 + saltLength) {
    return null;
  }
  return {
    hashAlgorithm: record.data[0] ?? 0,
    flags: record.data[1] ?? 0,
    iterations: readUint16(record.data, 2),
    salt: record.data.slice(5, 5 + saltLength),
  };
}

export function parseNsec3Param(record: WireRecord): Nsec3Data | null {
  if (record.type !== 51 || record.data.length < 5) {
    return null;
  }
  const saltLength = record.data[4] ?? 0;
  if (record.data.length !== 5 + saltLength) {
    return null;
  }
  return {
    hashAlgorithm: record.data[0] ?? 0,
    flags: record.data[1] ?? 0,
    iterations: readUint16(record.data, 2),
    salt: record.data.slice(5),
  };
}

export function rsaKeySize(key: DnskeyData): number | null {
  if (![5, 7, 8, 10].includes(key.algorithm) || key.publicKey.length < 2) {
    return null;
  }
  const firstLength = key.publicKey[0] ?? 0;
  const exponentLength =
    firstLength === 0 ? readUint16(key.publicKey, 1) : firstLength;
  const modulusStart = (firstLength === 0 ? 3 : 1) + exponentLength;
  if (modulusStart >= key.publicKey.length) {
    return null;
  }
  return (key.publicKey.length - modulusStart) * 8;
}

export function dnskeyKeyTag(key: DnskeyData): number {
  const data = new Uint8Array(4 + key.publicKey.length);
  const view = new DataView(data.buffer);
  view.setUint16(0, key.flags);
  data[2] = 3;
  data[3] = key.algorithm;
  data.set(key.publicKey, 4);
  let accumulator = 0;
  for (let index = 0; index < data.length; index += 1) {
    accumulator +=
      index % 2 === 0 ? (data[index] ?? 0) << 8 : (data[index] ?? 0);
  }
  accumulator += (accumulator >>> 16) & 0xffff;
  return accumulator & 0xffff;
}

export async function matchesDsDnskey(
  ds: DsData,
  key: DnskeyData,
  ownerName: string,
): Promise<boolean | null> {
  if (ds.keyTag !== dnskeyKeyTag(key) || ds.algorithm !== key.algorithm) {
    return false;
  }
  const algorithm = digestAlgorithm(ds.digestType);
  if (algorithm === null) {
    return null;
  }
  const keyData = new Uint8Array(4 + key.publicKey.length);
  const view = new DataView(keyData.buffer);
  view.setUint16(0, key.flags);
  keyData[2] = 3;
  keyData[3] = key.algorithm;
  keyData.set(key.publicKey, 4);
  const owner = dnsNameWire(ownerName);
  const material = new Uint8Array(owner.length + keyData.length);
  material.set(owner, 0);
  material.set(keyData, owner.length);
  const digest = new Uint8Array(
    await crypto.subtle.digest(algorithm, material),
  );
  return equalBytes(ds.digest, digest);
}

function readName(
  bytes: Uint8Array,
  start: number,
): { value: string; next: number } {
  const labels: string[] = [];
  let offset = start;
  let next = start;
  let jumped = false;
  let jumps = 0;
  for (;;) {
    const length = bytes[offset];
    if (length === undefined) {
      throw new Error('DNS wire name is truncated');
    }
    if ((length & 0xc0) === 0xc0) {
      const second = bytes[offset + 1];
      if (second === undefined || jumps >= 32) {
        throw new Error('DNS wire name compression is invalid');
      }
      if (!jumped) {
        next = offset + 2;
      }
      offset = ((length & 0x3f) << 8) | second;
      jumped = true;
      jumps += 1;
      continue;
    }
    if ((length & 0xc0) !== 0 || length > 63) {
      throw new Error('DNS wire label is invalid');
    }
    offset += 1;
    if (length === 0) {
      if (!jumped) {
        next = offset;
      }
      return { value: labels.join('.'), next };
    }
    const end = offset + length;
    if (end > bytes.length) {
      throw new Error('DNS wire label is truncated');
    }
    labels.push(
      new TextDecoder().decode(bytes.slice(offset, end)).toLowerCase(),
    );
    offset = end;
    if (!jumped) {
      next = offset;
    }
  }
}

function parseExtendedDnsErrors(data: Uint8Array): string[] {
  const errors: string[] = [];
  let offset = 0;
  while (offset + 4 <= data.length) {
    const code = readUint16(data, offset);
    const length = readUint16(data, offset + 2);
    const end = offset + 4 + length;
    if (end > data.length) {
      return errors;
    }
    if (code === 15 && length >= 2) {
      const infoCode = readUint16(data, offset + 4);
      const text = new TextDecoder().decode(data.slice(offset + 6, end));
      errors.push(
        text === ''
          ? `EDE ${String(infoCode)}`
          : `EDE ${String(infoCode)}: ${text}`,
      );
    }
    offset = end;
  }
  return errors;
}

function readUint16(data: Uint8Array, offset: number): number {
  return ((data[offset] ?? 0) << 8) | (data[offset + 1] ?? 0);
}

function readUint32(data: Uint8Array, offset: number): number {
  return (
    (data[offset] ?? 0) * 0x1000000 +
    ((data[offset + 1] ?? 0) << 16) +
    ((data[offset + 2] ?? 0) << 8) +
    (data[offset + 3] ?? 0)
  );
}

function dnsNameWire(name: string): Uint8Array {
  const normalized = name.replace(/\.$/, '').toLowerCase();
  if (normalized === '') {
    return new Uint8Array([0]);
  }
  const labels = normalized.split('.');
  const length = labels.reduce((total, label) => total + label.length + 1, 1);
  const output = new Uint8Array(length);
  let offset = 0;
  for (const label of labels) {
    output[offset] = label.length;
    offset += 1;
    for (let index = 0; index < label.length; index += 1) {
      output[offset] = label.charCodeAt(index);
      offset += 1;
    }
  }
  return output;
}

function digestAlgorithm(digestType: number): string | null {
  switch (digestType) {
    case 1:
      return 'SHA-1';
    case 2:
      return 'SHA-256';
    case 4:
      return 'SHA-384';
    default:
      return null;
  }
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) {
    return false;
  }
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) {
      return false;
    }
  }
  return true;
}
