import { describe, expect, it } from 'vitest';

import { createLocalAccessTokenVerifier } from '../../scripts/dev/local-app';
import { AccessTokenInvalidError } from '../../src/security/access';

const accessConfig = {
  issuer: 'https://local.cloudflareaccess.com',
  audience: 'a'.repeat(64),
  jwksUrl: new URL('https://local.cloudflareaccess.com/cdn-cgi/access/certs'),
};

describe('local app authentication seam', () => {
  it('accepts the explicit synthetic assertion configured for the local run', async () => {
    const verify = createLocalAccessTokenVerifier('synthetic-local-assertion');

    await expect(
      verify('synthetic-local-assertion', accessConfig),
    ).resolves.toMatchObject({
      aud: accessConfig.audience,
      iss: accessConfig.issuer,
    });
  });

  it('rejects any assertion other than the explicit local value', async () => {
    const verify = createLocalAccessTokenVerifier('synthetic-local-assertion');

    await expect(verify('wrong-assertion', accessConfig)).rejects.toThrow(
      'Access token is invalid',
    );
  });

  it('rejects a missing configured assertion as an invalid access token', () => {
    expect(() => createLocalAccessTokenVerifier(undefined)).toThrow(
      AccessTokenInvalidError,
    );
  });

  it('rejects a blank configured assertion as an invalid access token', () => {
    expect(() => createLocalAccessTokenVerifier('   ')).toThrow(
      AccessTokenInvalidError,
    );
  });
});
