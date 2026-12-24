const MAX_CERTIFICATES = 8;
const BEGIN_CERTIFICATE = "-----BEGIN CERTIFICATE-----";
const END_CERTIFICATE = "-----END CERTIFICATE-----";
const MARK_TYPE_OID = "1.3.6.1.4.1.53087.1.13";
const EKU_EXTENSION_OID = "2.5.29.37";
const BIMI_EKU_OID = "1.3.6.1.5.5.7.3.31";

interface DerNode {
  readonly tag: number;
  readonly start: number;
  readonly end: number;
}

interface DistinguishedName {
  readonly display: string;
  readonly markType: string | null;
}

export interface ParsedMarkCertificate {
  readonly subject: string;
  readonly issuer: string;
  readonly notBefore: number;
  readonly notAfter: number;
  readonly type: "VMC" | "CMC" | "unknown";
  readonly logoSha256: string | null;
  readonly dnsNames: readonly string[];
  readonly issuerDer: string;
  readonly subjectDer: string;
  readonly hasBimiEku: boolean;
}

function extractCertificateBlocks(source: string): readonly string[] | null {
  const blocks: string[] = [];
  let cursor = 0;
  while (cursor < source.length) {
    const begin = source.indexOf(BEGIN_CERTIFICATE, cursor);
    if (begin < 0) {
      if (source.slice(cursor).trim() !== "") return null;
      break;
    }
    if (source.slice(cursor, begin).trim() !== "") return null;
    const bodyStart = begin + BEGIN_CERTIFICATE.length;
    const end = source.indexOf(END_CERTIFICATE, bodyStart);
    if (end < 0) return null;
    blocks.push(source.slice(bodyStart, end));
    if (blocks.length > MAX_CERTIFICATES) return null;
    cursor = end + END_CERTIFICATE.length;
  }
  return blocks.length > 0 ? blocks : null;
}

export function parseMarkCertificateChain(source: string): ParsedMarkCertificate | null {
  const blocks = extractCertificateBlocks(source);
  if (blocks === null) {
    return null;
  }
  const encodedBlocks = blocks.map((block) => block.replace(/\s/g, ""));
  if (new Set(encodedBlocks).size !== encodedBlocks.length) {
    return null;
  }

  const parsedBlocks: ParsedMarkCertificate[] = [];
  for (const encoded of encodedBlocks) {
    if (encoded.length === 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
      return null;
    }
    const parsed = parseSingleCertificate(encoded);
    if (parsed === null) {
      return null;
    }
    parsedBlocks.push(parsed);
  }

  const leaf = parsedBlocks[0];
  if (!leaf) return null;
  if (parsedBlocks.some((cert, i) => i > 0 && parsedBlocks[i - 1]?.issuerDer !== cert.subjectDer))
    return null;
  return {
    ...leaf,
    notBefore: Math.max(...parsedBlocks.map((c) => c.notBefore)),
    notAfter: Math.min(...parsedBlocks.map((c) => c.notAfter)),
  };
}

function parseSingleCertificate(encoded: string): ParsedMarkCertificate | null {
  let binary: string;
  try {
    binary = atob(encoded);
  } catch {
    return null;
  }
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));

  try {
    const root = readNode(bytes, 0);
    if (root.tag !== 0x30 || root.end !== bytes.length) {
      return null;
    }
    const certificateChildren = children(bytes, root);
    const tbs = certificateChildren[0];
    if (tbs?.tag !== 0x30) {
      return null;
    }

    const fields = children(bytes, tbs);
    let cursor = fields[0]?.tag === 0xa0 ? 1 : 0;
    cursor += 2; // serial number and signature algorithm
    const issuerNode = fields[cursor];
    const validityNode = fields[cursor + 1];
    const subjectNode = fields[cursor + 2];
    if (issuerNode?.tag !== 0x30 || validityNode?.tag !== 0x30 || subjectNode?.tag !== 0x30) {
      return null;
    }

    const issuer = parseName(bytes, issuerNode);
    const subject = parseName(bytes, subjectNode);
    const validity = children(bytes, validityNode);
    const notBefore = parseTime(bytes, validity[0]);
    const notAfter = parseTime(bytes, validity[1]);
    if (notBefore === null || notAfter === null || notBefore > notAfter) {
      return null;
    }
    const hasBimiEku = certificateHasBimiEku(bytes, fields);

    return Object.freeze({
      issuerDer: hex(bytes.subarray(issuerNode.start, issuerNode.end)),
      subjectDer: hex(bytes.subarray(subjectNode.start, subjectNode.end)),
      ...markExtensions(bytes, fields),
      subject: subject.display,
      issuer: issuer.display,
      notBefore,
      notAfter,
      type: certificateType(subject.markType),
      hasBimiEku,
    });
  } catch {
    return null;
  }
}

function certificateHasBimiEku(bytes: Uint8Array, tbsFields: readonly DerNode[]): boolean {
  const extensionWrappers = tbsFields.filter((field) => field.tag === 0xa3);
  if (extensionWrappers.length !== 1 || extensionWrappers[0] === undefined) return false;
  const extensionSequences = children(bytes, extensionWrappers[0]);
  if (extensionSequences.length !== 1 || extensionSequences[0]?.tag !== 0x30) return false;
  for (const extension of children(bytes, extensionSequences[0])) {
    if (extension.tag !== 0x30) continue;
    const fields = children(bytes, extension);
    const oidNode = fields[0];
    if (oidNode?.tag !== 0x06) continue;
    if (decodeOid(bytes.subarray(oidNode.start, oidNode.end)) !== EKU_EXTENSION_OID) continue;
    const valueNode = fields.at(-1);
    if (valueNode?.tag !== 0x04) return false;
    const ekuRoot = readNode(bytes, valueNode.start);
    if (ekuRoot.tag !== 0x30 || ekuRoot.end !== valueNode.end) return false;
    for (const usageOid of children(bytes, ekuRoot)) {
      if (usageOid.tag !== 0x06) continue;
      if (decodeOid(bytes.subarray(usageOid.start, usageOid.end)) === BIMI_EKU_OID) {
        return true;
      }
    }
    return false;
  }
  return false;
}

function readNode(bytes: Uint8Array, offset: number): DerNode {
  const tag = bytes[offset];
  const firstLength = bytes[offset + 1];
  if (tag === undefined || firstLength === undefined || tag === 0) {
    throw new Error("Invalid DER node");
  }

  let contentStart = offset + 2;
  let length = firstLength;
  if ((firstLength & 0x80) !== 0) {
    const lengthBytes = firstLength & 0x7f;
    if (lengthBytes === 0 || lengthBytes > 4) {
      throw new Error("Unsupported DER length");
    }
    length = 0;
    contentStart += lengthBytes;
    for (let index = 0; index < lengthBytes; index += 1) {
      const octet = bytes[offset + 2 + index];
      if (octet === undefined) {
        throw new Error("Truncated DER length");
      }
      length = length * 256 + octet;
    }
  }

  const end = contentStart + length;
  if (end > bytes.length || end < contentStart) {
    throw new Error("Truncated DER value");
  }
  return { tag, start: contentStart, end };
}

function children(bytes: Uint8Array, parent: DerNode): DerNode[] {
  const nodes: DerNode[] = [];
  let cursor = parent.start;
  while (cursor < parent.end) {
    const node = readNode(bytes, cursor);
    if (node.end > parent.end) {
      throw new Error("DER child exceeds parent");
    }
    nodes.push(node);
    cursor = node.end;
  }
  if (cursor !== parent.end) {
    throw new Error("Malformed DER children");
  }
  return nodes;
}

function parseName(bytes: Uint8Array, name: DerNode): DistinguishedName {
  const attributes: { oid: string; value: string }[] = [];
  for (const set of children(bytes, name)) {
    if (set.tag !== 0x31) {
      throw new Error("Invalid distinguished name");
    }
    for (const sequence of children(bytes, set)) {
      const fields = children(bytes, sequence);
      const oidNode = fields[0];
      const valueNode = fields[1];
      if (oidNode?.tag !== 0x06 || valueNode === undefined) {
        throw new Error("Invalid name attribute");
      }
      if (attributes.length >= 64) {
        throw new Error("Too many name attributes");
      }
      const value = decodeString(bytes, valueNode);
      if (value.length === 0 || value.length > 256 || hasControlCharacter(value)) {
        throw new Error("Unsafe name attribute");
      }
      attributes.push({
        oid: decodeOid(bytes.subarray(oidNode.start, oidNode.end)),
        value,
      });
    }
  }

  const display = attributes.map(({ oid, value }) => `${nameLabel(oid)}=${value}`).join(", ");
  if (display.length === 0 || display.length > 2_048) {
    throw new Error("Unsafe distinguished name");
  }
  return {
    display,
    markType: attributes.find(({ oid }) => oid === MARK_TYPE_OID)?.value ?? null,
  };
}

function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (codePoint < 0x20 || codePoint === 0x7f) {
      return true;
    }
  }
  return false;
}

function decodeOid(bytes: Uint8Array): string {
  if (bytes.length === 0) {
    throw new Error("Empty OID");
  }
  const subidentifiers: number[] = [];
  let value = 0;
  let continued = false;
  for (const octet of bytes) {
    value = value * 128 + (octet & 0x7f);
    if (!Number.isSafeInteger(value)) {
      throw new Error("OID component is too large");
    }
    continued = (octet & 0x80) !== 0;
    if (!continued) {
      subidentifiers.push(value);
      value = 0;
    }
  }
  const first = subidentifiers.shift();
  if (continued || first === undefined) {
    throw new Error("Truncated OID");
  }
  const firstArc = first < 40 ? 0 : first < 80 ? 1 : 2;
  return [firstArc, first - firstArc * 40, ...subidentifiers].join(".");
}

function decodeString(bytes: Uint8Array, node: DerNode): string {
  const value = bytes.subarray(node.start, node.end);
  if (node.tag === 0x0c) {
    return new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(value);
  }
  if (node.tag === 0x1e) {
    if (value.byteLength % 2 !== 0) {
      throw new Error("Malformed BMP string");
    }
    let decoded = "";
    for (let index = 0; index < value.length; index += 2) {
      decoded += String.fromCharCode((value[index] ?? 0) * 256 + (value[index + 1] ?? 0));
    }
    return decoded;
  }
  if (node.tag === 0x13 || node.tag === 0x14 || node.tag === 0x16) {
    if (!value.every((byte) => byte <= 0x7f)) {
      throw new Error("Non-ASCII certificate string");
    }
    return new TextDecoder("ascii", {
      fatal: true,
      ignoreBOM: true,
    }).decode(value);
  }
  throw new Error("Unsupported distinguished-name string");
}

function parseTime(bytes: Uint8Array, node: DerNode | undefined): number | null {
  if (node === undefined || (node.tag !== 0x17 && node.tag !== 0x18)) {
    return null;
  }
  const value = new TextDecoder("ascii", {
    fatal: true,
    ignoreBOM: true,
  }).decode(bytes.subarray(node.start, node.end));
  const match =
    node.tag === 0x17
      ? /^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/.exec(value)
      : /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/.exec(value);
  if (match === null) {
    return null;
  }

  const yearValue = Number(match[1]);
  const year =
    node.tag === 0x17 ? (yearValue >= 50 ? 1900 + yearValue : 2000 + yearValue) : yearValue;
  const timestamp = Date.UTC(
    year,
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6]),
  );
  const canonical = new Date(timestamp);
  if (
    canonical.getUTCFullYear() !== year ||
    canonical.getUTCMonth() !== Number(match[2]) - 1 ||
    canonical.getUTCDate() !== Number(match[3]) ||
    canonical.getUTCHours() !== Number(match[4]) ||
    canonical.getUTCMinutes() !== Number(match[5]) ||
    canonical.getUTCSeconds() !== Number(match[6])
  ) {
    return null;
  }
  return timestamp;
}

function nameLabel(oid: string): string {
  if (oid === "2.5.4.3") {
    return "CN";
  }
  if (oid === "2.5.4.10") {
    return "O";
  }
  if (oid === "2.5.4.11") {
    return "OU";
  }
  if (oid === MARK_TYPE_OID) {
    return "markType";
  }
  return oid;
}

function certificateType(markType: string | null): "VMC" | "CMC" | "unknown" {
  if (markType === "Registered Mark" || markType === "Government Mark") {
    return "VMC";
  }
  if (markType === "Prior Use Mark" || markType === "Modified Registered Mark") {
    return "CMC";
  }
  return "unknown";
}

function hex(bytes: Uint8Array) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
export async function logoDigest(bytes: Uint8Array) {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}
function markExtensions(bytes: Uint8Array, fields: readonly DerNode[]) {
  const dnsNames: string[] = [];
  let logoSha256: string | null = null;
  const wrapper = fields.find((n) => n.tag === 0xa3);
  const extensions = wrapper && children(bytes, wrapper)[0];
  const seen = new Set<string>();
  function child(parent: DerNode, index: number, tag: number) {
    const node = children(bytes, parent)[index];
    if (node?.tag !== tag) throw new Error("Invalid mark extension");
    return node;
  }
  function oid(node: DerNode) {
    return decodeOid(bytes.subarray(node.start, node.end));
  }
  for (const ext of extensions ? children(bytes, extensions) : []) {
    const id = oid(child(ext, 0, 6));
    if (seen.has(id)) throw new Error("Duplicate extension");
    seen.add(id);
    if (id !== "2.5.29.17" && id !== "1.3.6.1.5.5.7.1.12") continue;
    const value = children(bytes, ext).at(-1);
    if (value?.tag !== 4) throw new Error("Invalid extension");
    const root = readNode(bytes, value.start);
    if (root.tag !== 48 || root.end !== value.end) throw new Error("Invalid extension sequence");
    if (id === "2.5.29.17") {
      for (const name of children(bytes, root)) {
        if (name.tag !== 0x82) continue;
        const raw = bytes.subarray(name.start, name.end);
        if (!raw.every((b) => b < 128)) throw new Error("Invalid SAN");
        const dns = new TextDecoder().decode(raw).toLowerCase();
        if (!/^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{1,63}$/u.test(dns))
          throw new Error("Invalid SAN");
        dnsNames.push(dns);
      }
      continue;
    }
    // Only direct subject logos bind the assertion to an SVG.
    const subject = children(bytes, root).find((n) => n.tag === 0xa2);
    if (!subject) continue;
    const images = child(child(subject, 0, 0xa0), 0, 48);
    for (const image of children(bytes, images)) {
      const details = child(image, 0, 48),
        media = child(details, 0, 22);
      if (new TextDecoder().decode(bytes.subarray(media.start, media.end)) !== "image/svg+xml")
        continue;
      for (const hash of children(bytes, child(details, 1, 48))) {
        if (oid(child(child(hash, 0, 48), 0, 6)) !== "2.16.840.1.101.3.4.2.1") continue;
        const digest = child(hash, 1, 4);
        if (digest.end - digest.start !== 32 || logoSha256 !== null)
          throw new Error("Ambiguous SVG digest");
        logoSha256 = hex(bytes.subarray(digest.start, digest.end));
      }
    }
  }
  return { dnsNames, logoSha256 };
}
export function markIssue(leaf: ParsedMarkCertificate, domain: string): string | null {
  if (leaf.type === "unknown")
    return "Leaf certificate is not a recognized VMC or CMC mark certificate.";
  if (!leaf.hasBimiEku)
    return "Leaf certificate is missing the BIMI Extended Key Usage OID (1.3.6.1.5.5.7.3.31).";
  if (
    !leaf.dnsNames.some(
      (name) =>
        name === domain ||
        (name.startsWith("*.") &&
          domain.includes(".") &&
          domain.slice(domain.indexOf(".")) === name.slice(1)),
    )
  )
    return "Leaf certificate DNS SAN does not match " + domain + ".";
  if (!leaf.logoSha256) return "Certificate lacks a subject SVG SHA-256 Logotype hash.";
  return null;
}
