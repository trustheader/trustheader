// Shared test harness that runs real HTTP POST /intake -> handleIntake -> createIngestHandler
// -> decodeMessage (the production hostile-input decoder & limits) over an ephemeral loopback port.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { decodeMessage } from "../../src/ingest/decode/index.ts";
import { handleIntake } from "../../src/selfhost/intake.ts";
import { createLogger } from "../../src/shared/logging.ts";
import { createIngestHandler } from "../../src/workers/ingest.ts";
import { ADVERSARIAL_FIXTURES } from "../fixtures/ingest/adversarial/manifest.mjs";

const adversarialDir = fileURLToPath(new URL("../fixtures/ingest/adversarial/", import.meta.url));

export const TEST_REPORTING_DOMAIN = "reports.example.net";
export const TEST_REPORT_TOKEN = "000102030405060708090a0b0c0d0e0f1011121314151617";
export const TEST_REPORT_ADDRESS = `${TEST_REPORT_TOKEN}@${TEST_REPORTING_DOMAIN}`;
export const TEST_INTAKE_TOKEN = "synthetic-selfhost-intake-token";

export function buildDmarcAggregateEmail({
  reportId = "selfhost-report-1",
  from = "dmarc@reporter.example.org",
  to = TEST_REPORT_ADDRESS,
  extraHeaders = [],
} = {}) {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<feedback>
  <report_metadata>
    <org_name>reporter.example.org</org_name>
    <email>${from}</email>
    <report_id>${reportId}</report_id>
    <date_range><begin>1770000000</begin><end>1770086400</end></date_range>
  </report_metadata>
  <policy_published><domain>example.com</domain><p>none</p></policy_published>
  <record>
    <row><source_ip>192.0.2.10</source_ip><count>5</count>
      <policy_evaluated><disposition>none</disposition><dkim>pass</dkim><spf>pass</spf></policy_evaluated>
    </row>
    <identifiers><header_from>example.com</header_from></identifiers>
    <auth_results>
      <dkim><domain>example.com</domain><selector>s1</selector><result>pass</result></dkim>
      <spf><domain>example.com</domain><result>pass</result></spf>
    </auth_results>
  </record>
</feedback>`;
  const gz = gzipSync(Buffer.from(xml, "utf8")).toString("base64");
  const lines = [
    `From: ${from}`,
    `To: ${to}`,
    ...extraHeaders,
    `Message-ID: <${reportId}@reporter.example.org>`,
    `Subject: Report Domain: example.com Submitter: reporter.example.org Report-ID: ${reportId}`,
    "MIME-Version: 1.0",
    "Content-Type: application/gzip",
    `Content-Disposition: attachment; filename="reporter.example.org!example.com!1770000000!1770086400.xml.gz"`,
    "Content-Transfer-Encoding: base64",
    "",
    gz,
    "",
  ];
  return Buffer.from(lines.join("\r\n"), "utf8");
}

export function buildAdversarialEmail(fixtureId, { to = TEST_REPORT_ADDRESS } = {}) {
  const fixture = ADVERSARIAL_FIXTURES.find((entry) => entry.id === fixtureId);
  if (!fixture) throw new Error(`Unknown adversarial fixture: ${fixtureId}`);
  const payload =
    fixture.representation === "xml"
      ? readFileSync(path.join(adversarialDir, fixture.source))
      : Buffer.from(fixture.build());
  const contentType =
    fixture.representation === "xml" ? "application/xml" : "application/octet-stream";
  const filename = fixture.representation === "xml" ? `${fixtureId}.xml` : `${fixtureId}.zip`;
  return Buffer.from(
    [
      "From: hostile@reporter.example.org",
      `To: ${to}`,
      `Message-ID: <${fixtureId}@reporter.example.org>`,
      `Subject: Adversarial ${fixtureId}`,
      "MIME-Version: 1.0",
      `Content-Type: ${contentType}`,
      `Content-Disposition: attachment; filename="${filename}"`,
      "Content-Transfer-Encoding: base64",
      "",
      payload.toString("base64"),
      "",
    ].join("\r\n"),
    "utf8",
  );
}

async function readStream(stream) {
  const reader = stream.getReader();
  const chunks = [];
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    chunks.push(next.value);
  }
  return Buffer.concat(chunks);
}

function streamFrom(bytes) {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(bytes));
      controller.close();
    },
  });
}

/**
 * Starts a local HTTP server backed by the real `handleIntake` + `createIngestHandler`
 * + `decodeMessage` pipeline, returning received/queued/decoded observations.
 */
export async function startLocalIntakeServer({
  intakeToken = TEST_INTAKE_TOKEN,
  reportingDomain = TEST_REPORTING_DOMAIN,
  maxRawReportBytes,
  maxDecompressedBytes = 1024 * 1024,
  rateLimitAllow = () => true,
  failNextRequests = 0,
} = {}) {
  const archived = new Map();
  const queued = [];
  const decoded = [];
  let remainingFailures = failNextRequests;
  let seq = 0;

  const bucket = {
    async put(key, value) {
      archived.set(key, await readStream(value));
    },
    async get(key) {
      const value = archived.get(key);
      return value ? { body: streamFrom(value) } : null;
    },
    async delete(key) {
      archived.delete(key);
    },
  };

  const silentLogger = createLogger("ingest", {
    log() {},
    warn() {},
    error() {},
  });

  const ingestHandler = createIngestHandler({
    now: () => new Date("2026-12-27T00:00:00.000Z"),
    keyGenerator: () => {
      seq += 1;
      return `raw/unknown/2026-12-27/test-${String(seq).padStart(4, "0")}.eml`;
    },
    fixedLengthStreamFactory: () => new TransformStream(),
    logger: silentLogger,
  });

  const server = http.createServer((req, res) => {
    void (async () => {
      if (remainingFailures > 0) {
        remainingFailures -= 1;
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "unavailable" }));
        return;
      }

      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      const url = `http://127.0.0.1${req.url ?? "/"}`;
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (Array.isArray(value)) {
          for (const item of value) headers.append(key, item);
        } else if (value !== undefined) {
          headers.set(key, value);
        }
      }
      const request = new Request(url, {
        method: req.method ?? "GET",
        headers,
        body: req.method === "POST" ? body : null,
      });

      const response = await handleIntake(
        request,
        {
          INTAKE_TOKEN: intakeToken,
          ...(maxRawReportBytes === undefined
            ? {}
            : { MAX_RAW_REPORT_BYTES: String(maxRawReportBytes) }),
        },
        async (message) => {
          await ingestHandler.email(message, {
            ARCHIVE: bucket,
            INGEST_QUEUE: {
              async send(ingestMessage) {
                queued.push(ingestMessage);
                const rawBytes = archived.get(ingestMessage.r2Key);
                const result = await decodeMessage(rawBytes, {
                  maxDecompressedBytes,
                });
                decoded.push({
                  r2Key: ingestMessage.r2Key,
                  envelopeFrom: ingestMessage.envelopeFrom,
                  envelopeTo: ingestMessage.envelopeTo,
                  rawBytes,
                  result,
                });
              },
            },
            REPORTING_DOMAIN: reportingDomain,
            DEFAULT_TENANT_ID: "default",
            INGEST_RECIPIENT_WINDOW_LIMIT: "120",
            INGEST_RATE_LIMITER: {
              async limit() {
                return { success: rateLimitAllow() };
              },
            },
          });
        },
      );

      const responseBytes = Buffer.from(await response.arrayBuffer());
      res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
      res.end(responseBytes);
    })();
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;

  return {
    url: `http://127.0.0.1:${String(port)}`,
    intakeToken,
    archived,
    queued,
    decoded,
    setRateLimitAllow(fn) {
      rateLimitAllow = fn;
    },
    setFailNextRequests(count) {
      remainingFailures = count;
    },
    async close() {
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

/** Generates a throwaway self-signed certificate/key pair for localhost TLS tests. */
export function generateSelfSignedCert(tempDir) {
  const keyPath = path.join(tempDir, "server.key");
  const certPath = path.join(tempDir, "server.crt");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1,DNS:localhost",
      "-keyout",
      keyPath,
      "-out",
      certPath,
    ],
    { stdio: "pipe" },
  );
  return {
    keyPath,
    certPath,
    key: readFileSync(keyPath),
    cert: readFileSync(certPath),
  };
}
