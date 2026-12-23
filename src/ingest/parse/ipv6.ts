/** Normalise reporter-supplied address text without rejecting a report for a malformed address. */
export function canonicaliseIpv6(value: string): string {
  const input = value.trim().toLowerCase();
  if (!input.includes(":")) return input;

  const [withoutZone] = input.split("%", 1);
  const address = withoutZone ?? input;
  const doubleColon = address.indexOf("::");
  const hasCompression = doubleColon >= 0;
  const leftText = hasCompression ? address.slice(0, doubleColon) : address;
  const rightText = hasCompression ? address.slice(doubleColon + 2) : "";
  const left = leftText.length > 0 ? leftText.split(":") : [];
  const right = rightText.length > 0 ? rightText.split(":") : [];
  const groups = [...left, ...right];

  if (groups.some((group) => group.length === 0)) return input;
  const last = groups.at(-1);
  if (last?.includes(".")) {
    const octets = last.split(".");
    if (
      octets.length !== 4 ||
      octets.some((octet) => !/^\d+$/.test(octet) || Number(octet) < 0 || Number(octet) > 255)
    )
      return input;
    groups.splice(
      groups.length - 1,
      1,
      ((Number(octets[0]) << 8) | Number(octets[1])).toString(16),
      ((Number(octets[2]) << 8) | Number(octets[3])).toString(16),
    );
  }

  if (groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return input;
  const numericGroups = groups.map((group) => Number.parseInt(group, 16));
  if (hasCompression) {
    const missing = 8 - numericGroups.length;
    if (missing < 1) return input;
    numericGroups.splice(left.length, 0, ...Array.from({ length: missing }, () => 0));
  }
  if (numericGroups.length !== 8) return input;

  if (numericGroups.slice(0, 5).every((group) => group === 0) && numericGroups[5] === 0xffff) {
    const high = numericGroups[6];
    const low = numericGroups[7];
    if (high === undefined || low === undefined) return input;
    const mappedIpv4 = [(high >> 8) & 0xff, high & 0xff, (low >> 8) & 0xff, low & 0xff]
      .map((octet) => String(octet))
      .join(".");
    return `::ffff:${mappedIpv4}`;
  }

  const normalisedGroups = numericGroups.map((group) => group.toString(16));
  let bestStart = -1;
  let bestLength = 1;
  let runStart = -1;
  for (let index = 0; index <= normalisedGroups.length; index++) {
    if (index < normalisedGroups.length && numericGroups[index] === 0) {
      if (runStart < 0) runStart = index;
    } else if (runStart >= 0) {
      const length = index - runStart;
      if (length > bestLength) {
        bestStart = runStart;
        bestLength = length;
      }
      runStart = -1;
    }
  }
  if (bestStart < 0) return normalisedGroups.join(":");

  const before = normalisedGroups.slice(0, bestStart).join(":");
  const after = normalisedGroups.slice(bestStart + bestLength).join(":");
  if (before.length === 0 && after.length === 0) return "::";
  if (before.length === 0) return `::${after}`;
  if (after.length === 0) return `${before}::`;
  return `${before}::${after}`;
}
