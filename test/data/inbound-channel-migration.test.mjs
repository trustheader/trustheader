import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

describe("inbound channel migration", () => {
  it("keeps an enabled channel tenant-owned and requires an honest receipt state", () => {
    const database = new DatabaseSync(":memory:");
    try {
      database.exec(readFileSync("migrations/0001_initial.sql", "utf8"));
      database.exec(readFileSync("migrations/0052_inbound_channel.sql", "utf8"));
      database
        .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
        .run("tenant-a", "Synthetic tenant", "2026-08-26T00:00:00.000Z");

      const insert = database.prepare(`INSERT INTO inbound_channel (
        tenant_id, opt_in_state, address_token, provider_path,
        receipt_verification_state, enabled_at, receipt_observed_at, updated_at
      ) VALUES (?, 'enabled', ?, 'microsoft-365', ?, ?, ?, ?)`);

      expect(() =>
        insert.run(
          "missing-tenant",
          "a".repeat(48),
          "unverified",
          "2026-08-26T00:00:00.000Z",
          null,
          "2026-08-26T00:00:00.000Z",
        ),
      ).toThrow(/FOREIGN KEY/u);
      expect(() =>
        insert.run(
          "tenant-a",
          "b".repeat(48),
          "receipt-observed",
          "2026-08-26T00:00:00.000Z",
          null,
          "2026-08-26T00:00:00.000Z",
        ),
      ).toThrow(/CHECK/u);
      expect(() =>
        insert.run(
          "tenant-a",
          `a${"Z".repeat(47)}`,
          "unverified",
          "2026-08-26T00:00:00.000Z",
          null,
          "2026-08-26T00:00:00.000Z",
        ),
      ).toThrow(/CHECK/u);
    } finally {
      database.close();
    }
  });

  it("contains only channel metadata and never inbound bodies or message identity content", () => {
    const migration = readFileSync("migrations/0052_inbound_channel.sql", "utf8").toLowerCase();
    for (const forbidden of ["body", "subject", "r2_key", "raw_message", "local_part"])
      expect(migration).not.toContain(forbidden);
  });
});
