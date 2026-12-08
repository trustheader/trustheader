import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";

const tenant = "cascade-scope";
const otherTenant = "cascade-other";
const target = "scope-000.example.invalid";
const neighbour = "scope-001.example.invalid";
const neighbours = 512;
const now = "2026-01-01T00:00:00.000Z";
const later = "2026-01-02T00:00:00.000Z";
const token = (ordinal: number) => ordinal.toString(16).padStart(48, "0");
const deleteDomain = "DELETE FROM monitored_domain WHERE tenant_id = ? AND domain = ?";
let database: D1Database;

// Direct children of monitored_domain at 0094, also exercised by the populated delete below.
const direct = [
  ["dependency_state", "policy_domain"],
  ["dkim_key_observation", "domain"],
  ["dkim_selector_snapshot_history", "domain"],
  ["dmarc_aggregate_arrival", "policy_domain"],
  ["domain_dns_snapshot", "domain"],
  ["hosted_bimi_asset", "domain"],
  ["hosted_spf_target", "policy_domain"],
  ["inbound_receiving_route_v2", "receiving_domain"],
  ["lockdown_state", "policy_domain"],
  ["mta_sts_policy_version", "domain"],
  ["pending_change", "policy_domain"],
  ["probe_address", "domain"],
  ["registration_refresh_outcome", "domain"],
  ["registration_state", "domain"],
  ["relay_credential", "from_domain"],
  ["relay_send", "from_domain"],
  ["subdomain_observation", "policy_domain"],
] as const;

// Include checks/updates run when a cascaded row is deleted, not just ON DELETE CASCADE edges.
const indirect = [
  ["domain_dns_snapshot", "id", "dkim_key_observation", "snapshot_id"],
  ["domain_dns_snapshot", "id", "dkim_selector_snapshot_history", "snapshot_id"],
  ["domain_dns_snapshot", "id", "domain_dns_snapshot_record", "snapshot_id"],
  ["hosted_spf_target", "target_id", "hosted_spf_change", "target_id"],
  ["hosted_spf_target", "target_id", "hosted_spf_portability_bundle", "target_id"],
  ["hosted_spf_target", "target_id", "hosted_spf_revision", "target_id"],
  ["pending_change", "id", "pending_change_transition", "change_id"],
  ["probe_address", "domain", "probe_result", "domain"],
  ["relay_credential", "credential_id", "relay_credential", "rotated_from_credential_id"],
  ["relay_credential", "credential_id", "relay_send", "credential_id"],
  ["relay_send", "send_id", "relay_report_proof", "send_id"],
] as const;

beforeAll(async () => {
  if (!env.DB) throw new Error("Missing D1 test binding");
  database = env.DB;
  // Seed the previous schema so the same proof also exercises a populated upgrade. On the
  // red branch the second call simply has no new migration to apply.
  await applyD1Migrations(
    database,
    env.TEST_MIGRATIONS.filter(({ name }) => name < "0095_"),
  );
  await seed(tenant, neighbours, 1);
  await seed(otherTenant, 0, 1001);
  // A valid FK outside the removed domain makes SET NULL observable even if the direct
  // cascade has already deleted the target's own sends before the credential cascade fires.
  await database
    .prepare("UPDATE relay_send SET credential_id = ? WHERE tenant_id = ? AND send_id = ?")
    .bind(token(1), tenant, neighbour)
    .run();
  await applyD1Migrations(database, env.TEST_MIGRATIONS);
});

describe("monitored-domain foreign-key delete paths", () => {
  it.each(direct)("seeks %s by the whole domain FK", async (table, key) => {
    await expectSeek(deleteDomain, [tenant, target], table, ["tenant_id", key], true);
    await expectSeek(deleteRows(table, key), [tenant, target], table, ["tenant_id", key]);
  });

  it.each(indirect)("bounds %s (%s) -> %s (%s)", async (parent, parentKey, table, key) => {
    const parentValue =
      parent === "pending_change" || parent === "relay_credential" ? token(1) : target;
    const keys = key === "credential_id" ? [key] : ["tenant_id", key];
    await expectSeek(deleteRows(parent, parentKey), [tenant, parentValue], table, keys, true);
    // EXPLAIN on the parent shows its FK checks but not all action subprograms. Check the
    // equivalent child DELETE (or SET NULL update) as well, then measure the real parent below.
    if (key === "credential_id") {
      await expectSeek(
        "UPDATE relay_send SET credential_id = NULL WHERE credential_id = ?",
        [parentValue],
        table,
        keys,
      );
    } else if (key !== "rotated_from_credential_id") {
      await expectSeek(deleteRows(table, key), [tenant, parentValue], table, keys);
    }
  });

  it("deletes populated cascades within 192 rows read and leaves both neighbour scopes intact", async () => {
    const populations = [
      ["monitored_domain", "domain"],
      ...direct,
      ...indirect
        .filter(([, , , key]) => !["rotated_from_credential_id", "credential_id"].includes(key))
        .filter(([, , table]) => !direct.some(([directTable]) => directTable === table))
        .map(([, , table, key]) => [table, key] as const),
    ] as const;
    const checkPopulations = async (targetPresent: boolean) => {
      for (const [table, key] of populations) {
        const targetKey = key === "change_id" ? token(1) : target;
        const otherKey = key === "change_id" ? token(1001) : target;
        const perDomain = table === "relay_credential" ? 2 : 1;
        expect(await count(table, tenant, key, targetKey), `${table} target`).toBe(
          targetPresent ? perDomain : 0,
        );
        expect(await count(table, tenant), `${table} same-tenant population`).toBe(
          (neighbours + Number(targetPresent)) * perDomain,
        );
        expect(
          await count(table, otherTenant, key, otherKey),
          `${table} other tenant, same domain`,
        ).toBe(perDomain);
      }
    };
    await checkPopulations(true);

    // This is the exact statement the cleanup batch issues after purging snapshots. Include
    // a snapshot here too, to cover the plain store and the nested snapshot FKs in one delete.
    const result = await database.prepare(deleteDomain).bind(tenant, target).run();
    console.info(`monitored-domain DELETE rows_read: ${result.meta.rows_read} (ceiling: 192)`);
    expect(result.meta.rows_read).toBeGreaterThan(0);
    expect(result.meta.rows_read, "final monitored-domain DELETE rows_read").toBeLessThanOrEqual(
      192,
    );

    await checkPopulations(false);
    await expect(
      database
        .prepare("SELECT credential_id FROM relay_send WHERE tenant_id = ? AND send_id = ?")
        .bind(tenant, neighbour)
        .first(),
    ).resolves.toEqual({ credential_id: null });
    await expect(count("ingest_receipt_event", tenant, "r2_key", target)).resolves.toBe(1);
    await expect(
      count("inbound_channel_v2", tenant, "channel_id", token(1).slice(-32)),
    ).resolves.toBe(1);
    expect((await database.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
  });
});

function deleteRows(table: string, key: string) {
  return `DELETE FROM ${table} WHERE tenant_id = ? AND ${key} = ?`;
}

async function expectSeek(
  sql: string,
  bindings: string[],
  table: string,
  keys: string[],
  foreignKey = false,
) {
  const { results } = await database
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .bind(...bindings)
    .all<{ detail: string }>();
  const plan = results.map(({ detail }) => detail);
  const lookups = foreignKey ? plan.slice(1) : plan.slice(0, 1);
  expect(
    lookups.some(
      (line) =>
        line.startsWith(`SEARCH ${table} USING `) &&
        keys.every((key) => line.includes(`(${key}=?`) || line.includes(` AND ${key}=?`)),
    ),
    `${table} should seek by ${keys.join(", ")}: ${plan.join("; ")}`,
  ).toBe(true);
}

async function count(table: string, tenantId: string, key?: string, value?: string) {
  const scoped = key === undefined ? "" : ` AND ${key} = ?`;
  return database
    .prepare(`SELECT count(*) AS count FROM ${table} WHERE tenant_id = ?${scoped}`)
    .bind(tenantId, ...(key === undefined ? [] : [value]))
    .first<number>("count");
}

async function seed(tenantId: string, neighbourCount: number, firstToken: number) {
  await database.batch([
    database
      .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?1, ?1, ?2)")
      .bind(tenantId, now),
    database
      .prepare(`WITH RECURSIVE ordinal(n) AS (VALUES (0) UNION ALL SELECT n + 1 FROM ordinal WHERE n < ?2)
      INSERT INTO monitored_domain (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
      SELECT ?1, printf('scope-%03d.example.invalid', n), ?4, 'central', printf('%048x', n + ?3), 1
      FROM ordinal`)
      .bind(tenantId, neighbourCount, firstToken, now),
  ]);

  // One owned row and one row per neighbour in every cascade table. IDs are domain-scoped
  // except for globally unique tokens/credentials/changes. Credentials have a rotation chain.
  const scopedInsert = (columns: string, values: string) =>
    database
      .prepare(`INSERT INTO ${columns} SELECT ${values} FROM monitored_domain WHERE tenant_id = ?1`)
      .bind(tenantId);
  await database.batch([
    scopedInsert(
      "dependency_state (tenant_id, policy_domain, dependency_kind, dependency, status, detail, checked_at, state_changed_at)",
      "tenant_id, domain, 'spf-include', domain, 'healthy', 'shape', added_at, added_at",
    ),
    scopedInsert(
      "domain_dns_snapshot (tenant_id, id, domain, observed_at, trigger)",
      "tenant_id, domain, domain, added_at, 'scheduled'",
    ),
    scopedInsert(
      "domain_dns_snapshot_record (tenant_id, snapshot_id, record_kind, lookup_name, record_type, selector_key, answer_index, state, value)",
      "tenant_id, domain, 'dkim', 'sample._domainkey', 'TXT', 'sample', 0, 'present', 'shape'",
    ),
    scopedInsert(
      "dkim_key_observation (tenant_id, snapshot_id, domain, selector, lookup_name, observed_at, state, answer_count)",
      "tenant_id, domain, domain, 'sample', 'sample._domainkey', added_at, 'absent', 0",
    ),
    // The DKIM snapshot-record trigger supplies the dkim_selector_snapshot_history row.
    scopedInsert(
      "ingest_receipt_event (tenant_id, r2_key, reporter_domain, received_at, parsed_at)",
      "tenant_id, domain, domain, added_at, added_at",
    ),
    scopedInsert(
      "dmarc_aggregate_arrival (tenant_id, r2_key, policy_domain, received_at, parsed_at)",
      "tenant_id, domain, domain, added_at, added_at",
    ),
    scopedInsert(
      "hosted_bimi_asset (tenant_id, domain, created_at, updated_at)",
      "tenant_id, domain, added_at, added_at",
    ),
    scopedInsert(
      "hosted_spf_target (tenant_id, target_id, policy_domain, status, created_at, updated_at)",
      "tenant_id, domain, domain, 'pending', added_at, added_at",
    ),
    scopedInsert(
      "hosted_spf_change (tenant_id, target_id, action, outcome, occurred_at)",
      "tenant_id, domain, 'request', 'accepted', added_at",
    ),
    scopedInsert(
      "hosted_spf_portability_bundle (tenant_id, target_id, portable_record, staged_at, cleanup_after)",
      `tenant_id, domain, 'shape', added_at, '${later}'`,
    ),
    scopedInsert(
      `hosted_spf_revision (tenant_id, revision_id, target_id, source_cidrs_json, txt_value,
      txt_sha256, ttl, parent_spf_before, parent_spf_after, graph_proof_sha256, graph_lookup_count_before,
      graph_lookup_count_after, graph_void_lookup_count, requested_at, requested_by)`,
      "tenant_id, domain, domain, '[]', 'shape', 'shape', 300, 'shape', 'shape', 'shape', 0, 1, 0, added_at, 'fixture'",
    ),
    scopedInsert(
      "inbound_channel_v2 (tenant_id, channel_id, opt_in_state, address_token, provider_path, receipt_verification_state, enabled_at, updated_at)",
      "tenant_id, substr(report_token, -32), 'enabled', report_token, 'google-workspace', 'unverified', added_at, added_at",
    ),
    scopedInsert(
      "inbound_receiving_route_v2 (tenant_id, channel_id, receiving_domain, expected_mailbox_domains_json, approved_gateway_domains_json, updated_at)",
      "tenant_id, substr(report_token, -32), domain, json_array(domain), '[]', added_at",
    ),
    scopedInsert(
      "lockdown_state (tenant_id, policy_domain, status, checked_at, state_changed_at, records_json)",
      "tenant_id, domain, 'locked', added_at, added_at, '[]'",
    ),
    scopedInsert(
      "mta_sts_policy_version (tenant_id, domain, policy_id, mode, mx_patterns, max_age, body, created_at)",
      "tenant_id, domain, 'Testing', 'testing', '[]', 86400, 'shape', added_at",
    ),
    scopedInsert(
      `pending_change (tenant_id, id, policy_domain, record_key, record_kind, record_name, record_type,
      current_values_json, proposed_values_json, evidence_json, state, detected_at, expires_at)`,
      `tenant_id, report_token, domain, domain, 'fixture', domain, 'TXT', '[]', '[]', '{}', 'verified', added_at, '${later}'`,
    ),
    scopedInsert(
      "pending_change_transition (tenant_id, change_id, from_state, to_state, actor, detail_json, occurred_at)",
      "tenant_id, report_token, 'applying', 'verified', 'fixture', '{}', added_at",
    ),
    scopedInsert(
      "probe_address (tenant_id, domain, token_hash, issued_at, expires_at)",
      `tenant_id, domain, '0000000000000000' || report_token, added_at, '${later}'`,
    ),
    scopedInsert(
      "probe_result (tenant_id, result_id, domain, received_at, verdicts_json, explanation_json)",
      "tenant_id, domain, domain, added_at, '[]', '[]'",
    ),
    scopedInsert(
      "registration_refresh_outcome (tenant_id, domain, outcome, recorded_at)",
      "tenant_id, domain, 'skipped', added_at",
    ),
    scopedInsert(
      "registration_state (tenant_id, domain, observed_at, lock_codes_json, nameservers_json, rdap_url, changed_fields_json)",
      "tenant_id, domain, added_at, '[]', '[]', 'https://rdap.example.invalid/', '[]'",
    ),
    scopedInsert(
      "relay_credential (tenant_id, credential_id, secret_hash, from_domain, envelope_allowlist_json, rate_limit_per_minute, state, issued_at)",
      "tenant_id, report_token, printf('%064x',0), domain, '[]', 1, 'active', added_at",
    ),
    scopedInsert(
      "relay_credential (tenant_id, credential_id, secret_hash, from_domain, envelope_allowlist_json, rate_limit_per_minute, state, rotated_from_credential_id, issued_at)",
      `tenant_id, 'rotated-' || report_token, printf('%064x',0), domain, '[]', 1, 'active', report_token, '${later}'`,
    ),
    scopedInsert(
      "relay_send (tenant_id, send_id, credential_id, from_domain, outcome, reason, created_at)",
      "tenant_id, domain, report_token, domain, 'accepted', 'fixture', added_at",
    ),
    scopedInsert(
      "relay_report_proof (tenant_id, proof_id, send_id, expected_external_report_id, created_at)",
      "tenant_id, domain, domain, domain, added_at",
    ),
    scopedInsert(
      "subdomain_observation (tenant_id, policy_domain, subdomain, provenance, first_observed_at, last_observed_at)",
      "tenant_id, domain, 'sample.' || domain, 'report', added_at, added_at",
    ),
  ]);
}
