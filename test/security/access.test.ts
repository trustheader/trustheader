import {
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  SignJWT,
  type JSONWebKeySet,
  type JWTPayload,
} from 'jose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  accessConfigFromEnv,
  authenticateAccessRequest,
  type AccessKeyResolver,
  verifyAccessJwt,
} from '../../src/security/access';
import { handleAppRequest } from '../../src/workers/app';

const issuer = 'https://example-team.cloudflareaccess.com';
const audience =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const activeKeyId = 'active-key';
const interimAuthSecret = 'test-only-interim-auth-secret';

let activePrivateKey: CryptoKey;
let localKeyResolver: AccessKeyResolver;
const hasRuntimeTimingSafeEqual =
  typeof Reflect.get(crypto.subtle, 'timingSafeEqual') === 'function';

function bytes(source: BufferSource): Uint8Array {
  return ArrayBuffer.isView(source)
    ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength)
    : new Uint8Array(source);
}

beforeAll(() => {
  if (hasRuntimeTimingSafeEqual) {
    return;
  }

  Object.defineProperty(crypto.subtle, 'timingSafeEqual', {
    configurable: true,
    value: (left: BufferSource, right: BufferSource): boolean => {
      const leftBytes = bytes(left);
      const rightBytes = bytes(right);
      if (leftBytes.byteLength !== rightBytes.byteLength) {
        throw new TypeError('Buffers must have the same length');
      }

      let difference = 0;
      for (let index = 0; index < leftBytes.byteLength; index += 1) {
        difference |= (leftBytes[index] ?? 0) ^ (rightBytes[index] ?? 0);
      }
      return difference === 0;
    },
  });
});

afterAll(() => {
  if (!hasRuntimeTimingSafeEqual) {
    Reflect.deleteProperty(crypto.subtle, 'timingSafeEqual');
  }
});

beforeAll(async () => {
  const retired = await generateKeyPair('RS256', { extractable: true });
  const active = await generateKeyPair('RS256', { extractable: true });
  activePrivateKey = active.privateKey;

  const retiredJwk = await exportJWK(retired.publicKey);
  const activeJwk = await exportJWK(active.publicKey);
  const jwks: JSONWebKeySet = {
    keys: [
      { ...retiredJwk, alg: 'RS256', kid: 'retired-key', use: 'sig' },
      { ...activeJwk, alg: 'RS256', kid: activeKeyId, use: 'sig' },
    ],
  };
  localKeyResolver = createLocalJWKSet(jwks);
});

async function signAccessToken(
  overrides: JWTPayload = {},
  options: { kid?: string; omit?: 'exp' | 'nbf' } = {},
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const payload: JWTPayload = {
    aud: audience,
    iss: issuer,
    ...(options.omit === 'exp' ? {} : { exp: now + 300 }),
    ...(options.omit === 'nbf' ? {} : { nbf: now - 10 }),
    ...overrides,
  };

  return new SignJWT(payload)
    .setProtectedHeader({
      alg: 'RS256',
      ...(options.kid === undefined ? {} : { kid: options.kid }),
    })
    .sign(activePrivateKey);
}

describe('Access configuration', () => {
  it.each([
    {},
    { ACCESS_TEAM_DOMAIN: '', ACCESS_POLICY_AUD: audience },
    {
      ACCESS_TEAM_DOMAIN: 'https://access.example.invalid',
      ACCESS_POLICY_AUD: audience,
    },
    {
      ACCESS_TEAM_DOMAIN: issuer,
      ACCESS_POLICY_AUD: 'replace-at-deploy',
    },
    {
      ACCESS_TEAM_DOMAIN: issuer,
      ACCESS_POLICY_AUD: '0'.repeat(64),
    },
  ])(
    'rejects missing or placeholder configuration before fetching',
    async (env) => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      const verifyToken = vi.fn(() => Promise.resolve({}));
      const response = await handleAppRequest(
        new Request('https://dashboard.example.invalid/api/health', {
          headers: { 'cf-access-jwt-assertion': 'not-a-jwt' },
        }),
        env,
        { verifyToken },
      );

      expect(response.status).toBe(500);
      await expect(response.text()).resolves.toBe(
        'Internal configuration error',
      );
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(verifyToken).not.toHaveBeenCalled();
      fetchSpy.mockRestore();
    },
  );

  it('derives the immutable team JWKS endpoint', () => {
    expect(
      accessConfigFromEnv({
        ACCESS_TEAM_DOMAIN: issuer,
        ACCESS_POLICY_AUD: audience,
      }),
    ).toMatchObject({
      issuer,
      audience,
      jwksUrl: new URL(`${issuer}/cdn-cgi/access/certs`),
    });
  });
});

describe('Access JWT verification', () => {
  it('selects the active key by kid and accepts a valid token', async () => {
    const token = await signAccessToken({}, { kid: activeKeyId });

    await expect(
      verifyAccessJwt(
        token,
        accessConfigFromEnv({
          ACCESS_TEAM_DOMAIN: issuer,
          ACCESS_POLICY_AUD: audience,
        }),
        localKeyResolver,
      ),
    ).resolves.toMatchObject({ iss: issuer, aud: audience });
  });

  it.each([
    ['aud', { aud: 'wrong-audience' }, undefined],
    ['iss', { iss: 'https://wrong-team.cloudflareaccess.com' }, undefined],
    ['exp', { exp: 1 }, undefined],
    ['nbf', { nbf: Math.floor(Date.now() / 1000) + 300 }, undefined],
    ['required exp', {}, 'exp'],
    ['required nbf', {}, 'nbf'],
  ] as const)('rejects an invalid %s claim', async (_name, overrides, omit) => {
    const token = await signAccessToken(overrides, {
      kid: activeKeyId,
      ...(omit === undefined ? {} : { omit }),
    });

    await expect(
      verifyAccessJwt(
        token,
        accessConfigFromEnv({
          ACCESS_TEAM_DOMAIN: issuer,
          ACCESS_POLICY_AUD: audience,
        }),
        localKeyResolver,
      ),
    ).rejects.toThrow();
  });

  it('requires a kid before attempting key resolution', async () => {
    const token = await signAccessToken();
    const resolver = vi.fn(localKeyResolver);

    await expect(
      verifyAccessJwt(
        token,
        accessConfigFromEnv({
          ACCESS_TEAM_DOMAIN: issuer,
          ACCESS_POLICY_AUD: audience,
        }),
        resolver,
      ),
    ).rejects.toThrow();
    expect(resolver).not.toHaveBeenCalled();
  });

  it('does not fall back to an unrelated key when kid is unknown', async () => {
    const token = await signAccessToken({}, { kid: 'unknown-key' });

    await expect(
      verifyAccessJwt(
        token,
        accessConfigFromEnv({
          ACCESS_TEAM_DOMAIN: issuer,
          ACCESS_POLICY_AUD: audience,
        }),
        localKeyResolver,
      ),
    ).rejects.toThrow();
  });
});

describe('Interim bearer authentication', () => {
  it('accepts one or more spaces between the bearer scheme and credential', async () => {
    const verifyToken = vi.fn(() => Promise.reject(new Error('unexpected')));
    const response = await handleAppRequest(
      new Request('https://dashboard.example.invalid/api/health', {
        headers: { authorization: `Bearer  ${interimAuthSecret}` },
      }),
      { INTERIM_AUTH_SECRET: interimAuthSecret },
      { verifyToken },
    );

    expect(response.status).toBe(200);
    expect(verifyToken).not.toHaveBeenCalled();
  });

  it.each([
    ['/api/health', 200],
    ['/source', 200],
    ['/not-found', 404],
  ])(
    'accepts a valid bearer before routing %s',
    async (pathname, expectedStatus) => {
      const verifyToken = vi.fn(() => Promise.reject(new Error('unexpected')));
      const response = await handleAppRequest(
        new Request(`https://dashboard.example.invalid${pathname}`, {
          headers: { authorization: `Bearer ${interimAuthSecret}` },
        }),
        { INTERIM_AUTH_SECRET: interimAuthSecret },
        { verifyToken },
      );

      expect(response.status).toBe(expectedStatus);
      expect(await response.text()).not.toContain(interimAuthSecret);
      expect(verifyToken).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['absent bearer', undefined, interimAuthSecret],
    ['empty bearer', 'Bearer ', interimAuthSecret],
    ['malformed scheme', `Basic ${interimAuthSecret}`, interimAuthSecret],
    [
      'malformed bearer',
      `Bearer ${interimAuthSecret} trailing`,
      interimAuthSecret,
    ],
    ['wrong bearer', 'Bearer wrong-test-token', interimAuthSecret],
    ['empty secret', `Bearer ${interimAuthSecret}`, ''],
    ['unbound secret', `Bearer ${interimAuthSecret}`, undefined],
  ])(
    'rejects %s without an Access JWT',
    async (_name, authorization, secret) => {
      const headers = new Headers();
      if (authorization !== undefined) {
        headers.set('authorization', authorization);
      }

      const response = await handleAppRequest(
        new Request('https://dashboard.example.invalid/api/health', {
          headers,
        }),
        {
          ACCESS_TEAM_DOMAIN: issuer,
          ACCESS_POLICY_AUD: audience,
          ...(secret === undefined ? {} : { INTERIM_AUTH_SECRET: secret }),
        },
      );

      expect(response.status).toBe(401);
      const body = await response.text();
      expect(body).toBe('Access denied');
      expect(body).not.toContain(interimAuthSecret);
    },
  );

  it('falls through to the existing JWT verifier for a wrong bearer', async () => {
    const jwtPayload = { aud: audience, iss: issuer };
    const verifyToken = vi.fn(() => Promise.resolve(jwtPayload));

    await expect(
      authenticateAccessRequest(
        new Request('https://dashboard.example.invalid/api/health', {
          headers: {
            authorization: 'Bearer wrong-test-token',
            'cf-access-jwt-assertion': 'signed-access-token',
          },
        }),
        {
          ACCESS_TEAM_DOMAIN: issuer,
          ACCESS_POLICY_AUD: audience,
          INTERIM_AUTH_SECRET: interimAuthSecret,
        },
        { verifyToken },
      ),
    ).resolves.toBe(jwtPayload);
    expect(verifyToken).toHaveBeenCalledOnce();
  });
});
