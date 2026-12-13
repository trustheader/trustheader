import { exportJWK, generateKeyPair } from "jose";
import { describe, expect, it, vi } from "vitest";
import { SMTP_PROBE_CONTRACT_VERSION, type SmtpProbeRequestV1 } from "../../src/assessment/prober";
import {
  createSignedSmtpProberClient,
  SMTP_PROBE_SIGNATURE_HEADERS,
  signatureInput,
} from "../../src/assessment/smtp-probe-client";

describe("signed SMTP probe client", () => {
  it("signs the exact raw body and rejects oversized responses", async () => {
    const { privateKey, publicKey } = await generateKeyPair("Ed25519", { extractable: true });
    const privateJwk = await exportJWK(privateKey);
    const fetch = vi.fn(async (request: Request) => {
      const body = new Uint8Array(await request.arrayBuffer());
      const keyId = request.headers.get(SMTP_PROBE_SIGNATURE_HEADERS.keyId) ?? "";
      const timestamp = request.headers.get(SMTP_PROBE_SIGNATURE_HEADERS.timestamp) ?? "";
      const nonce = request.headers.get(SMTP_PROBE_SIGNATURE_HEADERS.nonce) ?? "";
      const signature = decode(request.headers.get(SMTP_PROBE_SIGNATURE_HEADERS.signature) ?? "");
      await expect(
        crypto.subtle.verify(
          "Ed25519",
          publicKey,
          signature,
          signatureInput({ keyId, timestamp, nonce, body }),
        ),
      ).resolves.toBe(true);
      return Response.json(result(JSON.parse(new TextDecoder().decode(body))));
    });
    const client = createSignedSmtpProberClient({
      service: { fetch },
      signingIdentities: {
        get: () =>
          Promise.resolve(
            JSON.stringify({
              version: "smtp-probe-signing-identities.v1",
              activeKeyId: "key-one",
              keys: { "key-one": { tenantId: "tenant-one", privateJwk } },
            }),
          ),
      },
      tenantId: "tenant-one",
      now: () => 1_788_393_600_000,
      nonce: () => new Uint8Array(16).fill(7),
    });

    await expect(client.probe(probeRequest())).resolves.toMatchObject({ status: "completed" });
    expect(fetch).toHaveBeenCalledOnce();

    const oversized = createSignedSmtpProberClient({
      service: { fetch: () => Promise.resolve(new Response("x".repeat(64 * 1024 + 1))) },
      signingIdentities: {
        get: () =>
          Promise.resolve(
            JSON.stringify({
              version: "smtp-probe-signing-identities.v1",
              activeKeyId: "key-one",
              keys: { "key-one": { tenantId: "tenant-one", privateJwk } },
            }),
          ),
      },
      tenantId: "tenant-one",
    });
    await expect(oversized.probe(probeRequest())).rejects.toThrow("response exceeds");
  });

  it("applies an internal response deadline when the caller supplies no signal", async () => {
    const { privateKey } = await generateKeyPair("Ed25519", { extractable: true });
    const privateJwk = await exportJWK(privateKey);
    const deadline = new AbortController();
    const timeoutSignal = vi.fn(() => deadline.signal);
    let observedSignal: AbortSignal | undefined;
    const client = createSignedSmtpProberClient({
      service: {
        fetch: async (request) => {
          expect(request).toBeInstanceOf(Request);
          const probeRequest = request as Request;
          observedSignal = probeRequest.signal;
          return Response.json(result(JSON.parse(await probeRequest.text())));
        },
      },
      signingIdentities: {
        get: () =>
          Promise.resolve(
            JSON.stringify({
              version: "smtp-probe-signing-identities.v1",
              activeKeyId: "key-one",
              keys: { "key-one": { tenantId: "tenant-one", privateJwk } },
            }),
          ),
      },
      tenantId: "tenant-one",
      timeoutSignal,
    });

    await expect(client.probe(probeRequest())).resolves.toMatchObject({ status: "completed" });
    expect(timeoutSignal).toHaveBeenCalledOnce();
    expect(observedSignal?.aborted).toBe(false);
    deadline.abort();
    expect(observedSignal?.aborted).toBe(true);
  });

  it("classifies 403 target-not-authorized as a typed unavailable error rather than a generic check error", async () => {
    const { privateKey } = await generateKeyPair("Ed25519", { extractable: true });
    const privateJwk = await exportJWK(privateKey);
    const client = createSignedSmtpProberClient({
      service: {
        fetch: () =>
          Promise.resolve(
            Response.json({ error: { code: "target-not-authorized" } }, { status: 403 }),
          ),
      },
      signingIdentities: {
        get: () =>
          Promise.resolve(
            JSON.stringify({
              version: "smtp-probe-signing-identities.v1",
              activeKeyId: "key-one",
              keys: { "key-one": { tenantId: "tenant-one", privateJwk } },
            }),
          ),
      },
      tenantId: "tenant-one",
    });

    await expect(client.probe(probeRequest())).rejects.toMatchObject({
      name: "SmtpProbeStaleTargetError",
    });
  });
});

function probeRequest(): SmtpProbeRequestV1 {
  return {
    version: SMTP_PROBE_CONTRACT_VERSION,
    requestId: "00000000-0000-4000-8000-000000000001",
    target: { policyDomain: "example.invalid", mxHost: "mx.example.invalid", port: 25 },
    clientHelloName: "probe.example.invalid",
    tlsaRecords: [{ usage: 3, selector: 1, matchingType: 1, associationData: "ab".repeat(32) }],
  };
}

function result(request: SmtpProbeRequestV1) {
  return {
    version: SMTP_PROBE_CONTRACT_VERSION,
    requestId: request.requestId,
    target: request.target,
    status: "completed",
    startedAt: "2026-09-03T00:00:00.000Z",
    completedAt: "2026-09-03T00:00:01.000Z",
    starttls: { advertised: true, negotiated: true, replyCode: 220, failure: null },
    tls: {
      version: "TLSv1.3",
      cipher: "TLS_TEST",
      peerNameMatched: true,
      peerCertificates: [
        {
          position: 0,
          subject: "CN=mx",
          issuer: "CN=issuer",
          serialNumber: "01",
          notBefore: "2026-09-01T00:00:00.000Z",
          notAfter: "2026-10-01T00:00:00.000Z",
          sha256Fingerprint: "cd".repeat(32),
          spkiSha256: "ab".repeat(32),
        },
      ],
      leafExpiresAt: "2026-10-01T00:00:00.000Z",
    },
    tlsa: { status: "matched", dnssecValidated: true, matchedRecordIndexes: [0], detail: null },
    error: null,
  };
}

function decode(value: string): Uint8Array {
  return Uint8Array.from(Buffer.from(value, "base64url"));
}
