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
const defaultOidcJwtHeader = "authorization";

const cloudflareAccessAlgorithms = ["RS256"] as const;
const genericOidcAlgorithms = [
  "RS256",
  "RS384",
  "RS512",
  "PS256",
  "PS384",
  "PS512",
  "ES256",
  "ES384",
  "ES512",
  "EdDSA",
] as const;

type AuthProviderMode = "cloudflare-access" | "oidc";

export type SecretStoreBinding = Pick<SecretsStoreSecret, "get">;

export interface AccessEnvironment extends AccessRoleEnvironment {
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_POLICY_AUD?: string;
  ACCESS_TEAM_DOMAIN_STORE?: SecretStoreBinding;
  ACCESS_POLICY_AUD_STORE?: SecretStoreBinding;
  ACCESS_ADMIN_IDENTITIES_STORE?: SecretStoreBinding;
  OIDC_ISSUER?: string;
  OIDC_AUDIENCE?: string;
  OIDC_JWKS_URI?: string;
  OIDC_JWT_HEADER?: string;
}

export interface ResolvedAccessEnvironment extends AccessRoleEnvironment {
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_POLICY_AUD?: string;
  OIDC_ISSUER?: string;
  OIDC_AUDIENCE?: string;
  OIDC_JWKS_URI?: string;
  OIDC_JWT_HEADER?: string;
}

export interface AccessConfig {
  provider?: AuthProviderMode;
  issuer: string;
  audience: string;
  jwksUrl: URL;
  jwtHeader?: string;
  algorithms?: readonly string[];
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
const httpHeaderNamePattern = /^[A-Za-z][A-Za-z0-9-]*$/u;
const forbiddenOidcJwtHeaders = new Set([
  "cookie",
  "host",
  "origin",
  "referer",
  "content-type",
  "content-length",
  "transfer-encoding",
  "connection",
]);

function containsControlOrWhitespace(value: string): boolean {
  if (/\s/u.test(value)) return true;
  return [...value].some((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint < 32 || codePoint === 127;
  });
}

function hasAccessConfiguration(env: AccessEnvironment): boolean {
  return (
    env.ACCESS_TEAM_DOMAIN !== undefined ||
    env.ACCESS_POLICY_AUD !== undefined ||
    env.ACCESS_TEAM_DOMAIN_STORE !== undefined ||
    env.ACCESS_POLICY_AUD_STORE !== undefined
  );
}

function firstDefinedOidcVariable(
  env: Pick<
    AccessEnvironment,
    "OIDC_ISSUER" | "OIDC_AUDIENCE" | "OIDC_JWKS_URI" | "OIDC_JWT_HEADER"
  >,
): "OIDC_ISSUER" | "OIDC_AUDIENCE" | "OIDC_JWKS_URI" | "OIDC_JWT_HEADER" | null {
  if (env.OIDC_ISSUER !== undefined) return "OIDC_ISSUER";
  if (env.OIDC_AUDIENCE !== undefined) return "OIDC_AUDIENCE";
  if (env.OIDC_JWKS_URI !== undefined) return "OIDC_JWKS_URI";
  if (env.OIDC_JWT_HEADER !== undefined) return "OIDC_JWT_HEADER";
  return null;
}

function resolveRequiredDirect(
  name: string,
  value: string | undefined,
  validate: (candidate: string) => boolean,
): string {
  if (value === undefined) {
    throw new AccessConfigurationError(name, "direct", "missing");
  }
  if (!validate(value)) {
    throw new AccessConfigurationError(name, "direct", "malformed");
  }
  return value.trim();
}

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
  const firstOidc = firstDefinedOidcVariable(env);
  const hasAccess = hasAccessConfiguration(env);
  if (hasAccess && firstOidc !== null) {
    throw new AccessConfigurationError(firstOidc, "direct", "malformed");
  }

  if (firstOidc !== null) {
    const issuer = resolveRequiredDirect("OIDC_ISSUER", env.OIDC_ISSUER, isValidOidcIssuer);
    const audience = resolveRequiredDirect("OIDC_AUDIENCE", env.OIDC_AUDIENCE, isValidOidcAudience);
    const jwksUri = resolveRequiredDirect("OIDC_JWKS_URI", env.OIDC_JWKS_URI, isValidOidcJwksUri);
    const jwtHeader =
      env.OIDC_JWT_HEADER === undefined
        ? undefined
        : resolveRequiredDirect(
            "OIDC_JWT_HEADER",
            env.OIDC_JWT_HEADER,
            isValidOidcJwtHeader,
          ).toLowerCase();
    const adminIdentities = await resolveStoreFirstSecret(
      env.ACCESS_ADMIN_IDENTITIES_STORE,
      env.ACCESS_ADMIN_IDENTITIES,
      {
        secretName: "ACCESS_ADMIN_IDENTITIES",
        validate: (value, source) => source === "direct" || value.trim() !== "",
      },
    );
    return {
      OIDC_ISSUER: issuer,
      OIDC_AUDIENCE: audience,
      OIDC_JWKS_URI: jwksUri,
      ...(jwtHeader === undefined ? {} : { OIDC_JWT_HEADER: jwtHeader }),
      ...(adminIdentities === undefined ? {} : { ACCESS_ADMIN_IDENTITIES: adminIdentities }),
      ...(env.DB === undefined ? {} : { DB: env.DB }),
      ...(env.DEFAULT_TENANT_ID === undefined ? {} : { DEFAULT_TENANT_ID: env.DEFAULT_TENANT_ID }),
    };
  }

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
  const firstOidc = firstDefinedOidcVariable(env);
  const hasAccess = hasAccessConfiguration(env);
  if (hasAccess && firstOidc !== null) {
    throw new AccessConfigurationError(firstOidc, "direct", "malformed");
  }

  if (firstOidc !== null) {
    const issuer = resolveRequiredDirect("OIDC_ISSUER", env.OIDC_ISSUER, isValidOidcIssuer);
    const audience = resolveRequiredDirect("OIDC_AUDIENCE", env.OIDC_AUDIENCE, isValidOidcAudience);
    const jwksUri = resolveRequiredDirect("OIDC_JWKS_URI", env.OIDC_JWKS_URI, isValidOidcJwksUri);
    const jwtHeader =
      env.OIDC_JWT_HEADER === undefined
        ? defaultOidcJwtHeader
        : resolveRequiredDirect(
            "OIDC_JWT_HEADER",
            env.OIDC_JWT_HEADER,
            isValidOidcJwtHeader,
          ).toLowerCase();
    return {
      provider: "oidc",
      issuer,
      audience,
      jwksUrl: new URL(jwksUri),
      jwtHeader,
      algorithms: genericOidcAlgorithms,
    };
  }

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
    provider: "cloudflare-access",
    issuer,
    audience,
    jwksUrl: new URL("/cdn-cgi/access/certs", issuer),
    jwtHeader: accessJwtHeader,
    algorithms: cloudflareAccessAlgorithms,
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

function isValidOidcIssuer(value: string): boolean {
  const issuer = value.trim();
  if (
    issuer === "" ||
    placeholderPattern.test(issuer) ||
    !issuer.startsWith("https://") ||
    issuer.includes("?") ||
    issuer.includes("#") ||
    containsControlOrWhitespace(issuer)
  ) {
    return false;
  }
  try {
    const issuerUrl = new URL(issuer);
    return (
      issuerUrl.protocol === "https:" &&
      issuerUrl.hostname !== "" &&
      issuerUrl.username === "" &&
      issuerUrl.password === "" &&
      issuerUrl.search === "" &&
      issuerUrl.hash === ""
    );
  } catch {
    return false;
  }
}

function isValidOidcAudience(value: string): boolean {
  const audience = value.trim();
  return (
    audience !== "" &&
    audience.length <= 512 &&
    !placeholderPattern.test(audience) &&
    !allZeroAudiencePattern.test(audience) &&
    !containsControlOrWhitespace(audience)
  );
}

function isValidOidcJwksUri(value: string): boolean {
  const jwksUri = value.trim();
  if (
    jwksUri === "" ||
    placeholderPattern.test(jwksUri) ||
    !jwksUri.startsWith("https://") ||
    jwksUri.includes("#") ||
    containsControlOrWhitespace(jwksUri)
  ) {
    return false;
  }
  try {
    const jwksUrl = new URL(jwksUri);
    return (
      jwksUrl.protocol === "https:" &&
      jwksUrl.hostname !== "" &&
      jwksUrl.username === "" &&
      jwksUrl.password === "" &&
      jwksUrl.hash === ""
    );
  } catch {
    return false;
  }
}

function isValidOidcJwtHeader(value: string): boolean {
  const header = value.trim();
  return (
    header !== "" &&
    header.length <= 128 &&
    !placeholderPattern.test(header) &&
    httpHeaderNamePattern.test(header) &&
    !forbiddenOidcJwtHeaders.has(header.toLowerCase())
  );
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

function assertVerifiedOidcEmail(payload: JWTPayload, config: AccessConfig): void {
  if (config.provider !== "oidc") {
    return;
  }
  if (
    typeof payload.email === "string" &&
    payload.email.trim() !== "" &&
    payload.email_verified !== true
  ) {
    throw new AccessTokenInvalidError();
  }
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
    algorithms: [...(config.algorithms ?? cloudflareAccessAlgorithms)],
    audience: config.audience,
    issuer: config.issuer,
    // nbf is validated whenever it is present, but its presence is not
    // required: a service token JWT carries type, aud, exp, iss, common_name,
    // iat and an empty sub, and no nbf at all. Requiring it would reject every
    // non-identity caller while adding nothing over exp.
    requiredClaims: ["aud", "iss", "exp"],
  });
  assertVerifiedOidcEmail(payload, config);
  return payload;
}

function extractRequestToken(request: Request, config: AccessConfig): string {
  const jwtHeader = config.jwtHeader ?? accessJwtHeader;
  const provider = config.provider ?? "cloudflare-access";
  const headerValue = request.headers.get(jwtHeader);
  if (headerValue === null || headerValue.trim() === "") {
    throw new AccessTokenMissingError();
  }
  if (provider === "cloudflare-access") {
    return headerValue;
  }
  if (jwtHeader === defaultOidcJwtHeader) {
    const bearerMatch = /^Bearer(?:\s+(.*))?$/iu.exec(headerValue.trim());
    if (bearerMatch === null) {
      throw new AccessTokenMissingError();
    }
    const token = bearerMatch[1]?.trim() ?? "";
    if (token === "") {
      throw new AccessTokenMissingError();
    }
    if (/\s/u.test(token)) {
      throw new AccessTokenInvalidError();
    }
    return token;
  }
  const token = headerValue.trim();
  if (/\s/u.test(token)) {
    throw new AccessTokenInvalidError();
  }
  return token;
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

/** Resolve roles for writes and for reads whose handler needs role data. */
export async function authenticateAccessRequest(
  request: Request,
  env: AccessEnvironment,
  options: AccessVerificationOptions = {},
  resolveReadRole = false,
): Promise<JWTPayload> {
  const cached = (options as InternalAccessVerificationOptions)[verifiedAccessSymbol];
  if (cached !== undefined && cached.request === request) {
    return cached.identity;
  }

  const resolvedEnvironment = await resolveAccessEnvironment(env);
  const config = accessConfigFromEnv(resolvedEnvironment);
  const token = extractRequestToken(request, config);

  const verifier = options.verifyToken ?? verifyAccessJwt;
  const payload = await verifier(token, config, options.keyResolver);
  assertVerifiedOidcEmail(payload, config);
  if (accessAuthorizationFromPayload(payload) !== null) {
    return payload;
  }
  const roleEnvironment = roleResolutionEnvironment(resolvedEnvironment);
  if (roleEnvironment === null || (request.method === "GET" && !resolveReadRole)) {
    return payload;
  }
  return attachAccessAuthorization(
    payload,
    await resolveAccessAuthorization(payload, roleEnvironment),
  );
}
