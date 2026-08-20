import process from 'node:process';
import { URL } from 'node:url';

const requiredEnvironmentVariables = [
  'E2E_BASE_URL',
  'CF_ACCESS_CLIENT_ID',
  'CF_ACCESS_CLIENT_SECRET',
];

export function readHarnessEnvironment(environment = process.env) {
  const missing = requiredEnvironmentVariables.filter(
    (name) =>
      environment[name]?.trim().length === 0 || environment[name] === undefined,
  );

  if (missing.length > 0) {
    throw new Error(
      `Browser harness requires environment variables: ${missing.join(', ')}.`,
    );
  }

  const baseURLValue = requiredValue(environment.E2E_BASE_URL);
  const clientId = requiredValue(environment.CF_ACCESS_CLIENT_ID);
  const clientSecret = requiredValue(environment.CF_ACCESS_CLIENT_SECRET);

  let baseURL;
  try {
    baseURL = new URL(baseURLValue);
  } catch {
    throw new Error(
      'Browser harness requires E2E_BASE_URL to be an absolute HTTP(S) URL.',
    );
  }
  if (baseURL.protocol !== 'https:') {
    throw new Error('Browser harness requires E2E_BASE_URL to use HTTPS.');
  }

  return {
    baseURL: baseURL.href,
    accessHeaders: {
      'CF-Access-Client-Id': clientId,
      'CF-Access-Client-Secret': clientSecret,
    },
  };
}

/** @param {string | undefined} value */
function requiredValue(value) {
  if (value === undefined || value.trim().length === 0) {
    throw new Error('Browser harness environment is incomplete.');
  }
  return value;
}
