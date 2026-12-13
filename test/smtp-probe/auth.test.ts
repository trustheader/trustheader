import { exportJWK, generateKeyPair } from "jose";
import { describe, expect, it } from "vitest";
import {
  SMTP_PROBE_SIGNATURE_HEADERS,
  signatureInput,
} from "../../src/assessment/smtp-probe-client";
import {
  SMTP_PROBE_NONCE_RETENTION_SECONDS,
  verifySignedProbeRequest,
} from "../../src/smtp-probe/auth";

describe("SMTP probe request authentication", () => {
  it("retains nonces for at least 125 seconds to exceed the +/-60s timestamp window", () => {
    expect(SMTP_PROBE_NONCE_RETENTION_SECONDS).toBeGreaterThanOrEqual(125);
  });
  it("rejects altered, stale, future and replayed requests before downstream work", async () => {
    const { privateKey, publicKey } = await generateKeyPair("Ed25519");
    const publicJwk = await exportJWK(publicKey);
    const body = new TextEncoder().encode('{"invalid-json-until-authenticated":true}');
    const now = 1_788_393_600_000;
    const make = async (
      timestamp = String(Math.floor(now / 1000)),
      nonce = "AQEBAQEBAQEBAQEBAQEBAQ",
      keyId = "key-one",
    ) => {
      const input = { keyId, timestamp, nonce, body };
      const signature = await crypto.subtle.sign("Ed25519", privateKey, signatureInput(input));
      return new Headers({
        [SMTP_PROBE_SIGNATURE_HEADERS.scheme]: "signed-request-v1",
        [SMTP_PROBE_SIGNATURE_HEADERS.keyId]: input.keyId,
        [SMTP_PROBE_SIGNATURE_HEADERS.timestamp]: timestamp,
        [SMTP_PROBE_SIGNATURE_HEADERS.nonce]: nonce,
        [SMTP_PROBE_SIGNATURE_HEADERS.signature]: Buffer.from(signature).toString("base64url"),
      });
    };
    const nonces = new Set<string>();
    const options = {
      verifyingIdentities: {
        get: () =>
          Promise.resolve(
            JSON.stringify({
              version: "smtp-probe-verifying-identities.v1",
              keys: { "key-one": { tenantId: "tenant-one", publicJwk } },
            }),
          ),
      },
      now: () => now,
      reserveNonce: (principal: string, nonce: string) =>
        Promise.resolve(
          !nonces.has(`${principal}:${nonce}`) && !!nonces.add(`${principal}:${nonce}`),
        ),
    };

    await expect(verifySignedProbeRequest(await make(), body, options)).resolves.toMatchObject({
      tenantId: "tenant-one",
    });
    await expect(verifySignedProbeRequest(await make(), body, options)).rejects.toThrow("replay");
    await expect(
      verifySignedProbeRequest(
        await make(String(now / 1000 - 61), "AgICAgICAgICAgICAgICAg"),
        body,
        options,
      ),
    ).rejects.toThrow("timestamp");
    await expect(
      verifySignedProbeRequest(
        await make(String(now / 1000 + 61), "AwMDAwMDAwMDAwMDAwMDAw"),
        body,
        options,
      ),
    ).rejects.toThrow("timestamp");
    const altered = new TextEncoder().encode('{"invalid-json-until-authenticated":false}');
    await expect(
      verifySignedProbeRequest(await make(undefined, "BAQEBAQEBAQEBAQEBAQEBA"), altered, options),
    ).rejects.toThrow("signature");
    await expect(
      verifySignedProbeRequest(
        await make(undefined, "BQUFBQUFBQUFBQUFBQUFBQ", "constructor"),
        body,
        options,
      ),
    ).rejects.toThrow("signing key is unknown");
  });
});
