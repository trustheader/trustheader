import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const repositoryRoot = path.resolve(import.meta.dirname, '../..');
const workflow = readFileSync(
  path.join(repositoryRoot, '.github/workflows/ci.yml'),
  'utf8',
);

describe('production deployment workflow', () => {
  it('deploys uploaded versions without reconciling live routes', () => {
    expect(workflow).toContain('npx wrangler versions upload');
    expect(workflow).toContain('npx wrangler versions deploy');
    expect(workflow).not.toContain(
      'npx wrangler deploy --config "$RUNNER_TEMP/wrangler.resolved.json"',
    );
  });
});
