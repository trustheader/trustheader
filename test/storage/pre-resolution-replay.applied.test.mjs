import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { createArchiveMetadata } from "../../src/storage/archive.ts";
import {
  claimPreResolutionProcessing,
  clearPreResolutionArchive,
  recordPreResolutionArchive,
  releasePreResolutionProcessing,
} from "../../src/storage/pre-resolution-retention.ts";
import { replayPreResolutionArchives } from "../../src/storage/pre-resolution-replay.ts";
import { createRecipientResolvingProcessor } from "../../src/storage/recipient-resolver.ts";

const key = "raw/unknown/2026-09-01/01ARZ3NDEKTSV4RRFFQ69G5FAV.eml";
const now = Date.parse("2026-09-06T00:00:00Z");
const metadata = createArchiveMetadata({
  envelopeFrom: "sender@example.net",
  envelopeTo: `${"a".repeat(48)}@reports.example.com`,
  messageId: null,
  receivedAt: "2026-09-01T00:00:00Z",
  rawSize: 10,
  sha256: "a".repeat(64),
});

describe("pre-resolution replay against the applied schema", () => {
  it("exhausts a persisted eight-attempt budget across expired leases and unresolved re-parks", async () => {
    const db = fixture();
    try {
      const sent = [];
      let tickNow = now;
      const processor = createRecipientResolvingProcessor({
        processor: {
          process: async () => {
            throw new Error("unresolved must not parse");
          },
        },
        directory: { resolve: async () => ({ status: "unknown" }) },
        reportingDomain: "reports.example.com",
        recordPreResolution: (message, outcome) =>
          recordPreResolutionArchive(db.adapter, {
            r2Key: message.r2Key,
            receivedAt: message.receivedAt,
            outcome,
            observedAt: new Date(tickNow).toISOString(),
          }),
        claimPreResolution: (message) =>
          claimPreResolutionProcessing(db.adapter, {
            r2Key: message.r2Key,
            now: tickNow + 1000,
            claimToken: `consumer:${tickNow}`,
          }),
        releasePreResolution: (message, claimToken) =>
          releasePreResolutionProcessing(db.adapter, {
            r2Key: message.r2Key,
            claimToken,
          }),
        clearPreResolution: async () => {
          throw new Error("unresolved must not clear");
        },
      });
      for (let tick = 0; tick < 12; tick++) {
        tickNow = now + tick * 900000;
        const previous = sent.length;
        await replayPreResolutionArchives({
          database: db.adapter,
          archive: { head: async () => ({ customMetadata: metadata }) },
          queue: { send: async (message) => sent.push(message) },
          now: now + tick * 900000,
        });
        if (sent.length > previous) {
          await expect(processor.process(sent.at(-1), 1)).rejects.toMatchObject({
            code: "ingest-recipient-unknown",
          });
        }
      }
      expect(sent).toHaveLength(8);
      expect(
        db.sqlite.prepare("SELECT replay_attempts FROM pre_resolution_ingest_archive").get(),
      ).toEqual({ replay_attempts: 8 });
    } finally {
      db.sqlite.close();
    }
  });
  it("keeps an unresolved parent and replay lease through re-park and throttles until expiry", async () => {
    const db = fixture();
    try {
      const sent = [];
      const options = {
        database: db.adapter,
        archive: { head: async () => ({ customMetadata: metadata }) },
        queue: { send: async (message) => sent.push(message) },
        now,
      };
      expect(await replayPreResolutionArchives(options)).toMatchObject({ replayed: 1 });
      expect(sent[0]).not.toHaveProperty("admissionAuthority");
      expect(sent[0]).not.toHaveProperty("recipientIdentity");
      const processor = createRecipientResolvingProcessor({
        processor: {
          process: async () => {
            throw new Error("unresolved must not parse");
          },
        },
        directory: { resolve: async () => ({ status: "unknown" }) },
        reportingDomain: "reports.example.com",
        recordPreResolution: async (message, outcome) =>
          recordPreResolutionArchive(db.adapter, {
            r2Key: message.r2Key,
            receivedAt: message.receivedAt,
            outcome,
            observedAt: new Date(now).toISOString(),
          }),
        claimPreResolution: (message) =>
          claimPreResolutionProcessing(db.adapter, {
            r2Key: message.r2Key,
            now: now + 1000,
            claimToken: "consumer",
          }),
        releasePreResolution: (message, claimToken) =>
          releasePreResolutionProcessing(db.adapter, { r2Key: message.r2Key, claimToken }),
        clearPreResolution: async () => {
          throw new Error("unresolved must not clear");
        },
      });
      await expect(processor.process(sent[0], 1)).rejects.toMatchObject({
        code: "ingest-recipient-unknown",
      });
      expect(
        db.sqlite
          .prepare("SELECT claim_kind, expires_at FROM pre_resolution_processing_lease")
          .get(),
      ).toEqual({ claim_kind: "processing", expires_at: now + 900000 });
      expect(await replayPreResolutionArchives({ ...options, now: now + 300000 })).toMatchObject({
        replayed: 0,
      });
      expect(await replayPreResolutionArchives({ ...options, now: now + 900000 })).toMatchObject({
        replayed: 1,
      });
      expect(
        db.sqlite.prepare("SELECT COUNT(*) AS n FROM pre_resolution_ingest_archive").get(),
      ).toEqual({ n: 1 });
    } finally {
      db.sqlite.close();
    }
  });

  it("spends the same durable budget on missing objects, bad metadata and queue failures", async () => {
    const db = fixture();
    try {
      let heads = 0;
      let sends = 0;
      for (let tick = 0; tick < 12; tick++) {
        await replayPreResolutionArchives({
          database: db.adapter,
          archive: {
            head: async () => {
              heads++;
              if (tick % 3 === 0) return null;
              return { customMetadata: tick % 3 === 1 ? {} : metadata };
            },
          },
          queue: {
            send: async () => {
              sends++;
              throw new Error("queue unavailable");
            },
          },
          now: now + tick * 900000,
        });
      }
      expect(heads).toBe(8);
      expect(sends).toBe(2);
      expect(
        db.sqlite
          .prepare("SELECT replay_attempts, raw_deleted_at FROM pre_resolution_ingest_archive")
          .get(),
      ).toEqual({ replay_attempts: 8, raw_deleted_at: null });
    } finally {
      db.sqlite.close();
    }
  });

  it("fences simultaneous scheduler claims and does not reset attempts on lease removal", async () => {
    const db = fixture();
    try {
      const sent = [];
      const options = {
        database: db.adapter,
        archive: { head: async () => ({ customMetadata: metadata }) },
        queue: { send: async (message) => sent.push(message) },
        now,
      };
      await Promise.all([
        replayPreResolutionArchives(options),
        replayPreResolutionArchives(options),
      ]);
      expect(sent).toHaveLength(1);
      db.sqlite.exec("DELETE FROM pre_resolution_processing_lease");
      await replayPreResolutionArchives({ ...options, now: now + 1 });
      expect(sent).toHaveLength(2);
      expect(
        db.sqlite.prepare("SELECT replay_attempts FROM pre_resolution_ingest_archive").get(),
      ).toEqual({ replay_attempts: 2 });
    } finally {
      db.sqlite.close();
    }
  });

  it("allows only a live replay takeover, preserves its expiry and cascades on successful resolution", async () => {
    const db = fixture();
    try {
      await replayPreResolutionArchives({
        database: db.adapter,
        archive: { head: async () => ({ customMetadata: metadata }) },
        queue: { send: async () => {} },
        now,
      });
      expect(
        await claimPreResolutionProcessing(db.adapter, {
          r2Key: key,
          now: now + 1000,
          claimToken: "consumer",
        }),
      ).toEqual({
        status: "claimed",
        claimToken: "consumer",
        expiresAt: now + 900000,
        replayDerived: true,
      });
      expect(
        await claimPreResolutionProcessing(db.adapter, {
          r2Key: key,
          now: now + 2000,
          claimToken: "duplicate",
        }),
      ).toEqual({ status: "busy" });
      db.sqlite.exec("UPDATE pre_resolution_processing_lease SET claim_kind = 'retention'");
      expect(
        await claimPreResolutionProcessing(db.adapter, {
          r2Key: key,
          now: now + 2000,
          claimToken: "against-retention",
        }),
      ).toEqual({ status: "busy" });
      await clearPreResolutionArchive(db.adapter, key);
      expect(
        db.sqlite.prepare("SELECT COUNT(*) AS n FROM pre_resolution_processing_lease").get(),
      ).toEqual({ n: 0 });
    } finally {
      db.sqlite.close();
    }
  });

  it("resolves a pointer delayed to lease expiry and ignores its duplicate after success", async () => {
    const db = fixture();
    try {
      const sent = [];
      await replayPreResolutionArchives({
        database: db.adapter,
        archive: { head: async () => ({ customMetadata: metadata }) },
        queue: { send: async (message) => sent.push(message) },
        now,
      });
      const processed = [];
      const processor = createRecipientResolvingProcessor({
        processor: { process: async (message) => processed.push(message) },
        directory: {
          resolve: async () => ({
            status: "resolved",
            tenantId: "actual-tenant",
            policyDomain: "example.net",
            ingestMode: "central",
          }),
        },
        reportingDomain: "reports.example.com",
        recordPreResolution: async () => {
          throw new Error("resolved or duplicate pointer must not repark");
        },
        clearPreResolution: (message) => clearPreResolutionArchive(db.adapter, message.r2Key),
        claimPreResolution: (message) =>
          claimPreResolutionProcessing(db.adapter, {
            r2Key: message.r2Key,
            now: now + 900000,
            claimToken: "delayed-consumer",
          }),
        releasePreResolution: (message, claimToken) =>
          releasePreResolutionProcessing(db.adapter, { r2Key: message.r2Key, claimToken }),
      });
      await processor.process(sent[0], 1);
      await processor.process(sent[0], 2);
      expect(processed).toHaveLength(1);
      expect(processed[0].tenantId).toBe("actual-tenant");
      expect(
        db.sqlite.prepare("SELECT COUNT(*) AS n FROM pre_resolution_ingest_archive").get(),
      ).toEqual({ n: 0 });
      expect(
        db.sqlite.prepare("SELECT COUNT(*) AS n FROM pre_resolution_processing_lease").get(),
      ).toEqual({ n: 0 });
    } finally {
      db.sqlite.close();
    }
  });

  it("retains failed work, rejects traversal and invalid limits, and continues within the hard bound", async () => {
    const db = fixture();
    try {
      for (const suffix of [
        "01ARZ3NDEKTSV4RRFFQ69G5FAW",
        "01ARZ3NDEKTSV4RRFFQ69G5FAX",
        "01ARZ3NDEKTSV4RRFFQ69G5FAY",
        "../escape",
      ])
        db.insert(`raw/unknown/2026-09-01/${suffix}.eml`);
      const sent = [];
      const options = {
        database: db.adapter,
        archive: {
          head: async (candidate) =>
            candidate.includes("5FAW")
              ? null
              : { customMetadata: candidate.includes("5FAX") ? {} : metadata },
        },
        queue: {
          send: async (message) => {
            if (message.r2Key.includes("5FAY")) throw new Error("queue unavailable");
            sent.push(message);
          },
        },
        now,
      };
      expect(await replayPreResolutionArchives(options)).toMatchObject({
        replayed: 1,
        missing: 1,
        undecodable: 2,
        failed: 1,
      });
      expect(
        db.sqlite.prepare("SELECT COUNT(*) AS n FROM pre_resolution_ingest_archive").get(),
      ).toEqual({ n: 5 });
      await expect(replayPreResolutionArchives({ ...options, limit: 0 })).rejects.toThrow();
      await expect(replayPreResolutionArchives({ ...options, limit: 33 })).rejects.toThrow();
    } finally {
      db.sqlite.close();
    }
  });
});

function fixture() {
  const sqlite = new DatabaseSync(":memory:");
  for (const file of readdirSync("migrations")
    .filter((name) => name.endsWith(".sql"))
    .sort())
    sqlite.exec(readFileSync(`migrations/${file}`, "utf8"));
  const insert = (value) =>
    sqlite
      .prepare(
        "INSERT INTO pre_resolution_ingest_archive (r2_key, received_at, resolution_outcome, first_observed_at) VALUES (?, ?, 'unknown', ?)",
      )
      .run(value, "2026-09-01T00:00:00Z", "2026-09-01T00:00:00Z");
  insert(key);
  return {
    sqlite,
    insert,
    adapter: {
      all: async (command) => sqlite.prepare(command.sql).all(...command.params),
      run: async (command) => ({
        changes: Number(sqlite.prepare(command.sql).run(...command.params).changes),
      }),
      batch: async () => {
        throw new Error("unexpected batch");
      },
    },
  };
}
