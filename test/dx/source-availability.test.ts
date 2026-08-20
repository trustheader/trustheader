import { describe, expect, it } from 'vitest';

import {
  SOURCE_AVAILABILITY_NOTICE,
  SOURCE_AVAILABILITY_PATH,
  isSourceAvailabilityPath,
  sourceAvailabilityResponse,
} from '../../src/legal/source-availability';
import { handleAppRequest } from '../../src/workers/app';

describe('source availability surface', () => {
  it('matches only the stable notice path and its trailing slash', () => {
    expect(isSourceAvailabilityPath(SOURCE_AVAILABILITY_PATH)).toBe(true);
    expect(isSourceAvailabilityPath(`${SOURCE_AVAILABILITY_PATH}/`)).toBe(true);
    expect(isSourceAvailabilityPath('/api/source')).toBe(false);
    expect(isSourceAvailabilityPath('/source/archive')).toBe(false);
  });

  it('returns a cacheable plain-text AGPL notice', async () => {
    const response = sourceAvailabilityResponse();

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe(
      'text/plain; charset=utf-8',
    );
    expect(response.headers.get('cache-control')).toBe('public, max-age=300');
    await expect(response.text()).resolves.toBe(
      `${SOURCE_AVAILABILITY_NOTICE}\n`,
    );
    expect(SOURCE_AVAILABILITY_NOTICE).toContain('docs/data-sources/README.md');
  });

  it('serves the notice from the authenticated application Worker', async () => {
    const issuer = 'https://example-team.cloudflareaccess.com';
    const audience =
      '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const response = await handleAppRequest(
      new Request('https://dashboard.example.invalid/source', {
        headers: { 'cf-access-jwt-assertion': 'verified-by-test-double' },
      }),
      { ACCESS_TEAM_DOMAIN: issuer, ACCESS_POLICY_AUD: audience },
      {
        verifyToken: () =>
          Promise.resolve({
            aud: audience,
            iss: issuer,
            exp: Math.floor(Date.now() / 1000) + 60,
            nbf: Math.floor(Date.now() / 1000) - 60,
          }),
      },
    );

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toContain(
      'GNU Affero General Public License',
    );
  });
});
