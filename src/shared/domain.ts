const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

/**
 * Reads a domain name and returns its one stored form, or null when it is not a domain name.
 *
 * The stored form is lowercase, with no surrounding space and no last dot. Labels hold ASCII
 * letters, digits and inner hyphens, so callers convert an internationalized name first.
 * Pass `minLabels: 2` where a bare name such as `localhost` must be refused.
 */
export function parseDomain(
  value: unknown,
  { minLabels = 1 }: { readonly minLabels?: number } = {},
): string | null {
  if (typeof value !== "string") return null;
  const domain = value.trim().toLowerCase().replace(/\.$/u, "");
  const labels = domain.split(".");
  return domain.length <= 253 &&
    labels.length >= minLabels &&
    labels.every((label) => LABEL.test(label))
    ? domain
    : null;
}
