import {
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  type JSONWebKeySet,
  type JWTPayload,
  SignJWT,
} from "jose";
import { beforeAll, describe, expect, it, vi } from "vitest";

import {
  AccessConfigurationError,
  type AccessKeyResolver,
  accessConfigFromEnv,
  authenticateAccessRequest,
  resolveAccessEnvironment,
  verifyAccessJwt,
  withVerifiedAccessIdentity,
} from "../../src/security/access";
import { authenticateApiRequest } from "../../src/api/routes";
import { accessAuthorizationFromPayload } from "../../src/security/roles";
import { handleAppRequest } from "../../src/workers/app";

const issuer = "https://example-team.cloudflareaccess.com";
const audience = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const activeKeyId = "active-key";

let activePrivateKey: CryptoKey;
let localKeyResolver: AccessKeyResolver;

beforeAll(async () => {
  const retired = await generateKeyPair("RS256", { extractable: true });
  const active = await generateKeyPair("RS256", { extractable: true });
  activePrivateKey = active.privateKey;

  const retiredJwk = await exportJWK(retired.publicKey);
  const activeJwk = await exportJWK(active.publicKey);
  const jwks: JSONWebKeySet = {
    keys: [
      { ...retiredJwk, alg: "RS256", kid: "retired-key", use: "sig" },
      { ...activeJwk, alg: "RS256", kid: activeKeyId, use: "sig" },
    ],
  };
  localKeyResolver = createLocalJWKSet(jwks);
});

async function signAccessToken(
  overrides: JWTPayload = {},
  options: { kid?: string; omit?: "exp" | "nbf" } = {},
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const payload: JWTPayload = {
    aud: audience,
    iss: issuer,
    ...(options.omit === "exp" ? {} : { exp: now + 300 }),
    ...(options.omit === "nbf" ? {} : { nbf: now - 10 }),
    ...overrides,
  };

  return new SignJWT(payload)
    .setProtectedHeader({
      alg: "RS256",
      ...(options.kid === undefined ? {} : { kid: options.kid }),
    })
    .sign(activePrivateKey);
}

describe("Access configuration", () => {
  it("accepts a service token JWT, which carries no nbf claim", async () => {
    // A service token payload is type, aud, exp, iss, common_name, iat and an
    // empty sub. Requiring nbf to be present would reject every non-identity
    // caller while adding nothing over exp.
    const token = await signAccessToken({}, { kid: activeKeyId, omit: "nbf" });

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
    {},
    { ACCESS_TEAM_DOMAIN: "", ACCESS_POLICY_AUD: audience },
    {
      ACCESS_TEAM_DOMAIN: "https://access.example.invalid",
      ACCESS_POLICY_AUD: audience,
    },
    {
      ACCESS_TEAM_DOMAIN: issuer,
      ACCESS_POLICY_AUD: "replace-at-deploy",
    },
    {
      ACCESS_TEAM_DOMAIN: issuer,
      ACCESS_POLICY_AUD: "0".repeat(64),
    },
  ])("rejects missing or placeholder configuration before fetching", async (env) => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const verifyToken = vi.fn(() => Promise.resolve({}));
    const response = await handleAppRequest(
      new Request("https://dashboard.example.invalid/api/health", {
        headers: { "cf-access-jwt-assertion": "not-a-jwt" },
      }),
      env,
      { verifyToken },
    );

    expect(response.status).toBe(500);
    await expect(response.text()).resolves.toBe("Internal configuration error");
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(verifyToken).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("derives the immutable team JWKS endpoint", () => {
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

describe("Access JWT verification", () => {
  it("selects the active key by kid and accepts a valid token", async () => {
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
    ["aud", { aud: "wrong-audience" }, undefined],
    ["iss", { iss: "https://wrong-team.cloudflareaccess.com" }, undefined],
    ["exp", { exp: 1 }, undefined],
    ["nbf", { nbf: Math.floor(Date.now() / 1000) + 300 }, undefined],
    ["required exp", {}, "exp"],
  ] as const)("rejects an invalid %s claim", async (_name, overrides, omit) => {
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

  it("requires a kid before attempting key resolution", async () => {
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

  it("does not fall back to an unrelated key when kid is unknown", async () => {
    const token = await signAccessToken({}, { kid: "unknown-key" });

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

describe("Access-only authentication", () => {
  it("rejects a scheme-less team domain from Store as a source-aware malformed value", async () => {
    const storedValue = "example-team.cloudflareaccess.com";

    await expect(
      resolveAccessEnvironment({
        ACCESS_TEAM_DOMAIN: issuer,
        ACCESS_POLICY_AUD: audience,
        ACCESS_TEAM_DOMAIN_STORE: {
          get: () => Promise.resolve(storedValue),
        },
      }),
    ).rejects.toMatchObject({
      name: "AccessConfigurationError",
      message: "Access configuration is missing or invalid",
      secretName: "ACCESS_TEAM_DOMAIN",
      secretSource: "store",
      failure: "malformed",
    });
  });

  it.each([
    [
      "missing direct binding",
      { ACCESS_POLICY_AUD: audience },
      { secretName: "ACCESS_TEAM_DOMAIN", secretSource: "direct", failure: "missing" },
    ],
    [
      "Store read rejection",
      {
        ACCESS_TEAM_DOMAIN: issuer,
        ACCESS_POLICY_AUD: audience,
        ACCESS_TEAM_DOMAIN_STORE: { get: () => Promise.reject(new Error("unavailable")) },
      },
      { secretName: "ACCESS_TEAM_DOMAIN", secretSource: "store", failure: "unreadable" },
    ],
    [
      "malformed direct binding",
      { ACCESS_TEAM_DOMAIN: issuer, ACCESS_POLICY_AUD: "not-an-audience" },
      { secretName: "ACCESS_POLICY_AUD", secretSource: "direct", failure: "malformed" },
    ],
  ] as const)("distinguishes a %s without disclosing its value", async (_case, env, expected) => {
    let caught: unknown;
    try {
      await resolveAccessEnvironment(env);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(AccessConfigurationError);
    expect(caught).toMatchObject(expected);
    expect(String(caught)).not.toContain("not-an-audience");
    expect(String(caught)).not.toContain("unavailable");
  });

  it("prefers request-context Secrets Store values over direct bindings", async () => {
    const teamStore = { get: vi.fn(() => Promise.resolve(issuer)) };
    const audienceStore = { get: vi.fn(() => Promise.resolve(audience)) };
    const verifyToken = vi.fn((_token, config) => Promise.resolve(config));

    await expect(
      authenticateAccessRequest(
        new Request("https://dashboard.example.invalid/api/health", {
          headers: { "cf-access-jwt-assertion": "signed-access-token" },
        }),
        {
          ACCESS_TEAM_DOMAIN: "direct-value-must-not-win",
          ACCESS_POLICY_AUD: "direct-value-must-not-win",
          ACCESS_TEAM_DOMAIN_STORE: teamStore,
          ACCESS_POLICY_AUD_STORE: audienceStore,
        },
        { verifyToken },
      ),
    ).resolves.toMatchObject({ issuer, audience });
    expect(teamStore.get).toHaveBeenCalledOnce();
    expect(audienceStore.get).toHaveBeenCalledOnce();
  });

  it("prefers configured admin identities from Secrets Store over the direct binding", async () => {
    const adminStore = {
      get: vi.fn(() => Promise.resolve("stored-admin@example.invalid")),
    };

    await expect(
      resolveAccessEnvironment({
        ACCESS_TEAM_DOMAIN: issuer,
        ACCESS_POLICY_AUD: audience,
        ACCESS_ADMIN_IDENTITIES: "direct-admin-must-not-win@example.invalid",
        ACCESS_ADMIN_IDENTITIES_STORE: adminStore,
      }),
    ).resolves.toMatchObject({
      ACCESS_ADMIN_IDENTITIES: "stored-admin@example.invalid",
    });
    expect(adminStore.get).toHaveBeenCalledOnce();
  });

  it.each([
    ["cannot be read", () => Promise.reject(new Error("store unavailable")), "unreadable"],
    ["is blank", () => Promise.resolve("  "), "malformed"],
  ] as const)(
    "fails closed when the configured admin-identity Store binding %s",
    async (_case, get, failure) => {
      await expect(
        resolveAccessEnvironment({
          ACCESS_TEAM_DOMAIN: issuer,
          ACCESS_POLICY_AUD: audience,
          ACCESS_ADMIN_IDENTITIES: "direct-admin-must-not-win@example.invalid",
          ACCESS_ADMIN_IDENTITIES_STORE: { get },
        }),
      ).rejects.toMatchObject({
        name: "AccessConfigurationError",
        secretName: "ACCESS_ADMIN_IDENTITIES",
        secretSource: "store",
        failure,
      });
    },
  );

  it("uses direct Access bindings when Store aliases are absent", async () => {
    const verifyToken = vi.fn(() => Promise.resolve({ source: "direct" }));

    await expect(
      resolveAccessEnvironment({
        ACCESS_TEAM_DOMAIN: issuer,
        ACCESS_POLICY_AUD: audience,
        ACCESS_ADMIN_IDENTITIES: "direct-admin@example.invalid",
      }),
    ).resolves.toMatchObject({
      ACCESS_ADMIN_IDENTITIES: "direct-admin@example.invalid",
    });

    await expect(
      authenticateAccessRequest(
        new Request("https://dashboard.example.invalid/api/health", {
          headers: { "cf-access-jwt-assertion": "signed-access-token" },
        }),
        {
          ACCESS_TEAM_DOMAIN: issuer,
          ACCESS_POLICY_AUD: audience,
        },
        { verifyToken },
      ),
    ).resolves.toEqual({ source: "direct" });
    expect(verifyToken).toHaveBeenCalledWith(
      "signed-access-token",
      expect.objectContaining({ issuer, audience }),
      undefined,
    );
  });

  it("fails closed when a configured Access Store binding cannot be read", async () => {
    const verifyToken = vi.fn(() => Promise.resolve({}));

    await expect(
      authenticateAccessRequest(
        new Request("https://dashboard.example.invalid/api/health", {
          headers: { "cf-access-jwt-assertion": "signed-access-token" },
        }),
        {
          ACCESS_TEAM_DOMAIN: issuer,
          ACCESS_POLICY_AUD: audience,
          ACCESS_TEAM_DOMAIN_STORE: {
            get: () => Promise.reject(new Error("store unavailable")),
          },
        },
        { verifyToken },
      ),
    ).rejects.toBeInstanceOf(AccessConfigurationError);
    expect(verifyToken).not.toHaveBeenCalled();
  });

  it("rejects an Authorization bearer without a Cloudflare Access JWT", async () => {
    const verifyToken = vi.fn(() => Promise.reject(new Error("unexpected")));
    const response = await handleAppRequest(
      new Request("https://dashboard.example.invalid/api/health", {
        headers: { authorization: "Bearer retired-credential" },
      }),
      {
        ACCESS_TEAM_DOMAIN: issuer,
        ACCESS_POLICY_AUD: audience,
      },
      { verifyToken },
    );

    expect(response.status).toBe(401);
    expect(await response.text()).toBe("Access denied");
    expect(verifyToken).not.toHaveBeenCalled();
  });

  it("requires Access before a relay bearer submission even when relay is enabled", async () => {
    const verifyToken = vi.fn(() => Promise.reject(new Error("unexpected")));
    const response = await handleAppRequest(
      new Request("https://dashboard.example.invalid/api/v1/relay", {
        method: "POST",
        headers: {
          authorization: "Bearer relay.test-credential",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          from: "sender@example.invalid",
          to: "recipient@example.invalid",
          subject: "test",
          text: "test",
        }),
      }),
      {
        ACCESS_TEAM_DOMAIN: issuer,
        ACCESS_POLICY_AUD: audience,
        RELAY_ENABLED: "true",
      },
      { verifyToken },
    );

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "authentication-required" },
    });
    expect(verifyToken).not.toHaveBeenCalled();
  });

  it("uses the Access JWT even when an unrelated Authorization header exists", async () => {
    const jwtPayload = { aud: audience, iss: issuer };
    const verifyToken = vi.fn(() => Promise.resolve(jwtPayload));

    await expect(
      authenticateAccessRequest(
        new Request("https://dashboard.example.invalid/api/health", {
          headers: {
            authorization: "Bearer unrelated-credential",
            "cf-access-jwt-assertion": "signed-access-token",
          },
        }),
        {
          ACCESS_TEAM_DOMAIN: issuer,
          ACCESS_POLICY_AUD: audience,
        },
        { verifyToken },
      ),
    ).resolves.toBe(jwtPayload);
    expect(verifyToken).toHaveBeenCalledOnce();
  });

  it("preserves ACCESS_ADMIN_IDENTITIES_STORE during API role resolution", async () => {
    const adminStore = {
      get: vi.fn(() => Promise.resolve("StoredAdmin@example.invalid")),
    };
    const verifyToken = vi.fn(() =>
      Promise.resolve({ email: "storedadmin@example.invalid", sub: "u1" }),
    );
    const db = {
      prepare: vi.fn(() => ({
        bind: vi.fn(() => ({
          first: vi.fn(() => Promise.resolve({ role: "viewer", assignment_count: 1 })),
        })),
      })),
    };

    const identity = await authenticateApiRequest(
      new Request("https://dashboard.example.invalid/api/v1/roles", {
        method: "GET",
        headers: { "cf-access-jwt-assertion": "signed-access-token" },
      }),
      {
        ACCESS_TEAM_DOMAIN: issuer,
        ACCESS_POLICY_AUD: audience,
        ACCESS_ADMIN_IDENTITIES_STORE: adminStore,
        DB: db as never,
      },
      { verifyToken },
    );

    expect(adminStore.get).toHaveBeenCalledOnce();
    expect(accessAuthorizationFromPayload(identity)).toMatchObject({
      identityKey: "storedadmin@example.invalid",
      role: "admin",
      source: "configured-admin",
    });
    expect(db.prepare).not.toHaveBeenCalled();
  });

  it("reuses a verified Access identity across nested handlers without re-verifying the JWT", async () => {
    const request = new Request("https://dashboard.example.invalid/api/v1/report-surface", {
      headers: { "cf-access-jwt-assertion": "signed-access-token" },
    });
    const verifyToken = vi.fn(() => Promise.resolve({ email: "user@example.invalid" }));
    const env = {
      ACCESS_TEAM_DOMAIN: issuer,
      ACCESS_POLICY_AUD: audience,
    };

    const first = await authenticateApiRequest(request, env, { verifyToken });
    const cachedOptions = withVerifiedAccessIdentity({ verifyToken }, request, first);
    const second = await authenticateAccessRequest(request, env, cachedOptions);

    expect(second).toBe(first);
    expect(verifyToken).toHaveBeenCalledTimes(1);
  });
});
