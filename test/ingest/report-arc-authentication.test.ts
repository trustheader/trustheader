import { beforeAll, describe, expect, it } from "vitest";

import { INBOUND_MESSAGE_MAX_BYTES } from "../../src/ingest/inbound/admission";
import { verifyReportArcAuthentication } from "../../src/ingest/report-arc-authentication";
import type { Resolver } from "../../src/shared/resolver";

let keyPair: CryptoKeyPair;
let publicKeyRecord: string;

beforeAll(async () => {
  keyPair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 1024,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const exported = (await crypto.subtle.exportKey("spki", keyPair.publicKey)) as ArrayBuffer;
  publicKeyRecord = `v=DKIM1; k=rsa; p=${base64(new Uint8Array(exported))}`;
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

  it.each([
    ["forged AAR", async () => (await signedMessage()).replace("dmarc=pass", "dmarc=fail")],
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
      bytes(`From: reports@receiver.example.invalid\r\n\r\n${aggregateXml()}\r\n`),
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
      resolver(`${policy}; ${publicKeyRecord}`),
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
        resolver(`${policy}; ${publicKeyRecord}`),
      );
      expect(result.status).toBe("verified-pass");
    },
  );
});

async function signedMessage(
  options: {
    readonly dmarcResult?: "pass" | "fail";
    readonly signingDomain?: string;
    readonly authservId?: string;
    readonly cv?: "none" | "pass";
    readonly duplicateDmarc?: boolean;
    readonly extraUnregisteredDmarc?: boolean;
    readonly identityShape?: "mixed" | "duplicate" | "missing" | "ordered-last";
    readonly messageId?: string;
    readonly omitFromFromSignedNames?: boolean;
    readonly omitFromHeader?: boolean;
    readonly body?: string;
  } = {},
): Promise<string> {
  const domain = options.signingDomain ?? "cloudflare-email.net";
  const authserv = options.authservId ?? "mx.cloudflare.net";
  const dmarc = options.dmarcResult ?? "pass";
  const messageId = options.messageId ?? "<report@receiver.example.invalid>";
  const body = options.body ?? `${aggregateXml()}\r\n`;
  const ordinary = [
    "From: reports@receiver.example.invalid\r\n",
    "To: token@reports.example.invalid\r\n",
    "Subject: Aggregate report\r\n",
    "Date: Thu, 20 Aug 2026 00:00:00 +0000\r\n",
    `Message-ID: ${messageId}\r\n`,
    "MIME-Version: 1.0\r\n",
    "Content-Type: application/xml\r\n",
  ].filter((header) => !options.omitFromHeader || !header.toLowerCase().startsWith("from:"));
  const bodyHash = base64(
    new Uint8Array(await crypto.subtle.digest("SHA-256", bytes(relaxedBody(body)))),
  );
  const signedNames = [
    "from",
    "to",
    "subject",
    "date",
    "message-id",
    "mime-version",
    "content-type",
  ].filter((name) => !options.omitFromFromSignedNames || name !== "from");
  const h = signedNames.join(":");
  const amsPrefix = `ARC-Message-Signature: i=1; a=rsa-sha256; c=relaxed/relaxed; d=${domain}; s=test; h=${h}; bh=${bodyHash}; b=`;
  const signedOrdinary = signedNames.flatMap((name) => {
    const header = ordinary.find(
      (candidate) => candidate.slice(0, candidate.indexOf(":")).toLowerCase() === name,
    );
    return header === undefined ? [] : [header];
  });
  const amsSignature = await sign(
    `${signedOrdinary.map(relaxed).join("")}${relaxed(`${amsPrefix}\r\n`).slice(0, -2)}`,
  );
  const ams = `${amsPrefix}${amsSignature}\r\n`;
  const duplicate = options.duplicateDmarc
    ? "; dmarc=pass header.from=receiver.example.invalid"
    : "";
  const unregistered = options.extraUnregisteredDmarc
    ? "; dmarc=neutral header.from=receiver.example.invalid"
    : "";
  const identity =
    options.identityShape === "mixed"
      ? "header.from=receiver.example.invalid smtp.mailfrom=other.example.invalid"
      : options.identityShape === "duplicate"
        ? "header.from=receiver.example.invalid header.from=receiver.example.invalid"
        : options.identityShape === "missing"
          ? "smtp.mailfrom=receiver.example.invalid"
          : options.identityShape === "ordered-last"
            ? "smtp.mailfrom=other.example.invalid header.from=receiver.example.invalid"
            : "header.from=receiver.example.invalid";
  const aar = `ARC-Authentication-Results: i=1; ${authserv}; dmarc=${dmarc} ${identity}${duplicate}${unregistered}; spf=pass smtp.mailfrom=reports@receiver.example.invalid\r\n`;
  const sealPrefix = `ARC-Seal: i=1; a=rsa-sha256; d=${domain}; s=test; cv=${options.cv ?? "none"}; b=`;
  const sealSignature = await sign(
    `${relaxed(aar)}${relaxed(ams)}${relaxed(`${sealPrefix}\r\n`).slice(0, -2)}`,
  );
  return `${aar}${ams}${sealPrefix}${sealSignature}\r\n${ordinary.join("")}\r\n${body}`;
}

async function sign(value: string): Promise<string> {
  return base64(
    new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keyPair.privateKey, bytes(value))),
  );
}

function relaxed(header: string): string {
  const colon = header.indexOf(":");
  const name = header.slice(0, colon).toLowerCase();
  const value = header
    .slice(colon + 1, -2)
    .replace(/\r\n[\t ]+/gu, " ")
    .replace(/[\t ]+/gu, " ")
    .trim();
  return `${name}:${value}\r\n`;
}

function relaxedBody(body: string): string {
  const lines = body
    .split("\r\n")
    .map((line) => line.replace(/[\t ]+$/gu, "").replace(/[\t ]+/gu, " "));
  while (lines.at(-1) === "") lines.pop();
  return lines.length === 0 ? "" : `${lines.join("\r\n")}\r\n`;
}

function resolver(keyRecord = publicKeyRecord): Resolver {
  return {
    query: () =>
      Promise.resolve({
        transport: "json" as const,
        resolver: "primary" as const,
        message: {
          Status: 0,
          Answer: [
            {
              name: "test._domainkey.cloudflare-email.net",
              type: 16,
              TTL: 300,
              data: JSON.stringify(keyRecord),
            },
          ],
        },
      }),
  };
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

function base64(value: Uint8Array): string {
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function aggregateXml(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<feedback>
  <report_metadata><org_name>Synthetic Reporter</org_name><email>reports@receiver.example.invalid</email><report_id>arc-report</report_id><date_range><begin>1776556800</begin><end>1776643200</end></date_range></report_metadata>
  <policy_published><domain>example.invalid</domain><p>reject</p></policy_published>
  <record><row><source_ip>192.0.2.1</source_ip><count>1</count><policy_evaluated><disposition>reject</disposition><dkim>pass</dkim><spf>pass</spf></policy_evaluated></row><identifiers><header_from>example.invalid</header_from></identifiers><auth_results/></record>
</feedback>`;
}
