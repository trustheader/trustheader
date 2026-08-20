export type AlertTargetKind = 'webhook' | 'email' | 'slack' | 'teams';

const MAX_TARGET_LENGTH = 2_048;
const PRIVATE_SUFFIXES = [
  '.local',
  '.internal',
  '.localhost',
  '.home.arpa',
  '.invalid',
] as const;
const RESERVED_PUBLIC_SUFFIXES = new Set([
  'example',
  'invalid',
  'localhost',
  'test',
]);
const NON_REGISTRABLE_TWO_LABEL_SUFFIXES = new Set([
  'ac.uk',
  'co.uk',
  'gov.uk',
  'org.uk',
  'com.au',
  'net.au',
  'org.au',
  'co.jp',
  'co.nz',
  'co.za',
  'com.br',
  'com.cn',
]);

/**
 * Validate a stored channel target. Creation and delivery must call this
 * same function; a value that was once accepted is not trusted forever.
 */
export function isValidAlertChannelTarget(
  kind: AlertTargetKind,
  value: string,
): boolean {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_TARGET_LENGTH ||
    value.trim() !== value
  ) {
    return false;
  }
  if (kind === 'email') {
    return isValidEmailTarget(value);
  }
  try {
    const target = new URL(value);
    return (
      target.protocol === 'https:' &&
      target.username === '' &&
      target.password === '' &&
      (target.port === '' || target.port === '443') &&
      target.hash === '' &&
      isPublicRegistrableHostname(target.hostname)
    );
  } catch {
    return false;
  }
}

function isValidEmailTarget(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(value);
}

function isPublicRegistrableHostname(value: string): boolean {
  const host = value.toLowerCase().replace(/^\[|\]$/gu, '');
  if (host === '' || host.endsWith('.')) return false;
  if (host.includes(':') || isIpv4Literal(host)) return false;
  if (PRIVATE_SUFFIXES.some((suffix) => host.endsWith(suffix))) return false;

  const labels = host.split('.');
  if (labels.length < 2 || labels.some((label) => !isDnsLabel(label))) {
    return false;
  }
  const topLevelLabel = labels.at(-1);
  if (
    topLevelLabel === undefined ||
    topLevelLabel.length < 2 ||
    RESERVED_PUBLIC_SUFFIXES.has(topLevelLabel) ||
    NON_REGISTRABLE_TWO_LABEL_SUFFIXES.has(host)
  ) {
    return false;
  }
  return true;
}

function isDnsLabel(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 63 &&
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(value)
  );
}

function isIpv4Literal(value: string): boolean {
  const parts = value.split('.');
  if (parts.length !== 4 || parts.some((part) => !/^\d+$/u.test(part))) {
    return false;
  }
  return parts.every((part) => {
    const number = Number(part);
    return Number.isInteger(number) && number >= 0 && number <= 255;
  });
}
