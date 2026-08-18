/* global URL */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { parseAggregateReport } from '../../src/ingest/parse/aggregate';

const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url));
const corpusRoot = join(
  repositoryRoot,
  'test',
  'fixtures',
  'ingest',
  'deviations',
);
const manifestPath = join(corpusRoot, 'manifest.json');
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));

function fixtureFiles(root) {
  const files = [];

  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const entryPath = join(root, entry.name);
    if (entry.isDirectory()) files.push(...fixtureFiles(entryPath));
    else if (entry.isFile()) files.push(relative(root, entryPath));
  }

  return files.sort();
}

function fixtureSource(entry) {
  return readFileSync(join(corpusRoot, entry.path), 'utf8');
}

function reportId(source) {
  const match = source.match(/<report_id>\s*([^<]*?)\s*<\/report_id>/i);
  expect(
    match,
    'duplicate fixture must contain one report_id element',
  ).not.toBe(null);
  return match?.[1] ?? '';
}

function allCorpusText() {
  return fixtureFiles(corpusRoot)
    .filter((path) => path !== 'README.md')
    .map((path) => readFileSync(join(corpusRoot, path), 'utf8'))
    .join('\n');
}

describe('DMARC deviation fixture corpus', () => {
  it('covers every required deviation and every fixture file is manifested', () => {
    const manifestIds = new Set(manifest.fixtures.map((fixture) => fixture.id));
    const deviationIds = new Set(
      manifest.fixtures.map((fixture) => fixture.deviationId),
    );
    const manifestPaths = manifest.fixtures.map((fixture) => fixture.path);
    const trackedFixtureFiles = fixtureFiles(corpusRoot).filter(
      (path) => path !== 'README.md' && path !== 'manifest.json',
    );

    expect(manifest.manifestVersion).toBe(1);
    expect(new Set(manifest.requiredDeviationIds).size).toBe(
      manifest.requiredDeviationIds.length,
    );
    for (const requiredId of manifest.requiredDeviationIds)
      expect(deviationIds).toContain(requiredId);

    expect(manifestIds.size).toBe(manifest.fixtures.length);
    expect(new Set(manifestPaths).size).toBe(manifestPaths.length);
    expect(manifestPaths.sort()).toEqual(trackedFixtureFiles);

    for (const fixture of manifest.fixtures) {
      expect(fixture.name.trim()).not.toBe('');
      expect(fixture.description.trim()).not.toBe('');
      expect(fixture.path).not.toMatch(/(?:^|[\\/])\.\.(?:[\\/]|$)/);
      expect(fixture.provenance.category).toBe('primary-source-issue-history');
      expect(fixture.provenance.note.trim()).not.toBe('');
      expect(fixture.observedInWild).toBe(true);
    }
  });

  it('contains regular files, including a genuinely zero-byte body', () => {
    const zeroByte = manifest.fixtures.find(
      (fixture) => fixture.deviationId === 'zero-byte-body',
    );
    expect(zeroByte).toBeDefined();

    for (const fixture of manifest.fixtures) {
      const path = join(corpusRoot, fixture.path);
      expect(statSync(path).isFile()).toBe(true);
      if (fixture.format === 'empty') expect(statSync(path).size).toBe(0);
      else expect(statSync(path).size).toBeGreaterThan(0);
    }

    expect(zeroByte).toBeDefined();
    expect(
      readFileSync(join(corpusRoot, zeroByte?.path ?? '')).byteLength,
    ).toBe(0);
  });

  it('covers both schema generations with their frozen root forms', () => {
    const generations = new Set(
      manifest.fixtures
        .map((fixture) => fixture.schemaGeneration)
        .filter((generation) => generation !== null),
    );
    expect(generations).toEqual(new Set(['rfc7489', 'rfc9990']));

    for (const fixture of manifest.fixtures) {
      if (fixture.format === 'empty') continue;
      const source = fixtureSource(fixture);
      expect(source).toMatch(/^\s*(?:<\?xml[^>]*>\s*)?<feedback(?:\s|>)/i);

      if (fixture.schemaGeneration === 'rfc9990')
        expect(source).toContain(
          '<feedback xmlns="urn:ietf:params:xml:ns:dmarc-2.0">',
        );
      if (fixture.schemaGeneration === 'rfc7489')
        expect(source).toMatch(/^\s*(?:<\?xml[^>]*>\s*)?<feedback>/i);
    }
  });

  it('keeps the two duplicate-report fixtures on the same external report ID', () => {
    const duplicateFixtures = manifest.fixtures.filter(
      (fixture) => fixture.duplicateGroup === 'duplicate-report-id-001',
    );
    expect(duplicateFixtures).toHaveLength(2);

    const ids = duplicateFixtures.map((fixture) => {
      const actual = reportId(fixtureSource(fixture));
      expect(fixture.expected.reportId).toBe(actual);
      return actual;
    });
    expect(new Set(ids)).toEqual(new Set(['synthetic-duplicate-report-001']));
  });

  it('records the named deviation-specific values in the source bodies', () => {
    for (const fixture of manifest.fixtures) {
      const source = fixtureSource(fixture);
      const { expected } = fixture;

      if (expected.sourceIp)
        expect(source).toContain(`<source_ip>${expected.sourceIp}</source_ip>`);
      if (expected.reasonType)
        expect(source).toContain(`<type>${expected.reasonType}</type>`);
      if (expected.recordCount === 0) expect(source).not.toContain('<record>');
      for (const emptyPath of expected.emptyPaths ?? []) {
        const element = emptyPath.split('/').at(-1);
        expect(element).toBeDefined();
        expect(source).toMatch(
          new RegExp(
            `<${element ?? ''}(?:\\s[^>]*)?>\\s*</${element ?? ''}>|<${element ?? ''}(?:\\s[^>]*)?\\s*/>`,
          ),
        );
      }
    }
  });

  it('contains only reserved synthetic data and no credential-like material', () => {
    const corpusText = allCorpusText();
    const emails = corpusText.match(
      /\b[A-Z0-9._%+-]+@([A-Z0-9.-]+\.[A-Z]{2,})\b/gi,
    );
    for (const email of emails ?? [])
      expect(email.toLowerCase()).toMatch(
        /@(?:[a-z0-9-]+\.)*example\.invalid$/,
      );

    const ipv4s = corpusText.match(
      /(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?![\w.])/g,
    );
    for (const ip of ipv4s ?? [])
      expect(ip).toMatch(
        /^(?:192\.0\.2|198\.51\.100|203\.0\.113)\.(?:\d{1,3})$/,
      );

    const ipv6s = corpusText.match(
      /(?<![\w])[0-9a-f]{1,4}(?::[0-9a-f]{0,4}){2,}(?![\w])/gi,
    );
    for (const ip of ipv6s ?? [])
      expect(ip.toLowerCase()).toMatch(/^2001:(?:0*db8|db8):/);

    expect(corpusText).not.toMatch(/https?:\/\//i);
    expect(corpusText).not.toMatch(
      /\b(?:password|passwd|secret|api[-_ ]?key|private[-_ ]?key)\b/i,
    );
    expect(corpusText).not.toMatch(
      /\b(?:account|zone|tenant)[-_ ]?(?:id|identifier)\b/i,
    );
  });

  it('parses every manifest fixture without dropping deviations or warnings', () => {
    const expectedWarnings = new Map([
      ['empty-auth-results', ['empty-auth-results']],
      ['missing-selector', ['missing-selector']],
      ['non-domain-org-name', ['non-domain-org-name']],
      ['mixed-case-enums', ['mixed-case-enum']],
      ['empty-present-elements', ['empty-element']],
      ['zero-record-report', ['zero-record-report']],
      ['zero-byte-body', ['empty-document']],
      ['lang-attributed-fields', ['lang-attribute-unwrapped']],
      ['non-standard-reason-type', ['unknown-reason-type']],
      ['expanded-ipv6', ['ipv6-normalized']],
    ]);

    for (const fixture of manifest.fixtures) {
      let result;
      expect(() => {
        result = parseAggregateReport(fixtureSource(fixture));
      }).not.toThrow();
      expect(result).toBeDefined();
      if (fixture.schemaGeneration !== null)
        expect(result.schemaGeneration).toBe(fixture.schemaGeneration);
      if (fixture.format === 'empty') expect(result.ok).toBe(false);
      else expect(result.ok).toBe(true);

      const warningCodes = new Set(
        result.warnings.map((warning) => warning.code),
      );
      for (const code of expectedWarnings.get(fixture.deviationId) ?? [])
        expect(warningCodes).toContain(code);
    }
  });
});
