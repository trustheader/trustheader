import type { Resolver } from "../../../src/shared/resolver";

export interface SignedReportArcMessageOptions {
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
  readonly amsQuery?: string;
  readonly foldAar?: boolean;
  readonly reporterEmail?: string;
  readonly reportId?: string;
  readonly headerFromDomain?: string;
  readonly priorHop?: boolean;
}

export interface ReportArcAuthenticationFixture {
  readonly publicKeyRecord: string;
  readonly signedMessage: (options?: SignedReportArcMessageOptions) => Promise<string>;
  readonly resolver: (keyRecord?: string) => Resolver;
  readonly keyRecordWithPolicy: (policy: string) => string;
}

export async function createReportArcAuthenticationFixture(): Promise<ReportArcAuthenticationFixture> {
  const keyPair = (await crypto.subtle.generateKey(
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
  const publicKeyRecord = `v=DKIM1; k=rsa; p=${base64(new Uint8Array(exported))}`;

  async function sign(value: string): Promise<string> {
    return base64(
      new Uint8Array(
        await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keyPair.privateKey, bytes(value)),
      ),
    );
  }

  async function signedMessage(options: SignedReportArcMessageOptions = {}): Promise<string> {
    const domain = options.signingDomain ?? "cloudflare-email.net";
    const authserv = options.authservId ?? "mx.cloudflare.net";
    const dmarc = options.dmarcResult ?? "pass";
    const headerFromDomain = options.headerFromDomain ?? "receiver.example.invalid";
    const messageId = options.messageId ?? `<report@${headerFromDomain}>`;
    const body = options.body ?? `${aggregateXml(options)}\r\n`;
    const ordinary = [
      `From: reports@${headerFromDomain}\r\n`,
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
    const amsQuery = options.amsQuery === undefined ? "" : ` q=${options.amsQuery};`;
    const instance = options.priorHop ? 2 : 1;
    const priorAar = options.priorHop
      ? `ARC-Authentication-Results: i=1; relay.forwarder.example.invalid; dmarc=pass header.from=${headerFromDomain}\r\n`
      : "";
    const priorAms = options.priorHop
      ? `ARC-Message-Signature: i=1; a=rsa-sha256; c=relaxed/relaxed; d=forwarder.example.invalid; s=fwd; h=${h}; bh=${bodyHash}; b=${await sign("prior-ams")}\r\n`
      : "";
    const priorSeal = options.priorHop
      ? `ARC-Seal: i=1; a=rsa-sha256; d=forwarder.example.invalid; s=fwd; cv=none; b=${await sign("prior-seal")}\r\n`
      : "";
    const amsPrefix = `ARC-Message-Signature: i=${String(instance)}; a=rsa-sha256; c=relaxed/relaxed; d=${domain}; s=test;${amsQuery} h=${h}; bh=${bodyHash}; b=`;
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
    const duplicate = options.duplicateDmarc ? `; dmarc=pass header.from=${headerFromDomain}` : "";
    const unregistered = options.extraUnregisteredDmarc
      ? `; dmarc=neutral header.from=${headerFromDomain}`
      : "";
    const identity =
      options.identityShape === "mixed"
        ? `header.from=${headerFromDomain} smtp.mailfrom=other.example.invalid`
        : options.identityShape === "duplicate"
          ? `header.from=${headerFromDomain} header.from=${headerFromDomain}`
          : options.identityShape === "missing"
            ? `smtp.mailfrom=${headerFromDomain}`
            : options.identityShape === "ordered-last"
              ? `smtp.mailfrom=other.example.invalid header.from=${headerFromDomain}`
              : `header.from=${headerFromDomain}`;
    const aarPrefix = options.foldAar
      ? `ARC-Authentication-Results: i=${String(instance)};\r\n `
      : `ARC-Authentication-Results: i=${String(instance)}; `;
    const aar = `${aarPrefix}${authserv}; dmarc=${dmarc} ${identity}${duplicate}${unregistered}; spf=pass smtp.mailfrom=reports@${headerFromDomain}\r\n`;
    const cv = options.cv ?? (options.priorHop ? "pass" : "none");
    const sealPrefix = `ARC-Seal: i=${String(instance)}; a=rsa-sha256; d=${domain}; s=test; cv=${cv}; b=`;
    const priorChain = options.priorHop
      ? `${relaxed(priorAar)}${relaxed(priorAms)}${relaxed(priorSeal)}`
      : "";
    const sealSignature = await sign(
      `${priorChain}${relaxed(aar)}${relaxed(ams)}${relaxed(`${sealPrefix}\r\n`).slice(0, -2)}`,
    );
    return `${aar}${ams}${sealPrefix}${sealSignature}\r\n${priorAar}${priorAms}${priorSeal}${ordinary.join("")}\r\n${body}`;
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
                data: keyRecord,
              },
            ],
          },
        }),
    };
  }

  return {
    publicKeyRecord,
    signedMessage,
    resolver,
    keyRecordWithPolicy: (policy) => publicKeyRecord.replace("v=DKIM1;", `v=DKIM1; ${policy};`),
  };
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

function bytes(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function base64(value: Uint8Array): string {
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function aggregateXml(options: SignedReportArcMessageOptions): string {
  const { reporterEmail = "reports@receiver.example.invalid", reportId = "arc-report" } = options;
  return `<?xml version="1.0" encoding="UTF-8"?>
<feedback>
  <report_metadata><org_name>Synthetic Reporter</org_name><email>${reporterEmail}</email><report_id>${reportId}</report_id><date_range><begin>1776556800</begin><end>1776643200</end></date_range></report_metadata>
  <policy_published><domain>example.invalid</domain><p>reject</p></policy_published>
  <record><row><source_ip>192.0.2.1</source_ip><count>1</count><policy_evaluated><disposition>reject</disposition><dkim>pass</dkim><spf>pass</spf></policy_evaluated></row><identifiers><header_from>example.invalid</header_from></identifiers><auth_results/></record>
</feedback>`;
}
