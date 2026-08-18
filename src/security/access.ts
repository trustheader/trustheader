import {
  createRemoteJWKSet,
  jwtVerify,
  type CryptoKey,
  type JWTPayload,
  type JWTVerifyGetKey,
} from 'jose';

export const accessJwtHeader = 'cf-access-jwt-assertion';

export interface AccessEnvironment {
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_POLICY_AUD?: string;
  INTERIM_AUTH_SECRET?: string;
}

export interface AccessConfig {
  issuer: string;
  audience: string;
  jwksUrl: URL;
}

export type AccessKeyResolver = JWTVerifyGetKey<CryptoKey>;

export type AccessTokenVerifier = (
  token: string,
  config: AccessConfig,
  keyResolver?: AccessKeyResolver,
) => Promise<JWTPayload>;

export interface AccessVerificationOptions {
  keyResolver?: AccessKeyResolver;
  verifyToken?: AccessTokenVerifier;
}

export class AccessConfigurationError extends Error {
  constructor() {
    super('Access configuration is missing or invalid');
    this.name = 'AccessConfigurationError';
  }
}

export class AccessTokenMissingError extends Error {
  constructor() {
    super('Access token is missing');
    this.name = 'AccessTokenMissingError';
  }
}

export class AccessTokenInvalidError extends Error {
  constructor() {
    super('Access token is invalid');
    this.name = 'AccessTokenInvalidError';
  }
}

const placeholderPattern =
  /(?:example\.invalid|replace(?:-at-deploy)?|placeholder|<[^>]+>)/i;
const audiencePattern = /^[A-Za-z0-9_-]{32,128}$/;
const allZeroAudiencePattern = /^0+$/;
const bearerAuthorizationPattern = /^Bearer +([^\s]+)$/i;
const textEncoder = new TextEncoder();

function invalidConfiguration(): never {
  throw new AccessConfigurationError();
}

async function validInterimBearer(
  request: Request,
  secret: string | undefined,
): Promise<boolean> {
  if (!secret) {
    return false;
  }

  const authorization = request.headers.get('authorization');
  const bearer =
    authorization === null
      ? undefined
      : bearerAuthorizationPattern.exec(authorization)?.[1];
  if (bearer === undefined) {
    return false;
  }

  const [bearerDigest, secretDigest] = await Promise.all([
    crypto.subtle.digest('SHA-256', textEncoder.encode(bearer)),
    crypto.subtle.digest('SHA-256', textEncoder.encode(secret)),
  ]);
  return crypto.subtle.timingSafeEqual(bearerDigest, secretDigest);
}

export function accessConfigFromEnv(env: AccessEnvironment): AccessConfig {
  const teamDomain = env.ACCESS_TEAM_DOMAIN?.trim();
  const audience = env.ACCESS_POLICY_AUD?.trim();

  if (
    teamDomain === undefined ||
    teamDomain === '' ||
    audience === undefined ||
    audience === '' ||
    placeholderPattern.test(teamDomain) ||
    placeholderPattern.test(audience) ||
    !audiencePattern.test(audience) ||
    allZeroAudiencePattern.test(audience)
  ) {
    return invalidConfiguration();
  }

  let teamUrl: URL;
  try {
    teamUrl = new URL(teamDomain);
  } catch {
    return invalidConfiguration();
  }

  if (
    teamUrl.protocol !== 'https:' ||
    teamUrl.username !== '' ||
    teamUrl.password !== '' ||
    teamUrl.search !== '' ||
    teamUrl.hash !== '' ||
    (teamUrl.pathname !== '/' && teamUrl.pathname !== '') ||
    !teamUrl.hostname.endsWith('.cloudflareaccess.com')
  ) {
    return invalidConfiguration();
  }

  const issuer = teamUrl.origin;
  return {
    issuer,
    audience,
    jwksUrl: new URL('/cdn-cgi/access/certs', issuer),
  };
}

// This cache contains only immutable public key material managed by jose. It never
// stores request, user, token, response, or tenant state.
const remoteKeyResolvers = new Map<string, AccessKeyResolver>();

function remoteKeyResolver(config: AccessConfig): AccessKeyResolver {
  const cacheKey = config.jwksUrl.href;
  const cached = remoteKeyResolvers.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }

  const resolver = createRemoteJWKSet(config.jwksUrl);
  remoteKeyResolvers.set(cacheKey, resolver);
  return resolver;
}

export async function verifyAccessJwt(
  token: string,
  config: AccessConfig,
  keyResolver: AccessKeyResolver = remoteKeyResolver(config),
): Promise<JWTPayload> {
  const resolveKeyById: AccessKeyResolver = (protectedHeader, flattenedJwt) => {
    if (
      typeof protectedHeader.kid !== 'string' ||
      protectedHeader.kid.length === 0
    ) {
      throw new AccessTokenInvalidError();
    }

    return keyResolver(protectedHeader, flattenedJwt);
  };

  const { payload } = await jwtVerify(token, resolveKeyById, {
    algorithms: ['RS256'],
    audience: config.audience,
    issuer: config.issuer,
    requiredClaims: ['aud', 'iss', 'exp', 'nbf'],
  });
  return payload;
}

export async function authenticateAccessRequest(
  request: Request,
  env: AccessEnvironment,
  options: AccessVerificationOptions = {},
): Promise<JWTPayload> {
  if (await validInterimBearer(request, env.INTERIM_AUTH_SECRET)) {
    return {};
  }

  const config = accessConfigFromEnv(env);
  const token = request.headers.get(accessJwtHeader);
  if (token === null || token.trim() === '') {
    throw new AccessTokenMissingError();
  }

  const verifier = options.verifyToken ?? verifyAccessJwt;
  return verifier(token, config, options.keyResolver);
}
