import { describe, expect, it } from "vitest";

import type { SourceEnrichmentWrite } from "../../src/enrichment/observed-source";
import {
  createObservedSourceEnrichmentSink,
  type ObservedSourceSqlCommand,
} from "../../src/storage/observed-source";
import { migratedDatabase } from "../support/migrated-database";

describe("observed-source persistence", () => {
  it("maps enrichment into a tenant-scoped source upsert", async () => {
    const commands: ObservedSourceSqlCommand[] = [];
    const sink = createObservedSourceEnrichmentSink({
      run(command): Promise<void> {
        commands.push(command);
        return Promise.resolve();
      },
    });

    await sink.upsert(sourceEnrichment());

    expect(commands).toHaveLength(1);
    expect(commands[0]?.sql).toContain("ON CONFLICT (tenant_id, ip)");
    expect(commands[0]?.sql).toContain("source.as_org");
    expect(commands[0]?.params).toEqual([
      "tenant-a",
      "192.0.2.1",
      "mail.sender.test",
      1,
      64500,
      "Example network",
      "2026-08-18T02:00:00.000Z",
      "2026-08-18T02:00:00.000Z",
      "confirmed",
      "confirmed",
    ]);
  });

  it("preserves first seen and last-known-good DNS and ASN fields on failures", async () => {
    let command: ObservedSourceSqlCommand | undefined;
    const sink = createObservedSourceEnrichmentSink({
      run(value): Promise<void> {
        command = value;
        return Promise.resolve();
      },
    });

    await sink.upsert(
      sourceEnrichment({
        ptr: null,
        fcrdns_ok: null,
        asn: null,
        operator: null,
        reverse_dns_state: "lookup-failed",
        asn_source: null,
      }),
    );

    expect(command?.sql).not.toContain("first_seen =");
    expect(command?.sql).toContain("WHEN ? = 'lookup-failed'");
    expect(command?.sql).toContain("WHEN excluded.asn IS NULL THEN source.asn");
    expect(command?.sql).toContain("WHEN excluded.as_org IS NULL THEN source.as_org");
    expect(command?.sql).toContain(
      "WHEN excluded.last_seen > source.last_seen THEN excluded.last_seen",
    );
  });

  it("does not overwrite a confirmed PTR with an unconfirmed PTR on lookup-failed", async () => {
    const sqlite = migratedDatabase();
    try {
      sqlite
        .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
        .run("tenant-a", "Tenant A", "2026-08-18T00:00:00.000Z");
      const sink = createObservedSourceEnrichmentSink({
        async run(command) {
          sqlite.prepare(command.sql).run(...(command.params as never[]));
        },
      });

      await sink.upsert(
        sourceEnrichment({
          ptr: "mail.confirmed.example",
          fcrdns_ok: 1,
          reverse_dns_state: "confirmed",
          observedAt: "2026-08-18T02:00:00.000Z",
        }),
      );
      await sink.upsert(
        sourceEnrichment({
          ptr: "unreachable.other.example",
          fcrdns_ok: null,
          reverse_dns_state: "lookup-failed",
          observedAt: "2026-08-18T03:00:00.000Z",
        }),
      );

      expect(
        sqlite
          .prepare("SELECT ptr, fcrdns_ok FROM source WHERE tenant_id = ? AND ip = ?")
          .get("tenant-a", "192.0.2.1"),
      ).toEqual({
        ptr: "mail.confirmed.example",
        fcrdns_ok: 1,
      });
    } finally {
      sqlite.close();
    }
  });
});

function sourceEnrichment(overrides: Partial<SourceEnrichmentWrite> = {}): SourceEnrichmentWrite {
  return {
    tenantId: "tenant-a",
    ip: "192.0.2.1",
    observedAt: "2026-08-18T02:00:00.000Z",
    ptr: "mail.sender.test",
    fcrdns_ok: 1,
    reverse_dns_state: "confirmed",
    asn: 64500,
    operator: "Example network",
    asn_source: "iptoasn",
    ...overrides,
  };
}
