export type AlertTargetKind = 'webhook' | 'email' | 'slack' | 'teams';

export function isValidAlertChannelTarget(
  kind: AlertTargetKind,
  value: string,
): boolean {
  if (value.trim() !== value || value === '' || value.length > 2048) {
    return false;
  }
  if (kind === 'email') {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(value);
  }
  try {
    const target = new URL(value);
    return (
      target.protocol === 'https:' &&
      target.username === '' &&
      target.password === '' &&
      target.hash === '' &&
      isPublicTargetHost(target.hostname)
    );
  } catch {
    return false;
  }
}

function isPublicTargetHost(hostname: string): boolean {
  const host = hostname
    .toLowerCase()
    .replace(/^\[|\]$/gu, '')
    .replace(/\.$/u, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return false;
  const ipv4 = parseIpv4(host);
  if (ipv4 !== null) return isPublicIpv4(ipv4);
  if (!host.includes(':')) return true;
  if (host === '::' || host === '::1') return false;
  const first = Number.parseInt(host.split(':')[0] ?? '', 16);
  if (!Number.isFinite(first)) return false;
  if (
    (first & 0xfe00) === 0xfc00 ||
    (first & 0xffc0) === 0xfe80 ||
    (first & 0xff00) === 0xff00
  ) {
    return false;
  }
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u.exec(host);
  if (mapped !== null) {
    const high = Number.parseInt(mapped[1] ?? '', 16);
    const low = Number.parseInt(mapped[2] ?? '', 16);
    return isPublicIpv4([high >> 8, high & 0xff, low >> 8, low & 0xff]);
  }
  return true;
}

function parseIpv4(value: string): readonly number[] | null {
  const parts = value.split('.');
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/u.test(part))) {
    return null;
  }
  const octets = parts.map(Number);
  return octets.some((octet) => octet > 255) ? null : octets;
}

function isPublicIpv4(octets: readonly number[]): boolean {
  const [first, second] = octets;
  if (first === undefined || second === undefined) return false;
  return !(
    first === 0 ||
    first === 10 ||
    first === 127 ||
    (first === 100 && second >= 64 && second <= 127) ||
    (first === 169 && second === 254) ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168) ||
    first >= 224
  );
}
