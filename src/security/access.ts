import {
  createRemoteJWKSet,
  jwtVerify,
  type CryptoKey,
  type JWTPayload,
  type JWTVerifyGetKey,
} from 'jose';

export const accessJwtHeader = 'cf-access-jwt-assertion';

export type SecretStoreBinding = Pick<SecretsStoreSecret, 'get'>;

export interface AccessEnvironment {
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_POLICY_AUD?: string;
  ACCESS_TEAM_DOMAIN_STORE?: SecretStoreBinding;
  ACCESS_POLICY_AUD_STORE?: SecretStoreBinding;
}

export interface ResolvedAccessEnvironment {
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_POLICY_AUD?: string;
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

function invalidConfiguration(): never {
  throw new AccessConfigurationError();
}

export async function resolveStoreFirstSecret(
  storeBinding: SecretStoreBinding | undefined,
  directBinding: string | undefined,
): Promise<string | undefined> {
  if (storeBinding === undefined) return directBinding;
  return storeBinding.get();
}

export async function resolveAccessEnvironment(
  env: AccessEnvironment,
): Promise<ResolvedAccessEnvironment> {
  try {
    const [teamDomain, audience] = await Promise.all([
      resolveStoreFirstSecret(
        env.ACCESS_TEAM_DOMAIN_STORE,
        env.ACCESS_TEAM_DOMAIN,
      ),
      resolveStoreFirstSecret(
        env.ACCESS_POLICY_AUD_STORE,
        env.ACCESS_POLICY_AUD,
      ),
    ]);
    return {
      ...(teamDomain === undefined ? {} : { ACCESS_TEAM_DOMAIN: teamDomain }),
      ...(audience === undefined ? {} : { ACCESS_POLICY_AUD: audience }),
    };
  } catch {
    // A configured Store binding that cannot be read is an authentication
    // configuration failure. Falling back here would hide a broken binding
    // and make the migration's live proof meaningless.
    return invalidConfiguration();
  }
}

export function accessConfigFromEnv(
  env: ResolvedAccessEnvironment,
): AccessConfig {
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
    // nbf is validated whenever it is present, but its presence is not
    // required: a service token JWT carries type, aud, exp, iss, common_name,
    // iat and an empty sub, and no nbf at all. Requiring it would reject every
    // non-identity caller while adding nothing over exp.
    requiredClaims: ['aud', 'iss', 'exp'],
  });
  return payload;
}

export async function authenticateAccessRequest(
  request: Request,
  env: AccessEnvironment,
  options: AccessVerificationOptions = {},
): Promise<JWTPayload> {
  const config = accessConfigFromEnv(await resolveAccessEnvironment(env));
  const token = request.headers.get(accessJwtHeader);
  if (token === null || token.trim() === '') {
    throw new AccessTokenMissingError();
  }

  const verifier = options.verifyToken ?? verifyAccessJwt;
  return verifier(token, config, options.keyResolver);
}
