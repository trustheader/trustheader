const encoder = new TextEncoder();

export async function sha256Hex(value: string | Uint8Array): Promise<string> {
  const bytes = typeof value === "string" ? encoder.encode(value) : value;
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}

export async function hmacSha256Hex(secret: string, parts: readonly Uint8Array[]): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const total = parts.reduce((length, part) => length + part.byteLength, 0);
  const input = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    input.set(part, offset);
    offset += part.byteLength;
  }
  return hex(new Uint8Array(await crypto.subtle.sign("HMAC", key, input)));
}

export async function timingSafeHexEqual(leftHex: string, rightHex: string): Promise<boolean> {
  if (!/^(?:[0-9a-f]{2})+$/u.test(leftHex) || !/^(?:[0-9a-f]{2})+$/u.test(rightHex)) return false;
  const left = fromHex(leftHex);
  const right = fromHex(rightHex);
  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?(left: ArrayBufferView, right: ArrayBufferView): boolean;
  };
  if (subtle.timingSafeEqual !== undefined) {
    return left.byteLength === right.byteLength
      ? subtle.timingSafeEqual(left, right)
      : !subtle.timingSafeEqual(left, left);
  }
  const leftHash = await subtle.digest("SHA-256", left);
  const rightHash = await subtle.digest("SHA-256", right);
  const a = new Uint8Array(leftHash);
  const b = new Uint8Array(rightHash);
  let difference = left.byteLength ^ right.byteLength;
  for (let index = 0; index < a.length; index += 1) {
    difference |= (a[index] ?? 0) ^ (b[index] ?? 0);
  }
  return difference === 0;
}

export async function versionedDigest(parts: readonly string[]): Promise<string> {
  const encoded = parts.map((part) => encoder.encode(part));
  const size = encoded.reduce((length, part) => length + 4 + part.byteLength, 0);
  const input = new Uint8Array(size);
  const view = new DataView(input.buffer);
  let offset = 0;
  for (const part of encoded) {
    view.setUint32(offset, part.byteLength, false);
    offset += 4;
    input.set(part, offset);
    offset += part.byteLength;
  }
  return sha256Hex(input);
}

function hex(bytes: Uint8Array): string {
  return [...bytes].map((value) => value.toString(16).padStart(2, "0")).join("");
}

function fromHex(value: string): Uint8Array {
  const bytes = new Uint8Array(value.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}
