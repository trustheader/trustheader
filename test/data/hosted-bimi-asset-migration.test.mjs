import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

describe("0042 hosted BIMI asset migration", () => {
  it("keeps assets tenant-scoped and removes them with their monitored domain", () => {
    const database = new DatabaseSync(":memory:");
    database.exec(
      readFileSync(new URL("../../migrations/0001_initial.sql", import.meta.url), "utf8"),
    );
    database.exec(
      readFileSync(new URL("../../migrations/0042_hosted_bimi_asset.sql", import.meta.url), "utf8"),
    );
    database
      .prepare(
        "INSERT INTO tenant (tenant_id, name, created_at) VALUES ('tenant-a', 'A', '2026-01-01T00:00:00.000Z')",
      )
      .run();
    database
      .prepare(
        "INSERT INTO monitored_domain (tenant_id, domain, added_at, ingest_mode, report_token, is_active) VALUES ('tenant-a', 'brand.example.invalid', '2026-01-01T00:00:00.000Z', 'active', 'synthetic-token', 1)",
      )
      .run();
    database
      .prepare(
        "INSERT INTO hosted_bimi_asset (tenant_id, domain, logo_key, logo_sha256, created_at, updated_at) VALUES ('tenant-a', 'brand.example.invalid', 'key', ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
      )
      .run("a".repeat(64));

    expect(database.prepare("SELECT count(*) AS count FROM hosted_bimi_asset").get().count).toBe(1);
    database
      .prepare(
        "DELETE FROM monitored_domain WHERE tenant_id = 'tenant-a' AND domain = 'brand.example.invalid'",
      )
      .run();
    expect(database.prepare("SELECT count(*) AS count FROM hosted_bimi_asset").get().count).toBe(0);
    database.close();
  });
});
