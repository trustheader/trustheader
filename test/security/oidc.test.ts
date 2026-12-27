import {
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  type JSONWebKeySet,
  type JWTPayload,
  SignJWT,
} from "jose";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { AuthenticatedApiRateLimiterNamespace } from "../../src/api/rate-limit";
import {
  AccessConfigurationError,
  type AccessEnvironment,
  type AccessKeyResolver,
  AccessTokenInvalidError,
  accessConfigFromEnv,
  authenticateAccessRequest,
  resolveAccessEnvironment,
  verifyAccessJwt,
} from "../../src/security/access";
import { handleAppRequest } from "../../src/workers/app";

const oidcIssuer = "https://idp.example.com/realms/main";
const oidcIssuerWithTrailingSlash = "https://idp.example.com/application/o/trustheader/";
const oidcAudience = "trustheader-app";
const oidcJwksUri = "https://idp.example.com/realms/main/protocol/openid-connect/certs";

const cfIssuer = "https://example-team.cloudflareaccess.com";
const cfAudience = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

const rs256Kid = "oidc-rs256";
const es256Kid = "oidc-es256";

let rs256PrivateKey: CryptoKey;
let es256PrivateKey: CryptoKey;
let untrustedPrivateKey: CryptoKey;
let localKeyResolver: AccessKeyResolver;

beforeAll(async () => {
  const rs256 = await generateKeyPair("RS256", { extractable: true });
  const es256 = await generateKeyPair("ES256", { extractable: true });
  const untrusted = await generateKeyPair("RS256", { extractable: true });
  rs256PrivateKey = rs256.privateKey;
  es256PrivateKey = es256.privateKey;
  untrustedPrivateKey = untrusted.privateKey;

  const rs256Jwk = await exportJWK(rs256.publicKey);
  const es256Jwk = await exportJWK(es256.publicKey);
  const jwks: JSONWebKeySet = {
    keys: [
      { ...rs256Jwk, alg: "RS256", kid: rs256Kid, use: "sig" },
      { ...es256Jwk, alg: "ES256", kid: es256Kid, use: "sig" },
    ],
  };
  localKeyResolver = createLocalJWKSet(jwks);
});

function oidcEnv(overrides: Record<string, unknown> = {}): AccessEnvironment {
  return {
    OIDC_ISSUER: oidcIssuer,
    OIDC_AUDIENCE: oidcAudience,
    OIDC_JWKS_URI: oidcJwksUri,
    ...overrides,
  } as AccessEnvironment;
}

function allowRateLimiter(): AuthenticatedApiRateLimiterNamespace {
  return {
    getByName: vi.fn(() => ({
      admit: vi.fn(() => Promise.resolve({ admitted: true, retryAfterSeconds: 0 })),
    })),
  };
}

function roleOnlyDatabase(role: "admin" | "operator" | "viewer" | null = "viewer") {
  const prepare = vi.fn(() => ({
    bind() {
      return this;
    },
    first: async () => ({ role, assignment_count: 1 }),
    all: async () => ({ results: [] }),
    run: async () => ({ success: true, meta: { changes: 0 } }),
  }));
  return { prepare } as unknown as D1Database;
}

async function signToken(
  overrides: JWTPayload = {},
  options: {
    alg?: "RS256" | "ES256";
    kid?: string;
    key?: CryptoKey;
    omit?: "exp" | "nbf" | "email" | "email_verified";
  } = {},
): Promise<string> {
  const alg = options.alg ?? "RS256";
  const key = options.key ?? (alg === "ES256" ? es256PrivateKey : rs256PrivateKey);
  const now = Math.floor(Date.now() / 1000);
  const payload: JWTPayload = {
    aud: oidcAudience,
    iss: oidcIssuer,
    sub: "oidc-user-1",
    ...(options.omit === "email" ? {} : { email: "admin@example.com" }),
    ...(options.omit === "email" || options.omit === "email_verified"
      ? {}
      : { email_verified: true }),
    ...(options.omit === "exp" ? {} : { exp: now + 300 }),
    ...(options.omit === "nbf" ? {} : { nbf: now - 10 }),
    ...overrides,
  };

  return new SignJWT(payload)
    .setProtectedHeader({
      alg,
      ...(options.kid === undefined ? {} : { kid: options.kid }),
    })
    .sign(key);
}

function base64UrlJson(value: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function makeUnsignedToken(overrides: JWTPayload = {}): string {
  const now = Math.floor(Date.now() / 1000);
  const header = base64UrlJson({ alg: "none", typ: "JWT", kid: rs256Kid });
  const payload = base64UrlJson({
    aud: oidcAudience,
    iss: oidcIssuer,
    sub: "oidc-user-1",
    email: "admin@example.com",
    email_verified: true,
    exp: now + 300,
    ...overrides,
  });
  return `${header}.${payload}.`;
}

async function signSymmetricHs256Token(overrides: JWTPayload = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    aud: oidcAudience,
    iss: oidcIssuer,
    sub: "oidc-user-1",
    email: "admin@example.com",
    email_verified: true,
    exp: now + 300,
    ...overrides,
  })
    .setProtectedHeader({ alg: "HS256", kid: rs256Kid })
    .sign(new TextEncoder().encode("synthetic-hmac-key-for-algorithm-confusion-test"));
}

describe("Generic OIDC configuration", () => {
  it("resolves issuer, audience, JWKS URI and default Authorization header verbatim", async () => {
    const resolved = await resolveAccessEnvironment(
      oidcEnv({
        OIDC_ISSUER: oidcIssuerWithTrailingSlash,
        ACCESS_ADMIN_IDENTITIES: "admin@example.com",
      }),
    );

    expect(accessConfigFromEnv(resolved)).toMatchObject({
      issuer: oidcIssuerWithTrailingSlash,
      audience: oidcAudience,
      jwksUrl: new URL(oidcJwksUri),
      jwtHeader: "authorization",
    });
    expect(resolved.ACCESS_ADMIN_IDENTITIES).toBe("admin@example.com");
  });

  it("supports a configurable custom proxy JWT header normalized to lowercase", async () => {
    const resolved = await resolveAccessEnvironment(
      oidcEnv({ OIDC_JWT_HEADER: "  X-Forwarded-Access-Token  " }),
    );

    expect(accessConfigFromEnv(resolved)).toMatchObject({
      issuer: oidcIssuer,
      audience: oidcAudience,
      jwksUrl: new URL(oidcJwksUri),
      jwtHeader: "x-forwarded-access-token",
    });
  });

  it.each([
    [
      "missing OIDC_ISSUER",
      { OIDC_AUDIENCE: oidcAudience, OIDC_JWKS_URI: oidcJwksUri },
      { secretName: "OIDC_ISSUER", secretSource: "direct", failure: "missing" },
    ],
    [
      "missing OIDC_AUDIENCE",
      { OIDC_ISSUER: oidcIssuer, OIDC_JWKS_URI: oidcJwksUri },
      { secretName: "OIDC_AUDIENCE", secretSource: "direct", failure: "missing" },
    ],
    [
      "missing OIDC_JWKS_URI",
      { OIDC_ISSUER: oidcIssuer, OIDC_AUDIENCE: oidcAudience },
      { secretName: "OIDC_JWKS_URI", secretSource: "direct", failure: "missing" },
    ],
    [
      "only OIDC_JWT_HEADER",
      { OIDC_JWT_HEADER: "x-oidc-jwt" },
      { secretName: "OIDC_ISSUER", secretSource: "direct", failure: "missing" },
    ],
    [
      "blank OIDC_ISSUER",
      oidcEnv({ OIDC_ISSUER: "   " }),
      { secretName: "OIDC_ISSUER", secretSource: "direct", failure: "malformed" },
    ],
    [
      "http OIDC_ISSUER",
      oidcEnv({ OIDC_ISSUER: "http://idp.example.com" }),
      { secretName: "OIDC_ISSUER", secretSource: "direct", failure: "malformed" },
    ],
    [
      "OIDC_ISSUER with userinfo",
      oidcEnv({ OIDC_ISSUER: "https://user:pass@idp.example.com" }),
      { secretName: "OIDC_ISSUER", secretSource: "direct", failure: "malformed" },
    ],
    [
      "OIDC_ISSUER with query",
      oidcEnv({ OIDC_ISSUER: "https://idp.example.com?tenant=1" }),
      { secretName: "OIDC_ISSUER", secretSource: "direct", failure: "malformed" },
    ],
    [
      "OIDC_ISSUER with trailing ?",
      oidcEnv({ OIDC_ISSUER: "https://idp.example.com/?" }),
      { secretName: "OIDC_ISSUER", secretSource: "direct", failure: "malformed" },
    ],
    [
      "OIDC_ISSUER with fragment",
      oidcEnv({ OIDC_ISSUER: "https://idp.example.com/#frag" }),
      { secretName: "OIDC_ISSUER", secretSource: "direct", failure: "malformed" },
    ],
    [
      "placeholder OIDC_ISSUER",
      oidcEnv({ OIDC_ISSUER: "https://idp.example.invalid" }),
      { secretName: "OIDC_ISSUER", secretSource: "direct", failure: "malformed" },
    ],
    [
      "blank OIDC_AUDIENCE",
      oidcEnv({ OIDC_AUDIENCE: "   " }),
      { secretName: "OIDC_AUDIENCE", secretSource: "direct", failure: "malformed" },
    ],
    [
      "placeholder OIDC_AUDIENCE",
      oidcEnv({ OIDC_AUDIENCE: "replace-at-deploy" }),
      { secretName: "OIDC_AUDIENCE", secretSource: "direct", failure: "malformed" },
    ],
    [
      "all-zero OIDC_AUDIENCE",
      oidcEnv({ OIDC_AUDIENCE: "0".repeat(32) }),
      { secretName: "OIDC_AUDIENCE", secretSource: "direct", failure: "malformed" },
    ],
    [
      "whitespace OIDC_AUDIENCE",
      oidcEnv({ OIDC_AUDIENCE: "aud-one aud-two" }),
      { secretName: "OIDC_AUDIENCE", secretSource: "direct", failure: "malformed" },
    ],
    [
      "http OIDC_JWKS_URI",
      oidcEnv({ OIDC_JWKS_URI: "http://idp.example.com/jwks.json" }),
      { secretName: "OIDC_JWKS_URI", secretSource: "direct", failure: "malformed" },
    ],
    [
      "OIDC_JWKS_URI with userinfo",
      oidcEnv({ OIDC_JWKS_URI: "https://user:pass@idp.example.com/jwks.json" }),
      { secretName: "OIDC_JWKS_URI", secretSource: "direct", failure: "malformed" },
    ],
    [
      "OIDC_JWKS_URI with fragment",
      oidcEnv({ OIDC_JWKS_URI: "https://idp.example.com/jwks.json#keys" }),
      { secretName: "OIDC_JWKS_URI", secretSource: "direct", failure: "malformed" },
    ],
    [
      "placeholder OIDC_JWKS_URI",
      oidcEnv({ OIDC_JWKS_URI: "https://idp.example.invalid/jwks.json" }),
      { secretName: "OIDC_JWKS_URI", secretSource: "direct", failure: "malformed" },
    ],
    [
      "blank OIDC_JWT_HEADER",
      oidcEnv({ OIDC_JWT_HEADER: "" }),
      { secretName: "OIDC_JWT_HEADER", secretSource: "direct", failure: "malformed" },
    ],
    [
      "header with whitespace",
      oidcEnv({ OIDC_JWT_HEADER: "x bad header" }),
      { secretName: "OIDC_JWT_HEADER", secretSource: "direct", failure: "malformed" },
    ],
    [
      "header with colon",
      oidcEnv({ OIDC_JWT_HEADER: "x-jwt: value" }),
      { secretName: "OIDC_JWT_HEADER", secretSource: "direct", failure: "malformed" },
    ],
    [
      "forbidden cookie header",
      oidcEnv({ OIDC_JWT_HEADER: "Cookie" }),
      { secretName: "OIDC_JWT_HEADER", secretSource: "direct", failure: "malformed" },
    ],
    [
      "placeholder OIDC_JWT_HEADER",
      oidcEnv({ OIDC_JWT_HEADER: "<jwt-header>" }),
      { secretName: "OIDC_JWT_HEADER", secretSource: "direct", failure: "malformed" },
    ],
    [
      "mixed Cloudflare Access and OIDC direct bindings",
      {
        ACCESS_TEAM_DOMAIN: cfIssuer,
        ACCESS_POLICY_AUD: cfAudience,
        OIDC_ISSUER: oidcIssuer,
        OIDC_AUDIENCE: oidcAudience,
        OIDC_JWKS_URI: oidcJwksUri,
      },
      { secretName: "OIDC_ISSUER", secretSource: "direct", failure: "malformed" },
    ],
    [
      "mixed Cloudflare Access Store and OIDC bindings",
      {
        ACCESS_TEAM_DOMAIN_STORE: { get: () => Promise.resolve(cfIssuer) },
        ACCESS_POLICY_AUD_STORE: { get: () => Promise.resolve(cfAudience) },
        OIDC_ISSUER: oidcIssuer,
        OIDC_AUDIENCE: oidcAudience,
        OIDC_JWKS_URI: oidcJwksUri,
      },
      { secretName: "OIDC_ISSUER", secretSource: "direct", failure: "malformed" },
    ],
  ])("fails closed with 500 configuration-error on %s", async (_label, env, expectedError) => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const verifyToken = vi.fn(() => Promise.resolve({}));

    let caught: unknown;
    try {
      await resolveAccessEnvironment(env as AccessEnvironment);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AccessConfigurationError);
    expect(caught).toMatchObject(expectedError);

    const apiResponse = await handleAppRequest(
      new Request("https://app.example.com/api/v1/viewer", {
        headers: { authorization: "Bearer synthetic-token" },
      }),
      env as AccessEnvironment,
      { verifyToken },
    );
    expect(apiResponse.status).toBe(500);
    await expect(apiResponse.json()).resolves.toMatchObject({
      error: { code: "configuration-error" },
    });

    const appResponse = await handleAppRequest(
      new Request("https://app.example.com/", {
        headers: { authorization: "Bearer synthetic-token" },
      }),
      env as AccessEnvironment,
      { verifyToken },
    );
    expect(appResponse.status).toBe(500);
    await expect(appResponse.text()).resolves.toBe("Internal configuration error");

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(verifyToken).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});

describe("Generic OIDC verification and request handling", () => {
  it.each(["RS256", "ES256"] as const)(
    "accepts a valid %s OIDC JWT via Authorization Bearer and resolves viewer role",
    async (alg) => {
      const kid = alg === "ES256" ? es256Kid : rs256Kid;
      const token = await signToken({ aud: ["other-service", oidcAudience] }, { alg, kid });

      const response = await handleAppRequest(
        new Request("https://app.example.com/api/v1/viewer", {
          headers: { authorization: `Bearer ${token}` },
        }),
        {
          ...oidcEnv({ ACCESS_ADMIN_IDENTITIES: "admin@example.com" }),
          DEFAULT_TENANT_ID: "tenant-a",
          DB: roleOnlyDatabase("viewer"),
          AUTHENTICATED_API_RATE_LIMITER: allowRateLimiter(),
        },
        { keyResolver: localKeyResolver },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        apiVersion: "v1",
        status: "ok",
        data: {
          viewer: {
            identity: "admin@example.com",
            role: "admin",
          },
        },
      });
    },
  );

  it("reads a configured custom proxy JWT header and rejects Authorization Bearer alone", async () => {
    const token = await signToken({}, { alg: "RS256", kid: rs256Kid });
    const env = {
      ...oidcEnv({
        OIDC_JWT_HEADER: "X-Forwarded-Access-Token",
        ACCESS_ADMIN_IDENTITIES: "admin@example.com",
      }),
      DEFAULT_TENANT_ID: "tenant-a",
      DB: roleOnlyDatabase("viewer"),
      AUTHENTICATED_API_RATE_LIMITER: allowRateLimiter(),
    };

    const accepted = await handleAppRequest(
      new Request("https://app.example.com/api/v1/viewer", {
        headers: { "x-forwarded-access-token": token },
      }),
      env,
      { keyResolver: localKeyResolver },
    );
    expect(accepted.status).toBe(200);

    const wrongHeader = await handleAppRequest(
      new Request("https://app.example.com/api/v1/viewer", {
        headers: { authorization: `Bearer ${token}` },
      }),
      env,
      { keyResolver: localKeyResolver },
    );
    expect(wrongHeader.status).toBe(401);
    await expect(wrongHeader.json()).resolves.toMatchObject({
      error: { code: "authentication-required" },
    });
  });

  it.each([
    ["missing Authorization header", {}],
    ["blank Authorization header", { authorization: "   " }],
    ["non-Bearer Authorization scheme", { authorization: "Basic dXNlcjpwYXNz" }],
    ["empty Bearer token", { authorization: "Bearer   " }],
    ["Cf-Access-Jwt-Assertion without Authorization", { "cf-access-jwt-assertion": "token" }],
  ])("returns 401 authentication-required on %s", async (_label, headers) => {
    const response = await handleAppRequest(
      new Request("https://app.example.com/api/v1/viewer", { headers }),
      {
        ...oidcEnv(),
        DEFAULT_TENANT_ID: "tenant-a",
        DB: roleOnlyDatabase("viewer"),
        AUTHENTICATED_API_RATE_LIMITER: allowRateLimiter(),
      },
      { keyResolver: localKeyResolver },
    );

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "authentication-required" },
    });
  });

  it("rejects unsigned, symmetric, wrong-issuer, wrong-audience, expired, future-nbf, forged, missing-kid and unknown-kid tokens", async () => {
    const now = Math.floor(Date.now() / 1000);
    const badTokens: Array<[string, string]> = [
      ["unsigned alg=none", makeUnsignedToken()],
      ["symmetric HS256", await signSymmetricHs256Token()],
      [
        "wrong issuer",
        await signToken({ iss: "https://wrong-idp.example.com" }, { kid: rs256Kid }),
      ],
      [
        "issuer trailing slash mismatch",
        await signToken({ iss: `${oidcIssuer}/` }, { kid: rs256Kid }),
      ],
      ["wrong audience", await signToken({ aud: "other-app" }, { kid: rs256Kid })],
      ["expired exp", await signToken({ exp: now - 60 }, { kid: rs256Kid })],
      ["missing exp", await signToken({}, { kid: rs256Kid, omit: "exp" })],
      ["future nbf", await signToken({ nbf: now + 300 }, { kid: rs256Kid })],
      ["forged signature", await signToken({}, { kid: rs256Kid, key: untrustedPrivateKey })],
      ["missing kid", await signToken({})],
      ["unknown kid", await signToken({}, { kid: "unknown-key" })],
      ["whitespace-separated bearer tokens", "token-one token-two"],
    ];

    const env = {
      ...oidcEnv({ ACCESS_ADMIN_IDENTITIES: "admin@example.com" }),
      DEFAULT_TENANT_ID: "tenant-a",
      DB: roleOnlyDatabase("viewer"),
      AUTHENTICATED_API_RATE_LIMITER: allowRateLimiter(),
    };

    for (const [label, token] of badTokens) {
      const response = await handleAppRequest(
        new Request("https://app.example.com/api/v1/viewer", {
          headers: { authorization: `Bearer ${token}` },
        }),
        env,
        { keyResolver: localKeyResolver },
      );
      expect(response.status, `expected 403 for ${label}`).toBe(403);
      await expect(response.json()).resolves.toMatchObject({
        error: { code: "access-denied" },
      });
    }
  });

  it.each([
    ["email_verified: false", { email_verified: false }, undefined],
    ["omitted email_verified", {}, "email_verified"],
    ["string email_verified", { email_verified: "true" }, undefined],
    ["numeric email_verified", { email_verified: 1 }, undefined],
    ["null email_verified", { email_verified: null }, undefined],
  ] as const)(
    "rejects OIDC email claims with %s before configured-admin or stored role lookup",
    async (_label, overrides, omit) => {
      const token = await signToken(
        { email: "admin@example.com", ...overrides },
        { kid: rs256Kid, ...(omit === undefined ? {} : { omit }) },
      );

      await expect(
        verifyAccessJwt(
          token,
          accessConfigFromEnv(await resolveAccessEnvironment(oidcEnv())),
          localKeyResolver,
        ),
      ).rejects.toBeInstanceOf(AccessTokenInvalidError);

      const configuredAdminDb = roleOnlyDatabase("admin");
      const configuredAdminResponse = await handleAppRequest(
        new Request("https://app.example.com/api/v1/viewer", {
          headers: { authorization: `Bearer ${token}` },
        }),
        {
          ...oidcEnv({ ACCESS_ADMIN_IDENTITIES: "admin@example.com" }),
          DEFAULT_TENANT_ID: "tenant-a",
          DB: configuredAdminDb,
          AUTHENTICATED_API_RATE_LIMITER: allowRateLimiter(),
        },
        { keyResolver: localKeyResolver },
      );
      expect(configuredAdminResponse.status).toBe(403);
      await expect(configuredAdminResponse.json()).resolves.toMatchObject({
        error: { code: "access-denied" },
      });
      expect(configuredAdminDb.prepare).not.toHaveBeenCalled();

      const storedRoleDb = roleOnlyDatabase("admin");
      const storedRoleResponse = await handleAppRequest(
        new Request("https://app.example.com/api/v1/viewer", {
          headers: { authorization: `Bearer ${token}` },
        }),
        {
          ...oidcEnv(),
          DEFAULT_TENANT_ID: "tenant-a",
          DB: storedRoleDb,
          AUTHENTICATED_API_RATE_LIMITER: allowRateLimiter(),
        },
        { keyResolver: localKeyResolver },
      );
      expect(storedRoleResponse.status).toBe(403);
      await expect(storedRoleResponse.json()).resolves.toMatchObject({
        error: { code: "access-denied" },
      });
      expect(storedRoleDb.prepare).not.toHaveBeenCalled();
    },
  );

  it("enforces email_verified: true even when a custom token verifier is supplied", async () => {
    await expect(
      authenticateAccessRequest(
        new Request("https://app.example.com/api/v1/viewer", {
          headers: { authorization: "Bearer synthetic-token" },
        }),
        oidcEnv({ ACCESS_ADMIN_IDENTITIES: "admin@example.com" }),
        {
          verifyToken: async () => ({
            aud: oidcAudience,
            iss: oidcIssuer,
            sub: "oidc-user-1",
            email: "admin@example.com",
            email_verified: false,
          }),
        },
      ),
    ).rejects.toBeInstanceOf(AccessTokenInvalidError);
  });

  it("accepts verified OIDC email claims for stored role assignments", async () => {
    const token = await signToken(
      { email: "operator@example.com", email_verified: true },
      { kid: rs256Kid },
    );
    const db = roleOnlyDatabase("operator");

    const response = await handleAppRequest(
      new Request("https://app.example.com/api/v1/viewer", {
        headers: { authorization: `Bearer ${token}` },
      }),
      {
        ...oidcEnv({ ACCESS_ADMIN_IDENTITIES: "admin@example.com" }),
        DEFAULT_TENANT_ID: "tenant-a",
        DB: db,
        AUTHENTICATED_API_RATE_LIMITER: allowRateLimiter(),
      },
      { keyResolver: localKeyResolver },
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      apiVersion: "v1",
      status: "ok",
      data: {
        viewer: {
          identity: "operator@example.com",
          role: "operator",
        },
      },
    });
    expect(db.prepare).toHaveBeenCalled();
  });

  it("authenticates a sub-only OIDC token without email using its immutable sub identity", async () => {
    const token = await signToken({ sub: "oidc-service-1" }, { kid: rs256Kid, omit: "email" });
    const rateLimiter = allowRateLimiter();
    const env = {
      ...oidcEnv({ ACCESS_ADMIN_IDENTITIES: "admin@example.com" }),
      REPORTING_DOMAIN: "reports.example.com",
      DEFAULT_TENANT_ID: "tenant-a",
      DB: roleOnlyDatabase("viewer"),
      AUTHENTICATED_API_RATE_LIMITER: rateLimiter,
    };

    await expect(
      authenticateAccessRequest(
        new Request("https://app.example.com/api/health", {
          headers: { authorization: `Bearer ${token}` },
        }),
        env,
        { keyResolver: localKeyResolver },
      ),
    ).resolves.toMatchObject({
      iss: oidcIssuer,
      aud: oidcAudience,
      sub: "oidc-service-1",
    });

    const domainsResponse = await handleAppRequest(
      new Request("https://app.example.com/api/v1/domains", {
        headers: { authorization: `Bearer ${token}` },
      }),
      env,
      { keyResolver: localKeyResolver },
    );
    expect(domainsResponse.status).toBe(200);
    expect(rateLimiter.getByName).toHaveBeenCalledWith("access:subject:oidc-service-1");

    const viewerResponse = await handleAppRequest(
      new Request("https://app.example.com/api/v1/viewer", {
        headers: { authorization: `Bearer ${token}` },
      }),
      env,
      { keyResolver: localKeyResolver },
    );
    expect(viewerResponse.status).toBe(403);
    await expect(viewerResponse.json()).resolves.toMatchObject({
      error: { code: "access-denied" },
    });
  });
});

describe("Cloudflare Access invariance", () => {
  it("keeps Cloudflare Access restricted to RS256 and Cf-Access-Jwt-Assertion without requiring email_verified", async () => {
    const cfEnv: AccessEnvironment = {
      ACCESS_TEAM_DOMAIN: cfIssuer,
      ACCESS_POLICY_AUD: cfAudience,
    };
    const validRs256 = await signToken(
      { iss: cfIssuer, aud: cfAudience, email: "admin@example.com" },
      { alg: "RS256", kid: rs256Kid, omit: "email_verified" },
    );
    const es256ForCf = await signToken(
      { iss: cfIssuer, aud: cfAudience },
      { alg: "ES256", kid: es256Kid },
    );

    await expect(
      authenticateAccessRequest(
        new Request("https://app.example.com/api/v1/viewer", {
          headers: { "cf-access-jwt-assertion": validRs256 },
        }),
        cfEnv,
        { keyResolver: localKeyResolver },
      ),
    ).resolves.toMatchObject({ iss: cfIssuer, aud: cfAudience, email: "admin@example.com" });

    const viewerResponse = await handleAppRequest(
      new Request("https://app.example.com/api/v1/viewer", {
        headers: { "cf-access-jwt-assertion": validRs256 },
      }),
      {
        ...cfEnv,
        ACCESS_ADMIN_IDENTITIES: "admin@example.com",
        DEFAULT_TENANT_ID: "tenant-a",
        DB: roleOnlyDatabase("viewer"),
        AUTHENTICATED_API_RATE_LIMITER: allowRateLimiter(),
      },
      { keyResolver: localKeyResolver },
    );
    expect(viewerResponse.status).toBe(200);
    await expect(viewerResponse.json()).resolves.toMatchObject({
      data: { viewer: { identity: "admin@example.com", role: "admin" } },
    });

    await expect(
      verifyAccessJwt(es256ForCf, accessConfigFromEnv(cfEnv), localKeyResolver),
    ).rejects.toThrow();
  });
});
