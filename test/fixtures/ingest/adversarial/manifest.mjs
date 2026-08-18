import {
  createDeeplyNestedContainerFixture,
  createOversizedDecompressedFixture,
  createTruncatedCompressedFixture,
  createZipBombFixture,
} from './generators.mjs';

export const TIER_B_COVERAGE =
  'Every manifest entry is rejected safely by production payload unwrapping before report parsing.';

export const UNPROVEN_AFTER_TIER_B = Object.freeze([
  'queue-consumer caller integration',
]);

export const ADVERSARIAL_FIXTURES = Object.freeze([
  Object.freeze({
    id: 'billion-laughs',
    representation: 'xml',
    source: 'billion-laughs.xml',
    hardeningTask: 'MSS-0023',
  }),
  Object.freeze({
    id: 'external-entity',
    representation: 'xml',
    source: 'external-entity.xml',
    hardeningTask: 'MSS-0023',
  }),
  Object.freeze({
    id: 'zip-bomb',
    representation: 'generated-binary',
    source: 'generators.mjs#createZipBombFixture',
    hardeningTask: 'MSS-0024',
    build: createZipBombFixture,
  }),
  Object.freeze({
    id: 'deeply-nested-containers',
    representation: 'generated-binary',
    source: 'generators.mjs#createDeeplyNestedContainerFixture',
    hardeningTask: 'MSS-0024',
    build: createDeeplyNestedContainerFixture,
  }),
  Object.freeze({
    id: 'oversized-decompressed-payload',
    representation: 'generated-binary',
    source: 'generators.mjs#createOversizedDecompressedFixture',
    hardeningTask: 'MSS-0024',
    build: createOversizedDecompressedFixture,
  }),
  Object.freeze({
    id: 'truncated-compressed-stream',
    representation: 'generated-binary',
    source: 'generators.mjs#createTruncatedCompressedFixture',
    hardeningTask: 'MSS-0024',
    build: createTruncatedCompressedFixture,
  }),
]);
