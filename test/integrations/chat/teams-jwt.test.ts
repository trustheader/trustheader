import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { describe, expect, it, vi } from "vitest";

import {
  createBotConnectorTokenVerifier,
  verifyTeamsJwt,
} from "../../../src/integrations/chat/teams-jwt";

describe("Teams Bot Connector JWT verification", () => {
  it.each(["metadata", "keys"] as const)(
    "rejects %s 302, TypeError, and timeout without a follow-up",
    async (site) => {
      const { privateKey } = await generateKeyPair("RS256");
      const token = await botToken(privateKey);
      const metadata = Response.json({
        issuer: "https://api.botframework.com",
        jwks_uri: "https://login.botframework.com/v1/.well-known/keys",
        id_token_signing_alg_values_supported: ["RS256"],
      });
      for (const [kind, failure] of [
        [
          "302",
          () =>
            Promise.resolve(
              new Response(null, {
                status: 302,
                headers: { location: "https://other.example.invalid/keys" },
              }),
            ),
        ],
        ["TypeError", () => Promise.reject(new TypeError("request rejected"))],
        ["timeout", () => Promise.reject(new DOMException("Timed out", "TimeoutError"))],
      ] as const) {
        const fetcher = vi.fn<typeof fetch>((input, init) => {
          expect(init).toMatchObject({ redirect: "manual", signal: expect.any(AbortSignal) });
          if (site === "keys" && String(input).endsWith("openidconfiguration"))
            return Promise.resolve(metadata.clone());
          return failure();
        });
        const verifier = createBotConnectorTokenVerifier(fetcher);
        const request = { token, audience: "app-test", now: new Date("2026-08-25T20:00:00.000Z") };
        const expected =
          kind === "302"
            ? site === "metadata"
              ? "Teams OpenID metadata is unavailable"
              : "Teams signing keys are unavailable"
            : kind === "TypeError"
              ? "request rejected"
              : "Timed out";
        await expect(verifier(request)).rejects.toThrow(expected);
        expect(fetcher).toHaveBeenCalledTimes(site === "metadata" ? 1 : 2);
      }
    },
  );

  it("fetches both 200 documents with bounded manual requests", async () => {
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    const token = await botToken(privateKey);
    const publicJwk = await exportJWK(publicKey);
    const fetcher = vi.fn<typeof fetch>((input, init) => {
      expect(init).toMatchObject({ redirect: "manual", signal: expect.any(AbortSignal) });
      return Promise.resolve(
        String(input).endsWith("openidconfiguration")
          ? Response.json({
              issuer: "https://api.botframework.com",
              jwks_uri: "https://login.botframework.com/v1/.well-known/keys",
              id_token_signing_alg_values_supported: ["RS256"],
            })
          : Response.json({ keys: [{ ...publicJwk, kid: "test-key", endorsements: ["msteams"] }] }),
      );
    });
    await expect(
      createBotConnectorTokenVerifier(fetcher)({
        token,
        audience: "app-test",
        now: new Date("2026-08-25T20:00:00.000Z"),
      }),
    ).resolves.toMatchObject({ serviceUrl: "https://smba.example.invalid/" });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it("accepts a correctly signed token and returns only the authenticated service URL", async () => {
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    const token = await botToken(privateKey);
    await expect(
      verifyTeamsJwt(token, {
        audience: "app-test",
        now: new Date("2026-08-25T20:00:00.000Z"),
        resolveKey: async () => ({ key: publicKey, endorsements: ["msteams"] }),
      }),
    ).resolves.toEqual({ serviceUrl: "https://smba.example.invalid/", endorsements: ["msteams"] });
  });

  it.each([
    ["issuer", { issuer: "https://issuer.example.invalid" }],
    ["audience", { audience: "other-app" }],
    ["expiry", { expiresAt: "2026-08-25T19:54:59.000Z" }],
  ])("rejects the wrong %s", async (_case, overrides) => {
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    const token = await botToken(privateKey, overrides);
    await expect(
      verifyTeamsJwt(token, {
        audience: "app-test",
        now: new Date("2026-08-25T20:00:00.000Z"),
        resolveKey: async () => ({ key: publicKey, endorsements: ["msteams"] }),
      }),
    ).rejects.toThrow();
  });

  it("rejects a token signed by a different key and a key without the Teams endorsement", async () => {
    const signer = await generateKeyPair("RS256");
    const other = await generateKeyPair("RS256");
    const token = await botToken(signer.privateKey);
    await expect(
      verifyTeamsJwt(token, {
        audience: "app-test",
        now: new Date("2026-08-25T20:00:00.000Z"),
        resolveKey: async () => ({ key: other.publicKey, endorsements: ["msteams"] }),
      }),
    ).rejects.toThrow();
    await expect(
      verifyTeamsJwt(token, {
        audience: "app-test",
        now: new Date("2026-08-25T20:00:00.000Z"),
        resolveKey: async () => ({ key: signer.publicKey, endorsements: [] }),
      }),
    ).rejects.toThrow();
  });

  it("coalesces cold-cache refreshes and does not amplify an unknown key ID", async () => {
    const { privateKey } = await generateKeyPair("RS256");
    const token = await botToken(privateKey);
    const requests: string[] = [];
    const fetcher = (async (input: RequestInfo | URL) => {
      const url = String(input);
      requests.push(url);
      if (url.endsWith("openidconfiguration")) {
        return Response.json({
          issuer: "https://api.botframework.com",
          jwks_uri: "https://login.botframework.com/v1/.well-known/keys",
          id_token_signing_alg_values_supported: ["RS256"],
        });
      }
      return Response.json({
        keys: [
          {
            kty: "RSA",
            alg: "RS256",
            kid: "different-key",
            n: "test-modulus",
            e: "AQAB",
            endorsements: ["msteams"],
          },
        ],
      });
    }) as typeof fetch;
    const verifier = createBotConnectorTokenVerifier(fetcher);
    const input = {
      token,
      audience: "app-test",
      now: new Date("2026-08-25T20:00:00.000Z"),
    };

    const results = await Promise.allSettled(Array.from({ length: 8 }, () => verifier(input)));

    expect(results.every((result) => result.status === "rejected")).toBe(true);
    expect(requests).toEqual([
      "https://login.botframework.com/v1/.well-known/openidconfiguration",
      "https://login.botframework.com/v1/.well-known/keys",
    ]);
    await expect(verifier(input)).rejects.toThrow("Teams JWT key is unavailable");
    expect(requests).toHaveLength(2);
  });

  it("skips malformed keys and accepts a usable RSA key without an alg field", async () => {
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    const token = await botToken(privateKey);
    const publicJwk = await exportJWK(publicKey);
    const fetcher = (async (input: RequestInfo | URL) => {
      if (String(input).endsWith("openidconfiguration")) {
        return Response.json({
          issuer: "https://api.botframework.com",
          jwks_uri: "https://login.botframework.com/v1/.well-known/keys",
          id_token_signing_alg_values_supported: ["RS256"],
        });
      }
      return Response.json({
        keys: [{ broken: true }, { ...publicJwk, kid: "test-key", endorsements: ["msteams"] }],
      });
    }) as typeof fetch;

    await expect(
      createBotConnectorTokenVerifier(fetcher)({
        token,
        audience: "app-test",
        now: new Date("2026-08-25T20:00:00.000Z"),
      }),
    ).resolves.toMatchObject({ serviceUrl: "https://smba.example.invalid/" });
  });

  it("bounds key fetches and negative-caches refresh failures", async () => {
    const { privateKey } = await generateKeyPair("RS256");
    const token = await botToken(privateKey);
    const signals: AbortSignal[] = [];
    const fetcher = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.signal instanceof AbortSignal) signals.push(init.signal);
      return new Response(null, { status: 503 });
    }) as typeof fetch;
    const verifier = createBotConnectorTokenVerifier(fetcher);
    const input = {
      token,
      audience: "app-test",
      now: new Date("2026-08-25T20:00:00.000Z"),
    };

    await expect(verifier(input)).rejects.toThrow(/metadata/u);
    await expect(verifier(input)).rejects.toThrow(/temporarily unavailable/u);
    expect(signals).toHaveLength(1);
  });

  it.each(["metadata", "keys"] as const)(
    "rejects an oversized %s document before parsing it",
    async (oversizedDocument) => {
      const { privateKey } = await generateKeyPair("RS256");
      const token = await botToken(privateKey);
      let declaredBodyCanceled = false;
      const fetcher = (async (input: RequestInfo | URL) => {
        const metadata = String(input).endsWith("openidconfiguration");
        if (metadata && oversizedDocument === "metadata") {
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode("{}"));
              },
              cancel() {
                declaredBodyCanceled = true;
              },
            }),
            { headers: { "content-length": String(70 * 1024) } },
          );
        }
        if (metadata) {
          return Response.json({
            issuer: "https://api.botframework.com",
            jwks_uri: "https://login.botframework.com/v1/.well-known/keys",
            id_token_signing_alg_values_supported: ["RS256"],
          });
        }
        return Response.json({ keys: [], padding: "x".repeat(70 * 1024) });
      }) as typeof fetch;

      await expect(
        createBotConnectorTokenVerifier(fetcher)({
          token,
          audience: "app-test",
          now: new Date("2026-08-25T20:00:00.000Z"),
        }),
      ).rejects.toThrow(/too large/u);
      expect(declaredBodyCanceled).toBe(oversizedDocument === "metadata");
    },
  );
});

async function botToken(
  privateKey: CryptoKey,
  overrides: { issuer?: string; audience?: string; expiresAt?: string } = {},
) {
  const issuedAt = Math.floor(new Date("2026-08-25T19:59:00.000Z").valueOf() / 1000);
  const expiresAt = Math.floor(
    new Date(overrides.expiresAt ?? "2026-08-25T20:01:00.000Z").valueOf() / 1000,
  );
  return new SignJWT({ serviceurl: "https://smba.example.invalid/" })
    .setProtectedHeader({ alg: "RS256", kid: "test-key" })
    .setIssuer(overrides.issuer ?? "https://api.botframework.com")
    .setAudience(overrides.audience ?? "app-test")
    .setIssuedAt(issuedAt)
    .setNotBefore(issuedAt)
    .setExpirationTime(expiresAt)
    .sign(privateKey);
}
