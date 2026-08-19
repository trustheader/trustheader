export function parseIpv6(value: string): readonly number[] | null {
  if (!value.includes(':') || !/^[0-9A-Fa-f:.]+$/u.test(value)) return null;
  let normalized = value;
  if (value.includes('.')) {
    const separator = value.lastIndexOf(':');
    const ipv4 = parseIpv4(value.slice(separator + 1));
    if (separator < 0 || ipv4 === null) return null;
    const high = (ipv4[0] ?? 0) * 256 + (ipv4[1] ?? 0);
    const low = (ipv4[2] ?? 0) * 256 + (ipv4[3] ?? 0);
    normalized = `${value.slice(0, separator + 1)}${high.toString(16)}:${low.toString(16)}`;
  }
  const halves = normalized.split('::');
  if (halves.length > 2) return null;
  const left = parseIpv6Groups(halves[0] ?? '');
  const right = parseIpv6Groups(halves[1] ?? '');
  if (left === null || right === null) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const omitted = 8 - left.length - right.length;
  if (omitted < 1) return null;
  return [...left, ...Array<number>(omitted).fill(0), ...right];
}

export function parseIpv6Groups(value: string): readonly number[] | null {
  if (value === '') return [];
  const groups: number[] = [];
  for (const part of value.split(':')) {
    if (!/^[0-9A-Fa-f]{1,4}$/u.test(part)) return null;
    groups.push(Number.parseInt(part, 16));
  }
  return groups;
}

export function formatIpv6(
  groups: readonly number[],
  options: { readonly ipv4MappedDotted?: boolean } = {},
): string {
  if (
    options.ipv4MappedDotted === true &&
    groups.length === 8 &&
    groups.slice(0, 5).every((group) => group === 0) &&
    groups[5] === 0xffff
  ) {
    const high = groups[6];
    const low = groups[7];
    if (high !== undefined && low !== undefined) {
      return `::ffff:${String(high >> 8)}.${String(high & 255)}.${String(
        low >> 8,
      )}.${String(low & 255)}`;
    }
  }

  const values = groups.map((group) => group.toString(16));
  let bestStart = -1;
  let bestLength = 1;
  let currentStart = -1;
  for (let index = 0; index <= groups.length; index += 1) {
    if (index < groups.length && groups[index] === 0) {
      if (currentStart < 0) currentStart = index;
      continue;
    }
    if (currentStart >= 0) {
      const length = index - currentStart;
      if (length > bestLength) {
        bestStart = currentStart;
        bestLength = length;
      }
      currentStart = -1;
    }
  }
  if (bestStart < 0) return values.join(':');
  const before = values.slice(0, bestStart).join(':');
  const after = values.slice(bestStart + bestLength).join(':');
  if (before === '' && after === '') return '::';
  if (before === '') return `::${after}`;
  if (after === '') return `${before}::`;
  return `${before}::${after}`;
}

export function equalIpGroups(
  left: readonly number[],
  right: readonly number[],
): boolean {
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

export function parseIpv4(value: string): readonly number[] | null {
  const parts = value.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/u.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    octets.push(octet);
  }
  return octets;
}
