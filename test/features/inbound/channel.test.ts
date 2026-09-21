import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, URL } from "node:url";

import { describe, expect, it } from "vitest";

import type { TenantDatabase } from "../../../src/data/tenant";
import { createD1InboundChannelStore } from "../../../src/features/inbound/channel";
import { assessInboundEvidence } from "../../../src/features/inbound/verdict-quality";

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

  it("atomically discards provider-bound route state when the provider changes", async () => {
    const sqlite = preparedDatabase();
    try {
      const store = createD1InboundChannelStore(sqliteTenantDatabase(sqlite));
      const channel = await store.load("tenant-a");
      if (channel === null) throw new Error("synthetic channel was unavailable");
      await store.saveReceivingRoute("tenant-a", channel.channelId, {
        receivingDomain: "route-a.example.invalid",
        expectedMailboxDomains: ["owner.example.invalid"],
        approvedGatewayDomains: [],
      });

      const updated = await store.enable("tenant-a", "google-workspace");

      expect(updated.providerPath).toBe("google-workspace");
      await expect(store.loadReceivingRoute("tenant-a", channel.channelId)).resolves.toBeNull();
      expect(
        sqlite
          .prepare(
            `SELECT COUNT(*) AS count
               FROM inbound_receiving_route_v2
              WHERE tenant_id = 'tenant-a' AND channel_id = ?`,
          )
          .get(channel.channelId),
      ).toEqual({ count: 0 });
    } finally {
      sqlite.close();
    }
  });

  it("retains route state when the provider path is unchanged", async () => {
    const sqlite = preparedDatabase();
    try {
      const store = createD1InboundChannelStore(sqliteTenantDatabase(sqlite));
      const channel = await store.load("tenant-a");
      if (channel === null) throw new Error("synthetic channel was unavailable");
      const route = await store.saveReceivingRoute("tenant-a", channel.channelId, {
        receivingDomain: "route-a.example.invalid",
        expectedMailboxDomains: ["owner.example.invalid"],
        approvedGatewayDomains: [],
      });

      await store.enable("tenant-a", "microsoft-365");

      await expect(store.loadReceivingRoute("tenant-a", channel.channelId)).resolves.toEqual(
        expect.objectContaining({
          channelId: channel.channelId,
          expectedMailboxDomains: route.expectedMailboxDomains,
        }),
      );
    } finally {
      sqlite.close();
    }
  });

  it("re-enables the same provider without atomic batch support and preserves its route", async () => {
    const sqlite = preparedDatabase();
    try {
      const store = createD1InboundChannelStore(
        sqliteTenantDatabase(sqlite, { atomicBatch: false }),
      );
      const channel = await store.load("tenant-a");
      if (channel === null) throw new Error("synthetic channel was unavailable");
      const route = await store.saveReceivingRoute("tenant-a", channel.channelId, {
        receivingDomain: "route-a.example.invalid",
        expectedMailboxDomains: ["owner.example.invalid"],
        approvedGatewayDomains: [],
      });

      await expect(store.enable("tenant-a", "microsoft-365")).resolves.toMatchObject({
        providerPath: "microsoft-365",
      });
      await expect(store.loadReceivingRoute("tenant-a", channel.channelId)).resolves.toEqual(
        expect.objectContaining({ expectedMailboxDomains: route.expectedMailboxDomains }),
      );
    } finally {
      sqlite.close();
    }
  });

  it("retries a route write after a concurrent provider switch without persisting stale MX input", async () => {
    const sqlite = preparedDatabase();
    try {
      const channelId = String(
        sqlite
          .prepare("SELECT channel_id FROM inbound_channel_v2 WHERE tenant_id = 'tenant-a'")
          .get()?.channel_id,
      );
      let switched = false;
      const store = createD1InboundChannelStore(
        sqliteTenantDatabase(sqlite, {
          beforeRun(sql) {
            if (switched || !sql.includes("INSERT INTO inbound_receiving_route_v2")) return;
            switched = true;
            sqlite
              .prepare(
                `UPDATE inbound_channel_v2
                    SET provider_path = 'google-workspace'
                  WHERE tenant_id = 'tenant-a' AND channel_id = ?`,
              )
              .run(channelId);
          },
        }),
      );
      const input = {
        receivingDomain: "route-a.example.invalid",
        expectedMailboxDomains: ["mx.google.example.invalid"],
        approvedGatewayDomains: [],
      };

      const saved = await store.saveReceivingRoute("tenant-a", channelId, input);

      expect(switched).toBe(true);
      expect(saved.expectedMailboxDomains).toEqual(input.expectedMailboxDomains);
      await expect(store.loadReceivingRoute("tenant-a", channelId)).resolves.toEqual(
        expect.objectContaining({ expectedMailboxDomains: input.expectedMailboxDomains }),
      );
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

  it("derives Microsoft mailbox MX suffixes for stored owner-domain routes", async () => {
    const sqlite = preparedDatabase();
    try {
      const store = createD1InboundChannelStore(sqliteTenantDatabase(sqlite));
      const channel = await store.load("tenant-a");
      if (channel === null) throw new Error("synthetic channel was unavailable");
      sqlite.exec(`
        INSERT INTO inbound_receiving_route_v2 (
          tenant_id, channel_id, receiving_domain, expected_mailbox_domains_json,
          approved_gateway_domains_json, updated_at
        ) VALUES (
          'tenant-a', '${channel.channelId}', 'route-a.example.invalid',
          '["route-a.example.invalid"]', '[]', '2026-09-09T00:00:00.000Z'
        );
      `);

      const route = await store.loadReceivingRoute("tenant-a", channel.channelId);
      if (route === null) throw new Error("synthetic route was unavailable");

      expect(route.expectedMailboxDomains).not.toContain("route-a.example.invalid");
      expect(route.expectedMailboxDomains).toHaveLength(1);
      const mailboxSuffix = route.expectedMailboxDomains[0];
      if (mailboxSuffix === undefined) throw new Error("derived mailbox suffix was unavailable");
      const directMailboxTarget = `tenant.${mailboxSuffix}`;

      expect(
        assessInboundEvidence({
          mxObservation: {
            status: "available",
            hosts: [directMailboxTarget],
            expectedMailboxDomains: route.expectedMailboxDomains,
          },
          headers: { authenticationResults: [`${directMailboxTarget}; dmarc=pass`] },
        }),
      ).toMatchObject({ status: "assessable", reason: null, scoreable: true });
    } finally {
      sqlite.close();
    }
  });

  it("stores derived Microsoft MX suffixes but retains supplied Google Workspace values", async () => {
    const sqlite = preparedDatabase();
    try {
      const store = createD1InboundChannelStore(sqliteTenantDatabase(sqlite));
      const microsoft = await store.load("tenant-a");
      if (microsoft === null) throw new Error("synthetic Microsoft channel was unavailable");
      const google = await store.enable("tenant-a", "google-workspace", { createAdditional: true });
      const input = {
        receivingDomain: "route-a.example.invalid",
        expectedMailboxDomains: ["owner.example.invalid"],
        approvedGatewayDomains: [],
      };

      const savedMicrosoft = await store.saveReceivingRoute("tenant-a", microsoft.channelId, input);
      const savedGoogle = await store.saveReceivingRoute("tenant-a", google.channelId, input);

      expect(savedMicrosoft.expectedMailboxDomains).not.toEqual(input.expectedMailboxDomains);
      expect(savedGoogle.expectedMailboxDomains).toEqual(input.expectedMailboxDomains);
      expect(
        JSON.parse(
          String(
            sqlite
              .prepare(
                `SELECT expected_mailbox_domains_json
                   FROM inbound_receiving_route_v2
                  WHERE tenant_id = 'tenant-a' AND channel_id = ?`,
              )
              .get(microsoft.channelId)?.expected_mailbox_domains_json,
          ),
        ),
      ).toEqual(savedMicrosoft.expectedMailboxDomains);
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

function sqliteTenantDatabase(
  sqlite: DatabaseSync,
  options: {
    readonly atomicBatch?: boolean;
    readonly beforeRun?: (sql: string) => void;
  } = {},
): TenantDatabase {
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
          options.beforeRun?.(sql);
          const result = sqlite.prepare(sql).run(...sqliteBindings(bindings));
          return Promise.resolve({ meta: { changes: Number(result.changes) } });
        },
      };
      return statement;
    },
    ...(options.atomicBatch === false
      ? {}
      : {
          async batch(statements: readonly import("../../../src/data/tenant").TenantStatement[]) {
            sqlite.exec("BEGIN");
            try {
              const results = [];
              for (const statement of statements) results.push(await statement.run());
              sqlite.exec("COMMIT");
              return results;
            } catch (error) {
              sqlite.exec("ROLLBACK");
              throw error;
            }
          },
        }),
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
