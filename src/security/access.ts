import {
  type CryptoKey,
  createRemoteJWKSet,
  type JWTPayload,
  type JWTVerifyGetKey,
  jwtVerify,
} from "jose";

import {
  type AccessRoleEnvironment,
  accessAuthorizationFromPayload,
  attachAccessAuthorization,
  resolveAccessAuthorization,
  roleResolutionEnvironment,
} from "./roles";

export const accessJwtHeader = "cf-access-jwt-assertion";

export type SecretStoreBinding = Pick<SecretsStoreSecret, "get">;

export interface AccessEnvironment extends AccessRoleEnvironment {
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_POLICY_AUD?: string;
  ACCESS_TEAM_DOMAIN_STORE?: SecretStoreBinding;
  ACCESS_POLICY_AUD_STORE?: SecretStoreBinding;
  ACCESS_ADMIN_IDENTITIES_STORE?: SecretStoreBinding;
}

export interface ResolvedAccessEnvironment extends AccessRoleEnvironment {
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

export type SecretSource = "store" | "direct";
export type AccessConfigurationFailure = "missing" | "unreadable" | "malformed";

export class AccessConfigurationError extends Error {
  readonly secretName: string;
  readonly secretSource: SecretSource;
  readonly failure: AccessConfigurationFailure;

  constructor(secretName: string, secretSource: SecretSource, failure: AccessConfigurationFailure) {
    super("Access configuration is missing or invalid");
    this.name = "AccessConfigurationError";
    this.secretName = secretName;
    this.secretSource = secretSource;
    this.failure = failure;
  }
}

export class AccessTokenMissingError extends Error {
  constructor() {
    super("Access token is missing");
    this.name = "AccessTokenMissingError";
  }
}

export class AccessTokenInvalidError extends Error {
  constructor() {
    super("Access token is invalid");
    this.name = "AccessTokenInvalidError";
  }
}

const placeholderPattern = /(?:example\.invalid|replace(?:-at-deploy)?|placeholder|<[^>]+>)/i;
const audiencePattern = /^[A-Za-z0-9_-]{32,128}$/;
const allZeroAudiencePattern = /^0+$/;

export interface SecretResolutionOptions {
  readonly secretName: string;
  readonly required?: boolean;
  readonly validate?: (value: string, source: SecretSource) => boolean;
}

export async function resolveStoreFirstSecret(
  storeBinding: SecretStoreBinding | undefined,
  directBinding: string | undefined,
  options?: SecretResolutionOptions,
): Promise<string | undefined> {
  if (storeBinding !== undefined) {
    let value: string;
    try {
      value = await storeBinding.get();
    } catch {
      if (options === undefined) throw new Error("Secrets Store binding is unreadable");
      throw new AccessConfigurationError(options.secretName, "store", "unreadable");
    }
    if (options?.validate !== undefined && !options.validate(value, "store")) {
      throw new AccessConfigurationError(options.secretName, "store", "malformed");
    }
    return value;
  }

  if (directBinding === undefined) {
    if (options?.required === true) {
      throw new AccessConfigurationError(options.secretName, "direct", "missing");
    }
    return undefined;
  }
  if (options?.validate !== undefined && !options.validate(directBinding, "direct")) {
    throw new AccessConfigurationError(options.secretName, "direct", "malformed");
  }
  return directBinding;
}

export async function resolveAccessEnvironment(
  env: AccessEnvironment,
): Promise<ResolvedAccessEnvironment> {
  const [teamDomain, audience, adminIdentities] = await Promise.all([
    resolveStoreFirstSecret(env.ACCESS_TEAM_DOMAIN_STORE, env.ACCESS_TEAM_DOMAIN, {
      secretName: "ACCESS_TEAM_DOMAIN",
      required: true,
      validate: isValidTeamDomain,
    }),
    resolveStoreFirstSecret(env.ACCESS_POLICY_AUD_STORE, env.ACCESS_POLICY_AUD, {
      secretName: "ACCESS_POLICY_AUD",
      required: true,
      validate: isValidAudience,
    }),
    resolveStoreFirstSecret(env.ACCESS_ADMIN_IDENTITIES_STORE, env.ACCESS_ADMIN_IDENTITIES, {
      secretName: "ACCESS_ADMIN_IDENTITIES",
      // Preserve the historical empty direct binding as bootstrap-open. A
      // configured Store alias, however, is authoritative and must contain
      // a usable value rather than silently falling through to direct state.
      validate: (value, source) => source === "direct" || value.trim() !== "",
    }),
  ]);
  // Both resolutions are required above. Keep this defensive narrowing local
  // so the generic optional-secret resolver retains its precise return type.
  if (teamDomain === undefined) {
    throw new AccessConfigurationError("ACCESS_TEAM_DOMAIN", "direct", "missing");
  }
  if (audience === undefined) {
    throw new AccessConfigurationError("ACCESS_POLICY_AUD", "direct", "missing");
  }
  return {
    ACCESS_TEAM_DOMAIN: teamDomain,
    ACCESS_POLICY_AUD: audience,
    ...(adminIdentities === undefined ? {} : { ACCESS_ADMIN_IDENTITIES: adminIdentities }),
    ...(env.DB === undefined ? {} : { DB: env.DB }),
    ...(env.DEFAULT_TENANT_ID === undefined ? {} : { DEFAULT_TENANT_ID: env.DEFAULT_TENANT_ID }),
  };
}

export function accessConfigFromEnv(env: ResolvedAccessEnvironment): AccessConfig {
  const rawTeamDomain = env.ACCESS_TEAM_DOMAIN;
  if (rawTeamDomain === undefined) {
    throw new AccessConfigurationError("ACCESS_TEAM_DOMAIN", "direct", "missing");
  }
  if (!isValidTeamDomain(rawTeamDomain)) {
    throw new AccessConfigurationError("ACCESS_TEAM_DOMAIN", "direct", "malformed");
  }
  const rawAudience = env.ACCESS_POLICY_AUD;
  if (rawAudience === undefined) {
    throw new AccessConfigurationError("ACCESS_POLICY_AUD", "direct", "missing");
  }
  if (!isValidAudience(rawAudience)) {
    throw new AccessConfigurationError("ACCESS_POLICY_AUD", "direct", "malformed");
  }

  const teamDomain = rawTeamDomain.trim();
  const audience = rawAudience.trim();
  const teamUrl = new URL(teamDomain);

  const issuer = teamUrl.origin;
  return {
    issuer,
    audience,
    jwksUrl: new URL("/cdn-cgi/access/certs", issuer),
  };
}

function isValidAudience(value: string): boolean {
  const audience = value.trim();
  return (
    audience !== "" &&
    !placeholderPattern.test(audience) &&
    audiencePattern.test(audience) &&
    !allZeroAudiencePattern.test(audience)
  );
}

function isValidTeamDomain(value: string): boolean {
  const teamDomain = value.trim();
  if (
    teamDomain === "" ||
    placeholderPattern.test(teamDomain) ||
    !teamDomain.toLowerCase().startsWith("https://")
  ) {
    return false;
  }
  try {
    const teamUrl = new URL(teamDomain);
    return (
      teamUrl.protocol === "https:" &&
      teamUrl.username === "" &&
      teamUrl.password === "" &&
      teamUrl.search === "" &&
      teamUrl.hash === "" &&
      (teamUrl.pathname === "/" || teamUrl.pathname === "") &&
      teamUrl.hostname.endsWith(".cloudflareaccess.com")
    );
  } catch {
    return false;
  }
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
    if (typeof protectedHeader.kid !== "string" || protectedHeader.kid.length === 0) {
      throw new AccessTokenInvalidError();
    }

    return keyResolver(protectedHeader, flattenedJwt);
  };

  const { payload } = await jwtVerify(token, resolveKeyById, {
    algorithms: ["RS256"],
    audience: config.audience,
    issuer: config.issuer,
    // nbf is validated whenever it is present, but its presence is not
    // required: a service token JWT carries type, aud, exp, iss, common_name,
    // iat and an empty sub, and no nbf at all. Requiring it would reject every
    // non-identity caller while adding nothing over exp.
    requiredClaims: ["aud", "iss", "exp"],
  });
  return payload;
}

const verifiedAccessSymbol = Symbol("verified-access-identity");

interface VerifiedAccessEntry {
  readonly request: Request;
  readonly identity: JWTPayload;
}

type InternalAccessVerificationOptions = AccessVerificationOptions & {
  readonly [verifiedAccessSymbol]?: VerifiedAccessEntry;
};

/**
 * Attach a request-scoped verified identity to verification options so
 * downstream route and module handlers reuse the single JWT and role lookup
 * performed at the worker boundary.
 */
export function withVerifiedAccessIdentity(
  options: AccessVerificationOptions,
  request: Request,
  identity: JWTPayload,
): AccessVerificationOptions {
  const wrapped: InternalAccessVerificationOptions = { ...options };
  Object.defineProperty(wrapped, verifiedAccessSymbol, {
    configurable: false,
    enumerable: false,
    value: Object.freeze({ request, identity }),
    writable: false,
  });
  return wrapped;
}

function requiresGetRoleResolution(pathname: string): boolean {
  return (
    pathname.startsWith("/api/v1/roles") ||
    pathname === "/api/v1/relay" ||
    pathname === "/api/v1/inbound/capture-window" ||
    pathname === "/api/v1/inbound/capture-disposition" ||
    pathname === "/api/v1/inbound/setup" ||
    pathname === "/api/v1/audit" ||
    pathname === "/api/v1/report-surface" ||
    pathname === "/api/v1/failure-reports" ||
    pathname.startsWith("/api/v1/failure-reports/") ||
    /^\/api\/v1\/reports\/[^/]+\/(?:raw|evidence)$/u.test(pathname)
  );
}

export async function authenticateAccessRequest(
  request: Request,
  env: AccessEnvironment,
  options: AccessVerificationOptions = {},
): Promise<JWTPayload> {
  const cached = (options as InternalAccessVerificationOptions)[verifiedAccessSymbol];
  if (cached !== undefined && cached.request === request) {
    return cached.identity;
  }

  const resolvedEnvironment = await resolveAccessEnvironment(env);
  const config = accessConfigFromEnv(resolvedEnvironment);
  const token = request.headers.get(accessJwtHeader);
  if (token === null || token.trim() === "") {
    throw new AccessTokenMissingError();
  }

  const verifier = options.verifyToken ?? verifyAccessJwt;
  const payload = await verifier(token, config, options.keyResolver);
  if (accessAuthorizationFromPayload(payload) !== null) {
    return payload;
  }
  const roleEnvironment = roleResolutionEnvironment(resolvedEnvironment);
  const pathname = new URL(request.url).pathname;
  if (
    roleEnvironment === null ||
    (request.method === "GET" && !requiresGetRoleResolution(pathname))
  ) {
    return payload;
  }
  return attachAccessAuthorization(
    payload,
    await resolveAccessAuthorization(payload, roleEnvironment),
  );
}
