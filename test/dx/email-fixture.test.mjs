/* global URL */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url));

describe('local email fixture', () => {
  it('contains a parseable message id and reserved-domain addresses', () => {
    const fixturePath = join(
      repositoryRoot,
      'test',
      'fixtures',
      'dx',
      'email-message.eml',
    );
    const fixture = readFileSync(fixturePath, 'utf8');

    expect(fixture).toMatch(/^Message-ID:\s*<[^>]+>$/im);
    expect(fixture).toMatch(/@(?:[^\s.]+\.)*example\.invalid\b/gi);
    expect(fixture).not.toMatch(/\b(?:password|secret|token)\s*:/i);
    expect(fixture.replaceAll('\r\n', '')).not.toContain('\n');
  });
});
