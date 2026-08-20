import type { SourceClassification } from '../features/sources/model';

export const SOURCE_CLASSIFICATION_TAG_PREFIX = 'source-classification:';

const SOURCE_CLASSIFICATIONS = Object.freeze([
  'authorised-sender',
  'forwarder',
  'misconfigured',
  'unknown',
] as const);

export function isSourceClassification(
  value: string,
): value is SourceClassification {
  return (SOURCE_CLASSIFICATIONS as readonly string[]).includes(value);
}

export function parseSourceDecisionTags(
  value: string | null,
): readonly string[] {
  if (value === null) return Object.freeze([]);
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error('Source decision contains invalid stored tags.');
  }
  if (
    !Array.isArray(parsed) ||
    !parsed.every((tag) => typeof tag === 'string')
  ) {
    throw new Error('Source decision contains invalid stored tags.');
  }
  const tags = parsed.map((tag) => tag.trim().toLowerCase());
  if (
    tags.some((tag) => tag === '') ||
    tags.length > 16 ||
    new Set(tags).size !== tags.length
  ) {
    throw new Error('Source decision contains invalid stored tags.');
  }
  return Object.freeze(tags);
}

export function classificationOverrideFromTags(
  tags: readonly string[],
): SourceClassification | null {
  const overrides = tags
    .filter((tag) => tag.startsWith(SOURCE_CLASSIFICATION_TAG_PREFIX))
    .map((tag) => tag.slice(SOURCE_CLASSIFICATION_TAG_PREFIX.length));
  if (overrides.length > 1) {
    throw new Error(
      'Source decision contains conflicting classification overrides.',
    );
  }
  const override = overrides[0];
  if (override === undefined) return null;
  if (!isSourceClassification(override)) {
    throw new Error(
      'Source decision contains an invalid classification override.',
    );
  }
  return override;
}

export function replaceClassificationOverrideTag(
  tags: readonly string[],
  classification: SourceClassification | null,
): readonly string[] {
  const normalized = tags.map((tag) => tag.trim().toLowerCase());
  if (normalized.some((tag) => tag === '')) {
    throw new Error('Source classification override tags are invalid.');
  }
  const retained = normalized.filter(
    (tag) => !tag.startsWith(SOURCE_CLASSIFICATION_TAG_PREFIX),
  );
  if (classification !== null) {
    retained.push(`${SOURCE_CLASSIFICATION_TAG_PREFIX}${classification}`);
  }
  const result = [...new Set(retained)].sort();
  if (result.length > 16) {
    throw new Error('Source classification override exceeds the tag limit.');
  }
  return Object.freeze(result);
}
