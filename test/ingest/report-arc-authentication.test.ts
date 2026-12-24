import { beforeAll, describe, expect, it } from "vitest";

import { INBOUND_MESSAGE_MAX_BYTES } from "../../src/ingest/inbound/admission";
import { verifyReportArcAuthentication } from "../../src/ingest/report-arc-authentication";
import type { Resolver } from "../../src/shared/resolver";
import {
  createReportArcAuthenticationFixture,
  type ReportArcAuthenticationFixture,
} from "../fixtures/ingest/report-arc-authentication";

let signedMessage: ReportArcAuthenticationFixture["signedMessage"];
let resolver: ReportArcAuthenticationFixture["resolver"];
let keyRecordWithPolicy: ReportArcAuthenticationFixture["keyRecordWithPolicy"];
let publicKeyRecord: string;

beforeAll(async () => {
  const fixture = await createReportArcAuthenticationFixture();
  signedMessage = fixture.signedMessage;
  resolver = fixture.resolver;
  keyRecordWithPolicy = fixture.keyRecordWithPolicy;
  publicKeyRecord = fixture.publicKeyRecord;
});

describe("report ARC authentication", () => {
  it("admits one reporter-aligned DMARC pass only after AMS and ARC-Seal verify", async () => {
    const raw = await signedMessage();
    const result = await verifyReportArcAuthentication(
      bytes(raw),
      "receiver.example.invalid",
      "2026-08-20T00:00:00.000Z",
      resolver(),
    );

    expect(result).toMatchObject({
      status: "verified-pass",
      evidence: {
        senderAuthentication: "pass",
        provenance: {
          source: "arc-sealed-receipt",
          observedAt: "2026-08-20T00:00:00.000Z",
        },
      },
    });
    expect(result.evidence.provenance?.sourceEventId).toMatch(/^arc-sha256:[0-9a-f]{64}$/u);
  });

  it("retains an explicitly sealed DMARC failure as excluded evidence", async () => {
    const result = await verifyReportArcAuthentication(
      bytes(await signedMessage({ dmarcResult: "fail" })),
      "receiver.example.invalid",
      "2026-08-20T00:00:00.000Z",
      resolver(),
    );

    expect(result.status).toBe("verified-fail");
    expect(result.evidence.senderAuthentication).toBe("fail");
  });

  it("preserves one leading space during relaxed body canonicalization", async () => {
    const result = await verifyReportArcAuthentication(
      bytes(await signedMessage({ body: " \tcontent  \r\n\r\n" })),
      "receiver.example.invalid",
      "2026-08-20T00:00:00.000Z",
      resolver(),
    );

    expect(result.status).toBe("verified-pass");
  });

  it("verifies a folded AAR through relaxed ARC-Seal canonicalization", async () => {
    const result = await verifyReportArcAuthentication(
      bytes(await signedMessage({ foldAar: true })),
      "receiver.example.invalid",
      "2026-08-20T00:00:00.000Z",
      resolver(),
    );

    expect(result.status).toBe("verified-pass");
  });

  it.each([
    ["duplicate ARC set", async () => duplicateArcSet(await signedMessage())],
    ["forged AAR", async () => (await signedMessage()).replace("dmarc=pass", "dmarc=fail")],
    [
      "tampered AMS signature",
      async () => tamperArcSignature(await signedMessage(), "ARC-Message-Signature"),
    ],
    [
      "tampered ARC-Seal signature",
      async () => tamperArcSignature(await signedMessage(), "ARC-Seal"),
    ],
    [
      "tampered body",
      async () => (await signedMessage()).replace("Synthetic Reporter", "Forged Reporter"),
    ],
    ["wrong sealer", async () => signedMessage({ signingDomain: "forger.example.invalid" })],
    ["wrong authserv-id", async () => signedMessage({ authservId: "forger.example.invalid" })],
    ["non-none first cv", async () => signedMessage({ cv: "pass" })],
    ["ambiguous verdict", async () => signedMessage({ duplicateDmarc: true })],
    [
      "extra unregistered DMARC verdict",
      async () => signedMessage({ extraUnregisteredDmarc: true }),
    ],
    ["mixed identity properties", async () => signedMessage({ identityShape: "mixed" })],
    ["duplicate header.from", async () => signedMessage({ identityShape: "duplicate" })],
    ["missing header.from", async () => signedMessage({ identityShape: "missing" })],
    ["misleading property order", async () => signedMessage({ identityShape: "ordered-last" })],
    ["From omitted from h=", async () => signedMessage({ omitFromFromSignedNames: true })],
    ["From listed in h= but absent", async () => signedMessage({ omitFromHeader: true })],
  ])("fails closed for %s", async (_label, createRaw) => {
    const result = await verifyReportArcAuthentication(
      bytes(await createRaw()),
      "receiver.example.invalid",
      "2026-08-20T00:00:00.000Z",
      resolver(),
    );
    expect(result).toEqual(unavailable());
  });

  it("treats a valid seal for another reporter domain as unknown evidence", async () => {
    const result = await verifyReportArcAuthentication(
      bytes(await signedMessage()),
      "different.example.invalid",
      "2026-08-20T00:00:00.000Z",
      resolver(),
    );
    expect(result).toEqual(unavailable());
  });

  it("fails closed when the ARC set is absent", async () => {
    const result = await verifyReportArcAuthentication(
      bytes(withoutArcSet(await signedMessage())),
      "receiver.example.invalid",
      "2026-08-20T00:00:00.000Z",
      resolver(),
    );
    expect(result).toEqual(unavailable());
  });

  it("does not expand an allowed maximum-size body while parsing bounded headers", async () => {
    const raw = new TrackingBytes(INBOUND_MESSAGE_MAX_BYTES);
    raw.fill(0x61);
    raw.set(bytes("From: reports@receiver.example.invalid\r\n\r\n"));

    const result = await verifyReportArcAuthentication(
      raw,
      "receiver.example.invalid",
      "2026-08-20T00:00:00.000Z",
      resolver(),
    );

    expect(result).toEqual(unavailable());
    expect(
      raw.subarrayCalls.filter(({ end }) => end !== undefined && end > 256 * 1024 + 4),
    ).toEqual([]);
  });

  it("verifies a maximum-size ARC body without a body-sized WebCrypto digest", async () => {
    const empty = await signedMessage({ body: "" });
    const raw = bytes(
      await signedMessage({
        body: "a".repeat(INBOUND_MESSAGE_MAX_BYTES - bytes(empty).byteLength),
      }),
    );
    expect(raw.byteLength).toBe(INBOUND_MESSAGE_MAX_BYTES);
    const boundedSubtle = new Proxy(crypto.subtle, {
      get(target, property) {
        if (property === "digest") {
          return (
            algorithm: Parameters<SubtleCrypto["digest"]>[0],
            data: Parameters<SubtleCrypto["digest"]>[1],
          ) => {
            const byteLength = ArrayBuffer.isView(data) ? data.byteLength : data.byteLength;
            if (byteLength > 256 * 1024) throw new Error("body-sized digest input");
            return target.digest(algorithm, data);
          };
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    const result = await verifyReportArcAuthentication(
      raw,
      "receiver.example.invalid",
      "2026-08-20T00:00:00.000Z",
      resolver(),
      { subtle: boundedSubtle },
    );

    expect(result.status).toBe("verified-pass");
  });

  it("does not use the sender-controlled Message-ID as identity", async () => {
    const first = await verifyReportArcAuthentication(
      bytes(await signedMessage({ messageId: "<one@receiver.example.invalid>" })),
      "receiver.example.invalid",
      "2026-08-20T00:00:00.000Z",
      resolver(),
    );
    const second = await verifyReportArcAuthentication(
      bytes(await signedMessage({ messageId: "<two@receiver.example.invalid>" })),
      "receiver.example.invalid",
      "2026-08-20T00:00:00.000Z",
      resolver(),
    );
    expect([first.status, second.status]).toEqual(["verified-pass", "verified-pass"]);
  });

  it("fails closed when DNS or key parsing is unavailable", async () => {
    const raw = bytes(await signedMessage());
    const unavailableResolver: Resolver = {
      query: () => Promise.reject(new Error("DNS unavailable")),
    };
    expect(
      await verifyReportArcAuthentication(
        raw,
        "receiver.example.invalid",
        "2026-08-20T00:00:00.000Z",
        unavailableResolver,
      ),
    ).toEqual(unavailable());
  });

  it("does not turn a literal quoted DNS key into evidence for an ARC pass", async () => {
    const result = await verifyReportArcAuthentication(
      bytes(await signedMessage()),
      "receiver.example.invalid",
      "2026-08-20T00:00:00.000Z",
      resolver(`"${publicKeyRecord}"`),
    );

    expect(result).toEqual(unavailable());
  });

  it("rejects a DKIM key whose version tag is not first", async () => {
    const result = await verifyReportArcAuthentication(
      bytes(await signedMessage()),
      "receiver.example.invalid",
      "2026-08-20T00:00:00.000Z",
      resolver(`h=sha256; ${publicKeyRecord}`),
    );

    expect(result).toEqual(unavailable());
  });

  it("fails closed when the AMS names no supported key query method", async () => {
    const result = await verifyReportArcAuthentication(
      bytes(await signedMessage({ amsQuery: "not-supported" })),
      "receiver.example.invalid",
      "2026-08-20T00:00:00.000Z",
      resolver(),
    );

    expect(result).toEqual(unavailable());
  });

  it.each([
    ["unsupported hash", "h=sha1"],
    ["wrong service", "s=other"],
    ["empty hash list", "h="],
    ["empty service list", "s="],
  ])("fails closed for a DKIM key with %s", async (_label, policy) => {
    const result = await verifyReportArcAuthentication(
      bytes(await signedMessage()),
      "receiver.example.invalid",
      "2026-08-20T00:00:00.000Z",
      resolver(keyRecordWithPolicy(policy)),
    );
    expect(result).toEqual(unavailable());
  });

  it.each([["h=sha1:sha256; s=email"], ["h=sha256; s=*"]])(
    "accepts a DKIM key whose optional policies permit ARC email verification",
    async (policy) => {
      const result = await verifyReportArcAuthentication(
        bytes(await signedMessage()),
        "receiver.example.invalid",
        "2026-08-20T00:00:00.000Z",
        resolver(keyRecordWithPolicy(policy)),
      );
      expect(result.status).toBe("verified-pass");
    },
  );

  it("verifies the highest Cloudflare-sealed ARC instance (i=max) on multi-hop chains", async () => {
    const raw = await signedMessage({ priorHop: true });
    const result = await verifyReportArcAuthentication(
      bytes(raw),
      "receiver.example.invalid",
      "2026-08-20T00:00:00.000Z",
      resolver(),
    );

    expect(result.status).toBe("verified-pass");
    expect(result.evidence.senderAuthentication).toBe("pass");
  });

  it("requires a shared registrable domain for a non-exact ARC match", async () => {
    const raw = await signedMessage({ headerFromDomain: "mail.receiver.example.invalid" });
    const check = (domain: string) =>
      verifyReportArcAuthentication(bytes(raw), domain, "2026-08-20T00:00:00.000Z", resolver(), {
        loadPublicSuffixIndex: async () => ({
          organisationalDomain: (value: string) =>
            value.endsWith(".receiver.example.invalid") ? "receiver.example.invalid" : null,
        }),
      });
    expect((await check("reports.receiver.example.invalid")).status).toBe("verified-pass");
    expect((await check("example.invalid")).status).toBe("unavailable");
  });

  it("permits organisational-domain alignment between header.from and reporter email with a warning", async () => {
    const raw = await signedMessage({ headerFromDomain: "mail.receiver.example.invalid" });
    const result = await verifyReportArcAuthentication(
      bytes(raw),
      "receiver.example.invalid",
      "2026-08-20T00:00:00.000Z",
      resolver(),
      {
        loadPublicSuffixIndex: async () => ({
          organisationalDomain: () => "receiver.example.invalid",
        }),
      },
    );

    expect(result.status).toBe("verified-pass");
    expect(result.evidence.senderAuthentication).toBe("pass");
    expect(result.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "arc-reporter-organisational-alignment" }),
      ]),
    );
  });

  it("rejects oversized ARC headers and tag values before key lookup", async () => {
    const raw = await signedMessage();
    for (const padding of [9_000, 20_000]) {
      const oversizedTag = `; x=${"a".repeat(padding)}`;
      const withOversizedSeal = raw.replace("ARC-Seal: i=1;", `ARC-Seal: i=1${oversizedTag};`);
      let dnsCalls = 0;
      const countingResolver: Resolver = {
        query: async (...args) => {
          dnsCalls += 1;
          return resolver().query(...args);
        },
      };

      const result = await verifyReportArcAuthentication(
        bytes(withOversizedSeal),
        "receiver.example.invalid",
        "2026-08-20T00:00:00.000Z",
        countingResolver,
      );

      expect(result).toEqual(unavailable());
      expect(dnsCalls).toBe(0);
    }
  });

  it("parses ARC tags with long interior whitespace runs in linear time", async () => {
    for (const lines of [100, 300]) {
      const foldedWhitespace = `\r\n ${" ".repeat(69)}`.repeat(lines);
      const raw = `From: reports@receiver.example.invalid\r\nARC-Seal: i=1; b=x${foldedWhitespace}y\r\n\r\nbody\r\n`;

      const started = performance.now();
      const result = await verifyReportArcAuthentication(
        bytes(raw),
        "receiver.example.invalid",
        "2026-08-20T00:00:00.000Z",
        resolver(),
      );
      const elapsedMs = performance.now() - started;

      expect(result).toEqual(unavailable());
      expect(elapsedMs).toBeLessThan(100);
    }
  });
});

function duplicateArcSet(raw: string): string {
  const lines = raw.split("\r\n");
  return `${lines.slice(0, 3).join("\r\n")}\r\n${raw}`;
}

function withoutArcSet(raw: string): string {
  return raw.split("\r\n").slice(3).join("\r\n");
}

function tamperArcSignature(raw: string, headerName: string): string {
  const headerStart = raw.indexOf(`${headerName}:`);
  const headerEnd = raw.indexOf("\r\n", headerStart);
  const signatureStart = raw.indexOf("; b=", headerStart) + 4;
  if (headerStart < 0 || headerEnd < 0 || signatureStart < 4 || signatureStart >= headerEnd) {
    throw new Error("synthetic ARC signature is missing");
  }
  const replacement = raw[signatureStart] === "A" ? "B" : "A";
  return `${raw.slice(0, signatureStart)}${replacement}${raw.slice(signatureStart + 1)}`;
}

function unavailable() {
  return {
    status: "unavailable",
    evidence: {
      provenance: null,
      senderAuthentication: "unknown",
      spfAligned: null,
      dkimAligned: null,
      reasonCode: "email-routing-receipt-unavailable",
    },
  };
}

function bytes(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

class TrackingBytes extends Uint8Array {
  readonly subarrayCalls: { readonly begin: number; readonly end: number | undefined }[] = [];

  static get [Symbol.species](): Uint8ArrayConstructor {
    return Uint8Array;
  }

  override subarray(begin = 0, end?: number): Uint8Array<ArrayBuffer> {
    this.subarrayCalls.push({ begin, end });
    return super.subarray(begin, end);
  }
}
