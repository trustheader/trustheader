import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import { parseIngestRecipientIdentity } from "../../src/ingest/recipient-identity";
import { createLogger } from "../../src/shared/logging";
import type { ArchiveBucket } from "../../src/storage/archive";
import { createIngestHandler } from "../../src/workers/ingest";

const SAMPLE_TOKEN = "0123456789abcdef0123456789abcdef0123456789abcdef";
const REPORTING_DOMAIN = "reports.example";
const MONITORED_DOMAIN = "policy.example";

function silentLogger() {
  return createLogger("ingest", {
    log: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  });
}

function memoryArchive(): {
  objects: Map<string, Uint8Array>;
  bucket: ArchiveBucket;
} {
  const objects = new Map<string, Uint8Array>();
  return {
    objects,
    bucket: {
      async put(key: string, value: ReadableStream<Uint8Array>): Promise<void> {
        const chunks: Uint8Array[] = [];
        let totalLength = 0;
        for await (const chunk of value) {
          chunks.push(chunk);
          totalLength += chunk.byteLength;
        }
        const combined = new Uint8Array(totalLength);
        let offset = 0;
        for (const chunk of chunks) {
          combined.set(chunk, offset);
          offset += chunk.byteLength;
        }
        objects.set(key, combined);
      },
      get(key: string): Promise<{ body: ReadableStream<Uint8Array> } | null> {
        const stored = objects.get(key);
        if (stored === undefined) return Promise.resolve(null);
        return Promise.resolve({
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(stored);
              controller.close();
            },
          }),
        });
      },
      delete(key: string): Promise<void> {
        objects.delete(key);
        return Promise.resolve();
      },
    },
  };
}

async function deliverToIngest(recipient: string) {
  const archive = memoryArchive();
  const reserved: unknown[] = [];
  const committed: string[] = [];
  const rejected: string[] = [];
  const raw = new TextEncoder().encode("From: reporter@sender.example.invalid\r\n\r\nreport\r\n");

  const handler = createIngestHandler({
    now: () => new Date("2026-12-26T00:00:00.000Z"),
    fixedLengthStreamFactory: () => new TransformStream<Uint8Array, Uint8Array>(),
    logger: silentLogger(),
    durableInbox: () => ({
      reserve: async ({ r2Key, lookup }) => {
        reserved.push(lookup);
        return { status: "reserved", r2Key };
      },
      commitArchive: async (r2Key) => {
        committed.push(r2Key);
        return { status: "authorised", r2Key };
      },
      cancelReservation: async () => undefined,
    }),
  });

  const consoleLog = vi.spyOn(console, "log").mockImplementation(() => undefined);
  try {
    await handler.email(
      {
        from: "reporter@sender.example.invalid",
        to: recipient,
        headers: new Headers(),
        raw: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(raw);
            controller.close();
          },
        }),
        rawSize: raw.byteLength,
        setReject(reason) {
          rejected.push(reason);
        },
      },
      {
        ARCHIVE: archive.bucket,
        INGEST_QUEUE: {
          send: vi.fn(async () => undefined),
        },
        REPORTING_DOMAIN,
        DEFAULT_TENANT_ID: "default",
        INGEST_RECIPIENT_WINDOW_LIMIT: "120",
        INGEST_RATE_LIMITER: {
          limit: async () => ({ success: true }),
        },
      },
    );
  } finally {
    consoleLog.mockRestore();
  }

  return { archive, reserved, committed, rejected };
}

function materializeAddress(rawAddress: string): string {
  return rawAddress
    .replaceAll("<48-hex-token>", SAMPLE_TOKEN)
    .replaceAll("<reporting-domain>", REPORTING_DOMAIN)
    .replaceAll("<monitored-domain>", MONITORED_DOMAIN);
}

function extractExampleRecords(guide: string): string[] {
  return guide
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("v=DMARC1;"));
}

function extractMailtoAddresses(record: string): string[] {
  const matches = record.matchAll(/\b(?:rua|ruf)=([^;]+)/giu);
  const addresses: string[] = [];
  for (const match of matches) {
    const value = match[1] ?? "";
    for (const part of value.split(",")) {
      const trimmed = part.trim();
      if (trimmed.toLowerCase().startsWith("mailto:")) {
        addresses.push(trimmed.slice("mailto:".length));
      }
    }
  }
  return addresses;
}

describe("failure reporting guide address contract", () => {
  it("documents accepted central and per-zone address rules and warns against bare addresses", () => {
    const guide = readFileSync("docs/operators/failure-reporting.md", "utf8");
    const normalized = guide.replace(/\s+/gu, " ");

    expect(normalized).toMatch(/central/iu);
    expect(normalized).toMatch(/48-character hexadecimal|48-hex/iu);
    expect(normalized).toMatch(/per-zone/iu);
    expect(guide).toContain("dmarc@");
    expect(guide).toContain("reports@");
    expect(normalized).toMatch(/bare\s+`?failure@|rejected.*`?failure@|`?failure@.*rejected/iu);
  });

  it("uses only ingest-accepted rua and ruf addresses across central and per-zone examples", async () => {
    const guide = readFileSync("docs/operators/failure-reporting.md", "utf8");
    const records = extractExampleRecords(guide);
    const hasRua = records.some((record) => /\brua=/iu.test(record));
    const hasRuf = records.some((record) => /\bruf=/iu.test(record));

    expect(records.length).toBeGreaterThanOrEqual(2);
    expect(hasRua).toBe(true);
    expect(hasRuf).toBe(true);

    const concreteAddresses = records.flatMap(extractMailtoAddresses).map(materializeAddress);

    expect(concreteAddresses.length).toBeGreaterThanOrEqual(2);

    for (const address of concreteAddresses) {
      expect(address).not.toMatch(/[<>]/u);
      const identity = parseIngestRecipientIdentity(address, REPORTING_DOMAIN);
      expect(identity, `${address} must parse as a valid ingest identity`).not.toBeNull();

      const delivery = await deliverToIngest(address);
      expect(delivery.rejected, `${address} must not be rejected by SMTP ingest`).toEqual([]);
      expect(delivery.archive.objects.size).toBe(1);
      expect(delivery.reserved).toEqual([identity]);
      expect(delivery.committed).toHaveLength(1);
    }

    expect(records.length).toBeGreaterThanOrEqual(4);
    expect(concreteAddresses.some((address) => address.endsWith(`@${REPORTING_DOMAIN}`))).toBe(
      true,
    );
    expect(concreteAddresses.some((address) => !address.endsWith(`@${REPORTING_DOMAIN}`))).toBe(
      true,
    );
  });

  it("rejects bare failure and aggregate addresses at the ingest boundary", async () => {
    for (const centralRejected of [
      `aggregate@${REPORTING_DOMAIN}`,
      `failure@${REPORTING_DOMAIN}`,
    ]) {
      expect(parseIngestRecipientIdentity(centralRejected, REPORTING_DOMAIN)).toBeNull();
      const delivery = await deliverToIngest(centralRejected);
      expect(delivery.rejected).toEqual(["report recipient identity is invalid"]);
      expect(delivery.archive.objects.size).toBe(0);
      expect(delivery.reserved).toHaveLength(0);
    }

    for (const perZoneRejected of [
      `failure@${MONITORED_DOMAIN}`,
      `aggregate@${MONITORED_DOMAIN}`,
      `reports+failure@${MONITORED_DOMAIN}`,
    ]) {
      const delivery = await deliverToIngest(perZoneRejected);
      expect(delivery.rejected).toEqual(["recipient is outside the reporting domain"]);
      expect(delivery.archive.objects.size).toBe(0);
      expect(delivery.reserved).toHaveLength(0);
    }
  });
});
