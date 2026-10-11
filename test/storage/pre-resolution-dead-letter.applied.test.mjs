import { readFileSync, readdirSync } from "node:fs";
import { Miniflare } from "miniflare";
import { describe, expect, it, vi } from "vitest";
import { unstable_splitSqlQuery } from "wrangler";
import { createProcessorHandler } from "../../src/workers/processor.ts";
import { createD1TriageDatabase, recordTriage } from "../../src/storage/triage.ts";
import { createD1ReceiptEventDatabase } from "../../src/storage/receipt-events.ts";

const key = "raw/unknown/2026-09-01/01ARZ3NDEKTSV4RRFFQ69G5FAV.eml";
const body = {
  tenantId: "",
  r2Key: key,
  reportTypeHint: "unknown",
  envelopeFrom: "sender@example.net",
  envelopeTo: "reports@example.com",
  messageId: null,
  receivedAt: "2026-09-01T00:00:00Z",
  rawSize: 10,
  sha256: "a".repeat(64),
};

function delivery(payload) {
  return { body: payload, attempts: 1, ack: vi.fn(), retry: vi.fn() };
}

async function fixture() {
  const runtime = new Miniflare({
    workers: [
      {
        config: {
          name: "pre-resolution-proof",
          compatibilityDate: "2026-09-01",
          manifest: {
            mainModule: "index.js",
            modules: {
              "index.js": {
                type: "esm",
                contents: "export default { fetch() { return new Response('local proof'); } };",
              },
            },
          },
          env: { DB: { type: "d1", id: "pre-resolution-proof" } },
        },
      },
    ],
  });
  const DB = await runtime.getD1Database("DB");
  for (const file of readdirSync("migrations")
    .filter((name) => name.endsWith(".sql"))
    .sort()) {
    for (const sql of unstable_splitSqlQuery(readFileSync(`migrations/${file}`, "utf8"))) {
      await DB.prepare(sql).run();
    }
  }
  return {
    runtime,
    DB,
    env: { DB, CACHE: {}, REPORTING_DOMAIN: "reports.example.com" },
  };
}

describe("processor dead letters on local Workers D1 with foreign keys", () => {
  it.each([
    "retry-exhausted",
    "archive-missing",
    "parse-failed",
    "ingest-recipient-unknown",
    "ingest-recipient-other",
  ])(
    "archives tenantless %s idempotently without writing tenant triage",
    async (code) => {
      const f = await fixture();
      try {
        // Verify the real schema rejects the exact pre-fix write, not merely a mock route.
        await expect(
          recordTriage(createD1TriageDatabase(f.DB), {
            message: body,
            policyDomain: null,
            kind: "dead-letter",
            detectedReportType: "unknown",
            attachmentIndex: -1,
            attachmentFilename: null,
            attachmentContentType: null,
            errorCode: code,
            errorDetail: "synthetic failure",
            attempts: 5,
            observedAt: body.receivedAt,
          }),
        ).rejects.toThrow(/FOREIGN KEY/u);
        const message = delivery({
          body,
          attempts: 5,
          failure: { code, detail: "synthetic failure" },
        });
        const handler = createProcessorHandler();
        await handler.queue({ queue: "ingest-dlq", messages: [message] }, f.env);
        await handler.queue({ queue: "ingest-dlq", messages: [message] }, f.env);
        expect(message.retry).not.toHaveBeenCalled();
        expect(message.ack).toHaveBeenCalledTimes(2);
        expect(
          await f.DB.prepare(
            "SELECT r2_key, resolution_outcome FROM pre_resolution_ingest_archive",
          ).all(),
        ).toMatchObject({ results: [{ r2_key: key, resolution_outcome: "unknown" }] });
        expect(await f.DB.prepare("SELECT COUNT(*) AS n FROM ingest_triage").first()).toEqual({
          n: 0,
        });
        expect(await f.DB.prepare("PRAGMA foreign_key_check").all()).toMatchObject({ results: [] });
      } finally {
        await f.runtime.dispose();
      }
    },
    30_000,
  );

  it("accepts a native retry-exhausted pointer and preserves resolved tenant triage and tenant collisions", async () => {
    const f = await fixture();
    try {
      await f.DB.prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
        .bind("tenant-a", "Synthetic A", body.receivedAt)
        .run();
      await f.DB.prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
        .bind("tenant-b", "Synthetic B", body.receivedAt)
        .run();
      for (const tenantId of ["tenant-a", "tenant-b"]) {
        await createD1ReceiptEventDatabase(f.DB).recordReceived({ ...body, tenantId });
      }
      const unresolved = delivery(body);
      const resolved = ["tenant-a", "tenant-b"].map((tenantId) => delivery({ ...body, tenantId }));
      const handler = createProcessorHandler();
      for (let repeat = 0; repeat < 2; repeat++) {
        await handler.queue({ queue: "ingest-dlq", messages: [unresolved, ...resolved] }, f.env);
      }
      for (const message of [unresolved, ...resolved]) {
        expect(message.ack).toHaveBeenCalledTimes(2);
        expect(message.retry).not.toHaveBeenCalled();
      }
      expect(
        await f.DB.prepare(
          "SELECT tenant_id, error_code FROM ingest_triage ORDER BY tenant_id",
        ).all(),
      ).toMatchObject({
        results: [
          { tenant_id: "tenant-a", error_code: "retry-exhausted" },
          { tenant_id: "tenant-b", error_code: "retry-exhausted" },
        ],
      });
      expect(
        await f.DB.prepare("SELECT COUNT(*) AS n FROM pre_resolution_ingest_archive").first(),
      ).toEqual({ n: 1 });
    } finally {
      await f.runtime.dispose();
    }
  }, 30_000);

  it("retries instead of acknowledging when pre-resolution persistence fails", async () => {
    const f = await fixture();
    try {
      await f.DB.exec(
        "DROP TABLE pre_resolution_processing_lease; DROP TABLE pre_resolution_ingest_archive;",
      );
      const message = delivery(body);
      await createProcessorHandler().queue({ queue: "ingest-dlq", messages: [message] }, f.env);
      expect(message.ack).not.toHaveBeenCalled();
      expect(message.retry).toHaveBeenCalledWith({ delaySeconds: 30 });
    } finally {
      await f.runtime.dispose();
    }
  }, 30_000);
});
