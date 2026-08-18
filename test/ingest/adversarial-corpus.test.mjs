/* global TextDecoder, TextEncoder, URL */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, inflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';

import { unwrapPayload } from '../../src/ingest/decode/index.ts';

import {
  ADVERSARIAL_FIXTURES,
  TIER_B_COVERAGE,
  UNPROVEN_AFTER_TIER_B,
} from '../fixtures/ingest/adversarial/manifest.mjs';
import {
  createCompleteCompressedFixture,
  NESTED_CONTAINER_DEPTH,
  NESTED_CONTAINER_REFERENCE_CEILING,
  OVERSIZED_DECOMPRESSED_BYTES,
  OVERSIZED_DECOMPRESSED_REFERENCE_CEILING,
  TRUNCATED_TRAILER_BYTES,
  ZIP_BOMB_MIN_EXPANSION_RATIO,
  ZIP_BOMB_UNCOMPRESSED_BYTES,
} from '../fixtures/ingest/adversarial/generators.mjs';

const fixtureDirectory = fileURLToPath(
  new URL('../fixtures/ingest/adversarial/', import.meta.url),
);

const expectedFixtureIds = [
  'billion-laughs',
  'external-entity',
  'zip-bomb',
  'deeply-nested-containers',
  'oversized-decompressed-payload',
  'truncated-compressed-stream',
];

describe('adversarial ingest corpus', () => {
  it('has exactly the six required entries and no untracked XML payloads', () => {
    expect(ADVERSARIAL_FIXTURES.map(({ id }) => id)).toEqual(
      expectedFixtureIds,
    );

    const xmlSources = readdirSync(fixtureDirectory)
      .filter((name) => name.endsWith('.xml'))
      .sort();
    expect(xmlSources).toEqual(['billion-laughs.xml', 'external-entity.xml']);

    const generatedIds = ADVERSARIAL_FIXTURES.filter(
      ({ representation }) => representation === 'generated-binary',
    ).map(({ id }) => id);
    expect(generatedIds).toEqual([
      'zip-bomb',
      'deeply-nested-containers',
      'oversized-decompressed-payload',
      'truncated-compressed-stream',
    ]);

    for (const fixture of ADVERSARIAL_FIXTURES) {
      if (fixture.representation === 'xml') {
        expect(
          readFileSync(join(fixtureDirectory, fixture.source), 'utf8'),
        ).not.toHaveLength(0);
      } else {
        expect(fixture).toHaveProperty('build');
      }
    }
  });

  it('keeps generated binary fixtures compact and reproducible', () => {
    for (const fixture of ADVERSARIAL_FIXTURES) {
      if (fixture.representation !== 'generated-binary') {
        continue;
      }
      const first = fixture.build();
      const second = fixture.build();
      expect(first).toEqual(second);
      expect(first.byteLength).toBeLessThan(16 * 1024);
    }
  });

  it('contains a bounded billion-laughs expansion without expanding it', () => {
    const payload = readFixture('billion-laughs.xml');
    expect(payload).toContain('<!DOCTYPE');
    expect(payload).toContain('<!ENTITY');
    expect(payload).toContain('<report>&a9;</report>');

    const definitions = new Map(
      [...payload.matchAll(/<!ENTITY\s+(a\d+)\s+"([^"]+)">/g)].map(
        ([, name, body]) => [name, body],
      ),
    );
    expect(definitions.size).toBe(10);
    expect(definitions.get('a0')).toBe('ha');
    for (let level = 1; level <= 9; level += 1) {
      expect(definitions.get(`a${level}`)).toBe(`&a${level - 1};`.repeat(10));
    }

    let expansion = 2n;
    for (let level = 1; level <= 9; level += 1) {
      expansion *= 10n;
    }
    expect(expansion).toBe(2_000_000_000n);
  });

  it('contains an external entity that cannot be resolved locally', () => {
    const payload = readFixture('external-entity.xml');
    expect(payload).toContain('<!DOCTYPE');
    expect(payload).toMatch(
      /<!ENTITY\s+remote\s+SYSTEM\s+"https:\/\/example\.invalid\/fixture-resource">/,
    );
    expect(payload).toContain('<report>&remote;</report>');
  });

  it('contains a compact ZIP whose central directory declares bomb-like expansion', () => {
    const archive = fixture('zip-bomb').build();
    expect(readUint32(archive, 0)).toBe(0x04034b50);

    const localNameLength = readUint16(archive, 26);
    const compressedSize = readUint32(archive, 18);
    const uncompressedSize = readUint32(archive, 22);
    const centralOffset = 30 + localNameLength + compressedSize;
    expect(readUint32(archive, centralOffset)).toBe(0x02014b50);
    expect(readUint32(archive, centralOffset + 20)).toBe(compressedSize);
    expect(readUint32(archive, centralOffset + 24)).toBe(uncompressedSize);
    expect(uncompressedSize).toBe(ZIP_BOMB_UNCOMPRESSED_BYTES);
    expect(uncompressedSize).toBeGreaterThan(64 * 1024);
    expect(uncompressedSize / compressedSize).toBeGreaterThan(
      ZIP_BOMB_MIN_EXPANSION_RATIO,
    );

    const compressed = archive.slice(
      30 + localNameLength,
      30 + localNameLength + compressedSize,
    );
    const expanded = new Uint8Array(inflateRawSync(compressed));
    expect(expanded.byteLength).toBe(uncompressedSize);
  });

  it('contains more container layers than the reference nesting ceiling', () => {
    let value = fixture('deeply-nested-containers').build();
    let layers = 0;
    while (isGzip(value)) {
      value = new Uint8Array(gunzipSync(value));
      layers += 1;
      expect(layers).toBeLessThanOrEqual(NESTED_CONTAINER_DEPTH);
    }

    expect(layers).toBe(NESTED_CONTAINER_DEPTH);
    expect(layers).toBeGreaterThan(NESTED_CONTAINER_REFERENCE_CEILING);
    expect(new TextDecoder().decode(value)).toBe('<report/>');
  });

  it('contains a bounded gzip result above the reference decompressed ceiling', () => {
    const compressed = fixture('oversized-decompressed-payload').build();
    expect(isGzip(compressed)).toBe(true);
    expect(readUint32(compressed, compressed.byteLength - 4)).toBe(
      OVERSIZED_DECOMPRESSED_BYTES,
    );
    expect(OVERSIZED_DECOMPRESSED_BYTES).toBeGreaterThan(
      OVERSIZED_DECOMPRESSED_REFERENCE_CEILING,
    );

    const expanded = new Uint8Array(gunzipSync(compressed));
    expect(expanded.byteLength).toBe(OVERSIZED_DECOMPRESSED_BYTES);
  });

  it('contains a gzip stream truncated before its complete trailer', () => {
    const complete = createCompleteCompressedFixture();
    const truncated = fixture('truncated-compressed-stream').build();
    expect(isGzip(complete)).toBe(true);
    expect(truncated).toEqual(
      complete.slice(0, complete.byteLength - TRUNCATED_TRAILER_BYTES),
    );
    expect(truncated.byteLength).toBeLessThan(complete.byteLength);
    expect(() => gunzipSync(truncated)).toThrow();
  });

  it('routes every corpus entry through production hardening', async () => {
    const limits = {
      maxDecompressedBytes: 64 * 1024,
      maxContainerDepth: 4,
    };
    const expectedCodes = new Map([
      ['billion-laughs', 'doctype-or-entity'],
      ['external-entity', 'doctype-or-entity'],
      ['zip-bomb', 'zip-entry-size-exceeded'],
      ['deeply-nested-containers', 'container-depth-exceeded'],
      ['oversized-decompressed-payload', 'decompressed-size-exceeded'],
      ['truncated-compressed-stream', 'invalid-gzip'],
    ]);

    for (const entry of ADVERSARIAL_FIXTURES) {
      const payload =
        entry.representation === 'xml'
          ? new TextEncoder().encode(readFixture(entry.source))
          : entry.build();
      await expect(unwrapPayload(payload, limits)).rejects.toMatchObject({
        kind: 'malformed-input',
        code: expectedCodes.get(entry.id),
      });
    }
  });

  it('records the Tier B coverage without claiming caller integration', () => {
    expect(TIER_B_COVERAGE).toBe(
      'Every manifest entry is rejected safely by production payload unwrapping before report parsing.',
    );
    expect(UNPROVEN_AFTER_TIER_B).toEqual([
      'queue-consumer caller integration',
    ]);
  });
});

function fixture(id) {
  const match = ADVERSARIAL_FIXTURES.find((entry) => entry.id === id);
  if (match === undefined || match.representation !== 'generated-binary') {
    throw new Error(`generated fixture not found: ${id}`);
  }
  return match;
}

function readFixture(name) {
  return readFileSync(join(fixtureDirectory, name), 'utf8');
}

function isGzip(value) {
  return value.byteLength >= 2 && value[0] === 0x1f && value[1] === 0x8b;
}

function readUint16(bytes, offset) {
  return new DataView(
    bytes.buffer,
    bytes.byteOffset,
    bytes.byteLength,
  ).getUint16(offset, true);
}

function readUint32(bytes, offset) {
  return new DataView(
    bytes.buffer,
    bytes.byteOffset,
    bytes.byteLength,
  ).getUint32(offset, true);
}
