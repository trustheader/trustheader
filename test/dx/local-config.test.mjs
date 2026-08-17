/* global URL */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url));
const configRoot = join(repositoryRoot, 'scripts', 'dev', 'config');
const workerNames = ['app', 'ingest', 'processor', 'public'];

function readJsonc(worker) {
  const source = readFileSync(join(configRoot, `${worker}.jsonc`), 'utf8')
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/,\s*([}\]])/g, '$1');
  return JSON.parse(source);
}

describe('local Worker configuration', () => {
  it('declares the same local D1, R2, KV, and Queue resources for every Worker', () => {
    const configs = workerNames.map(readJsonc);

    for (const config of configs) {
      expect(config.main).toMatch(/^\.\.\/\.\.\/\.\.\/src\/workers\//);
      expect(config.d1_databases).toEqual([
        expect.objectContaining({
          binding: 'DB',
          database_name: 'dmarc-reporties-local',
        }),
      ]);
      expect(config.r2_buckets).toEqual([
        expect.objectContaining({
          binding: 'ARCHIVE',
          bucket_name: 'dmarc-reporties-archive-local',
        }),
      ]);
      expect(config.kv_namespaces).toEqual([
        expect.objectContaining({
          binding: 'CACHE',
          id: 'local-cache-namespace',
        }),
      ]);
      expect(config.queues.producers).toEqual([
        expect.objectContaining({
          binding: 'INGEST_QUEUE',
          queue: 'dmarc-reporties-ingest-local',
        }),
      ]);
      expect(JSON.stringify(config)).not.toMatch(/"remote"\s*:\s*true/);
      expect(JSON.stringify(config)).not.toMatch(
        /account_id|zone_id|database_id/i,
      );
    }

    expect(configs.map((config) => config.compatibility_date)).toEqual([
      '2026-08-17',
      '2026-08-17',
      '2026-08-17',
      '2026-08-17',
    ]);
  });
});
