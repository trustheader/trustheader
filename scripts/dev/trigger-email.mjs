/* global URL, console, fetch, process */

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url));
const fixturePath = path.join(
  repositoryRoot,
  'test',
  'fixtures',
  'dx',
  'email-message.eml',
);
const port = Number(process.argv[2] ?? '8788');

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('The port must be an integer between 1 and 65535.');
}

const body = await readFile(fixturePath);
const endpoint = new URL(`http://127.0.0.1:${port}/cdn-cgi/local/email`);
endpoint.searchParams.set('from', 'sender@reporter.example.invalid');
endpoint.searchParams.set('to', 'ingest@reports.example.invalid');
const response = await fetch(endpoint, {
  method: 'POST',
  headers: {
    'content-length': String(body.byteLength),
    'content-type': 'message/rfc822',
  },
  body,
});
const responseText = await response.text();

console.log(`Email trigger returned ${response.status}: ${responseText}`);
if (!response.ok) {
  process.exitCode = 1;
}
