import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, URL } from "node:url";

import { describe, expect, it } from "vitest";

import type { TenantDatabase } from "../../../src/data/tenant";
import { createD1InboundChannelStore } from "../../../src/features/inbound/channel";

const repositoryRoot = fileURLToPath(new URL("../../..", import.meta.url));

describe("inbound receiving channels", () => {
  it("updates an existing channel with tenant-first applied SQL bindings", async () => {
    const sqlite = preparedDatabase();
    try {
      const store = createD1InboundChannelStore(sqliteTenantDatabase(sqlite), {
        now: () => new Date("2026-09-09T01:00:00.000Z"),
      });

      const before = await store.load("tenant-a");
      expect(before).not.toBeNull();
      const updated = await store.enable("tenant-a", "google-workspace");

      expect(updated).toMatchObject({
        channelId: before?.channelId,
        providerPath: "google-workspace",
        updatedAt: "2026-09-09T01:00:00.000Z",
      });
      expect(
        (
          sqlite
            .prepare(
              "SELECT provider_path, updated_at FROM inbound_channel_v2 WHERE tenant_id = 'tenant-a'",
            )
            .get() as { provider_path: string; updated_at: string }
        ).provider_path,
      ).toBe("google-workspace");
    } finally {
      sqlite.close();
    }
  });

  it("keeps two same-provider routes tenant-scoped and updates receipt state only by explicit channel", async () => {
    const sqlite = preparedDatabase();
    try {
      const firstId = sqlite
        .prepare("SELECT channel_id FROM inbound_channel_v2 WHERE tenant_id = 'tenant-a'")
        .get()?.channel_id;
      const store = createD1InboundChannelStore(sqliteTenantDatabase(sqlite), {
        now: () => new Date("2026-09-09T01:00:00.000Z"),
        randomToken: () => "e".repeat(48),
        randomChannelId: () => "d".repeat(32),
      });
      const second = await store.enable("tenant-a", "microsoft-365", { createAdditional: true });

      expect(second.channelId).toBe("d".repeat(32));
      expect(await store.load("tenant-a")).toBeNull();
      expect(await store.list("tenant-a")).toHaveLength(2);
      await store.saveReceivingRoute("tenant-a", second.channelId, {
        receivingDomain: "route-a.example.invalid",
        expectedMailboxDomains: ["mx.example.invalid"],
        approvedGatewayDomains: [],
      });
      await store.markReceiptObserved("tenant-a", second.channelId, "2026-09-09T01:01:00.000Z");

      expect(await store.loadReceivingRoute("tenant-a", second.channelId)).toMatchObject({
        channelId: second.channelId,
        receivingDomain: "route-a.example.invalid",
      });
      expect(await store.loadReceivingRoute("tenant-b", second.channelId)).toBeNull();
      const states = sqlite
        .prepare(`SELECT channel_id, receipt_verification_state
                    FROM inbound_channel_v2
                   WHERE tenant_id = 'tenant-a'
                   ORDER BY channel_id`)
        .all() as { channel_id: string; receipt_verification_state: string }[];
      const expectedStates: { channel_id: string; receipt_verification_state: string }[] = [
        { channel_id: String(firstId), receipt_verification_state: "unverified" },
        { channel_id: second.channelId, receipt_verification_state: "receipt-observed" },
      ];
      expect(states).toEqual(
        expectedStates.sort((left, right) => left.channel_id.localeCompare(right.channel_id)),
      );
    } finally {
      sqlite.close();
    }
  });

  it("keeps an ordinary singleton enable atomic when both callers observe an empty list", async () => {
    const sqlite = preparedDatabase();
    try {
      sqlite.exec(`
        INSERT INTO tenant (tenant_id, name, created_at)
        VALUES ('tenant-empty', 'Synthetic empty tenant', '2026-09-09T00:00:00.000Z');
        INSERT INTO monitored_domain (
          tenant_id, domain, added_at, ingest_mode, report_token, is_active
        ) VALUES (
          'tenant-empty', 'empty.example.invalid', '2026-09-09T00:00:00.000Z',
          'central', '${"f".repeat(48)}', 1
        );
      `);
      const first = createD1InboundChannelStore(sqliteTenantDatabase(sqlite), {
        now: () => new Date("2026-09-09T01:00:00.000Z"),
        randomToken: () => "1".repeat(48),
        randomChannelId: () => "2".repeat(32),
      });
      const second = createD1InboundChannelStore(sqliteTenantDatabase(sqlite), {
        now: () => new Date("2026-09-09T01:00:01.000Z"),
        randomToken: () => "3".repeat(48),
        randomChannelId: () => "4".repeat(32),
      });

      const results = await Promise.all([
        first.enable("tenant-empty", "microsoft-365"),
        second.enable("tenant-empty", "google-workspace"),
      ]);
      const channels = await first.list("tenant-empty");

      expect(channels).toHaveLength(1);
      expect(new Set(results.map((channel) => channel.channelId))).toEqual(
        new Set([channels[0]?.channelId]),
      );
    } finally {
      sqlite.close();
    }
  });

  it("uses only channel-keyed route storage after compatibility retirement", async () => {
    const sqlite = preparedDatabase();
    try {
      const store = createD1InboundChannelStore(sqliteTenantDatabase(sqlite));
      expect(await store.listReceivingRoutes("tenant-a")).toEqual([]);
      expect(
        sqlite
          .prepare(
            `SELECT name FROM sqlite_schema
              WHERE type = 'table' AND name IN ('inbound_channel', 'inbound_receiving_route')`,
          )
          .all(),
      ).toEqual([]);
    } finally {
      sqlite.close();
    }
  });
});

function preparedDatabase(): DatabaseSync {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(readFileSync(join(repositoryRoot, "migrations/0001_initial.sql"), "utf8"));
  sqlite.exec(readFileSync(join(repositoryRoot, "migrations/0041_inbound_evidence.sql"), "utf8"));
  sqlite.exec(readFileSync(join(repositoryRoot, "migrations/0046_inbound_signal.sql"), "utf8"));
  sqlite.exec(readFileSync(join(repositoryRoot, "migrations/0052_inbound_channel.sql"), "utf8"));
  sqlite.exec(
    readFileSync(join(repositoryRoot, "migrations/0064_inbound_sender_evidence.sql"), "utf8"),
  );
  sqlite.exec(
    readFileSync(join(repositoryRoot, "migrations/0067_inbound_receiving_route.sql"), "utf8"),
  );
  sqlite.exec(`
    INSERT INTO tenant (tenant_id, name, created_at) VALUES
      ('tenant-a', 'Synthetic tenant A', '2026-09-09T00:00:00.000Z'),
      ('tenant-b', 'Synthetic tenant B', '2026-09-09T00:00:00.000Z');
    INSERT INTO monitored_domain (tenant_id, domain, added_at, ingest_mode, report_token, is_active) VALUES
      ('tenant-a', 'route-a.example.invalid', '2026-09-09T00:00:00.000Z', 'central', '${"a".repeat(48)}', 1),
      ('tenant-b', 'route-b.example.invalid', '2026-09-09T00:00:00.000Z', 'central', '${"b".repeat(48)}', 1);
    INSERT INTO inbound_channel (
      tenant_id, opt_in_state, address_token, provider_path,
      receipt_verification_state, enabled_at, receipt_observed_at, updated_at
    ) VALUES
      ('tenant-a', 'enabled', '${"c".repeat(48)}', 'microsoft-365', 'unverified', '2026-09-09T00:00:00.000Z', NULL, '2026-09-09T00:00:00.000Z'),
      ('tenant-b', 'enabled', '${"d".repeat(48)}', 'microsoft-365', 'unverified', '2026-09-09T00:00:00.000Z', NULL, '2026-09-09T00:00:00.000Z');
    INSERT INTO inbound_receiving_route (
      tenant_id, receiving_domain, expected_mailbox_domains_json,
      approved_gateway_domains_json, updated_at
    ) VALUES ('tenant-a', 'route-a.example.invalid', '["mx.example.invalid"]', '[]', '2026-09-09T00:00:00.000Z');
  `);
  sqlite.exec(
    readFileSync(join(repositoryRoot, "migrations/0080_inbound_receiving_channel_v2.sql"), "utf8"),
  );
  sqlite.exec(
    readFileSync(
      join(repositoryRoot, "migrations/0083_remove_inbound_receiving_compatibility.sql"),
      "utf8",
    ),
  );
  return sqlite;
}

function sqliteTenantDatabase(sqlite: DatabaseSync): TenantDatabase {
  return {
    prepare(sql) {
      let bindings: readonly unknown[] = [];
      const statement = {
        bind(...values: unknown[]) {
          bindings = values;
          return statement;
        },
        first() {
          return Promise.resolve(sqlite.prepare(sql).get(...sqliteBindings(bindings)) ?? null);
        },
        all() {
          return Promise.resolve({ results: sqlite.prepare(sql).all(...sqliteBindings(bindings)) });
        },
        run() {
          return Promise.resolve(sqlite.prepare(sql).run(...sqliteBindings(bindings)));
        },
      };
      return statement;
    },
  };
}

function sqliteBindings(values: readonly unknown[]): (string | number | bigint | null)[] {
  return values.map((value) => {
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "bigint"
    )
      return value;
    throw new Error("test database received a non-SQL binding");
  });
}
