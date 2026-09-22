import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

const migrationPath = join(
  import.meta.dirname,
  "..",
  "..",
  "..",
  "migrations",
  "0035_webhook_delivery_log.sql",
);

describe("webhook delivery log migration 0035", () => {
  it("adds masked-header storage and one attempt number per idempotent chain", () => {
    const database = new DatabaseSync(":memory:");
    try {
      database.exec(`
        CREATE TABLE alert_channel (
          tenant_id TEXT NOT NULL,
          channel_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          PRIMARY KEY (tenant_id, channel_id)
        );
        CREATE TABLE alert_delivery_attempt (
          tenant_id TEXT NOT NULL,
          attempt_id TEXT NOT NULL,
          channel_id TEXT NOT NULL,
          attempt_number INTEGER NOT NULL,
          at TEXT NOT NULL,
          PRIMARY KEY (tenant_id, attempt_id)
        );
      `);
      database.exec(readFileSync(migrationPath, "utf8"));
      database.exec(`
        INSERT INTO alert_channel (tenant_id, channel_id, kind)
        VALUES ('tenant-a', 'primary', 'webhook');
        INSERT INTO alert_delivery_attempt (
          tenant_id, attempt_id, channel_id, attempt_number, at, idempotency_key
        ) VALUES (
          'tenant-a', 'attempt-1', 'primary', 1,
          '2026-08-24T20:00:00.000Z', 'event:41:channel:primary'
        );
      `);

      expect(
        database
          .prepare("SELECT custom_headers_json FROM alert_channel WHERE tenant_id = 'tenant-a'")
          .get(),
      ).toEqual({ custom_headers_json: "[]" });
      expect(() =>
        database.exec(`
          INSERT INTO alert_delivery_attempt (
            tenant_id, attempt_id, channel_id, attempt_number, at, idempotency_key
          ) VALUES (
            'tenant-a', 'attempt-duplicate', 'primary', 1,
            '2026-08-24T20:00:01.000Z', 'event:41:channel:primary'
          );
        `),
      ).toThrow(/UNIQUE/iu);
    } finally {
      database.close();
    }
  });
});
