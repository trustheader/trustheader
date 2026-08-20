const textEncoder = new TextEncoder();

/** A stable JSON representation suitable for signing and replay verification. */
export function stableJson(value: unknown): string {
  return stableJsonValue(value, new Set<object>());
}

export async function signWebhookPayload(
  body: string,
  secret: string,
): Promise<string> {
  const key = await importSigningKey(secret);
  const signature = await crypto.subtle.sign(
    'HMAC',
    key,
    textEncoder.encode(body),
  );
  return `sha256=${toHex(new Uint8Array(signature))}`;
}

export async function verifyWebhookSignature(
  body: string,
  header: string,
  secret: string,
): Promise<boolean> {
  const match = /^sha256=([0-9a-f]{64})$/iu.exec(header);
  if (match === null) return false;
  try {
    const key = await importSigningKey(secret);
    return await crypto.subtle.verify(
      'HMAC',
      key,
      fromHex(match[1] ?? ''),
      textEncoder.encode(body),
    );
  } catch {
    return false;
  }
}

async function importSigningKey(secret: string): Promise<CryptoKey> {
  if (secret.length === 0)
    throw new Error('webhook signing secret is required');
  return crypto.subtle.importKey(
    'raw',
    textEncoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );
}

function stableJsonValue(value: unknown, ancestors: Set<object>): string {
  if (value === null) return 'null';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value))
      throw new Error('cannot sign a non-finite number');
    return JSON.stringify(value);
  }
  if (typeof value !== 'object') {
    throw new Error('cannot sign a non-JSON value');
  }
  if (ancestors.has(value)) throw new Error('cannot sign a cyclic value');
  const nextAncestors = new Set(ancestors);
  nextAncestors.add(value);
  if (Array.isArray(value)) {
    return `[${value
      .map((item) => stableJsonValue(item, nextAncestors))
      .join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const entries = Object.keys(record)
    .sort()
    .map(
      (key) =>
        `${JSON.stringify(key)}:${stableJsonValue(record[key], nextAncestors)}`,
    );
  return `{${entries.join(',')}}`;
}

function toHex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function fromHex(value: string): Uint8Array {
  const bytes = new Uint8Array(value.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}
