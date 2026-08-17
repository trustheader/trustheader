/* global URL, console, process */

import { mkdir } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url));
const configPath = path.join(
  repositoryRoot,
  'scripts',
  'dev',
  'config',
  'processor.jsonc',
);
const stateDirectory = path.join(repositoryRoot, '.wrangler', 'dx-state');
const seedPath = path.join(
  repositoryRoot,
  'test',
  'fixtures',
  'dx',
  'seed.sql',
);
const wranglerExecutable = path.join(
  repositoryRoot,
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'wrangler.cmd' : 'wrangler',
);

await mkdir(stateDirectory, { recursive: true });

function runWrangler(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(wranglerExecutable, args, {
      cwd: repositoryRoot,
      stdio: 'inherit',
      env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
    });

    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (signal !== null) {
        reject(new Error(`Wrangler stopped with ${signal}.`));
      } else if (code !== 0) {
        reject(new Error(`Wrangler exited with ${code ?? 1}.`));
      } else {
        resolve();
      }
    });
  });
}

const localArgs = [
  '--config',
  configPath,
  '--local',
  '--persist-to',
  stateDirectory,
];

try {
  await runWrangler([...localArgs, 'd1', 'migrations', 'apply', 'DB']);
  await runWrangler([
    ...localArgs,
    'd1',
    'execute',
    'DB',
    '--file',
    seedPath,
    '--yes',
  ]);
  console.log('Local D1 migrations and representative data are ready.');
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
