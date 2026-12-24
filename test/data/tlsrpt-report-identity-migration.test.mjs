import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, URL } from "node:url";

import { describe, expect, it } from "vitest";

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));
const migrationsDirectory = join(repositoryRoot, "migrations");
const graphTables = [
  "report",
  "dmarc_row",
  "dmarc_auth_dkim",
  "dmarc_auth_spf",
  "dmarc_override",
  "tlsrpt_policy",
  "tlsrpt_failure",
  "report_warning",
  "report_authenticity_reason",
  "report_authenticity_override",
  "report_authenticity_replay",
  "dmarc_failure_report",
  "bimi_reporting_evidence",
  "spoof_incident_evidence",
];

describe("TLS-RPT report identity migration 0106", () => {
  it("scopes TLS-RPT uniqueness by policy domain, provenance, and digest while preserving non-TLS-RPT uniqueness", () => {
    const database = databaseThrough();

    try {
      // Two TLS-RPT reports for different policy domains with identical external identity both store.
      insertTlsReport(database, {
        policyDomain: "alpha.example.invalid",
        envelopeFrom: "",
        sha256: "1".repeat(64),
        contentSha256: "a".repeat(64),
        r2Key: "raw/tlsrpt/2026-08-20/alpha.json",
      });
      insertTlsReport(database, {
        policyDomain: "beta.example.invalid",
        envelopeFrom: "",
        sha256: "1".repeat(64),
        contentSha256: "a".repeat(64),
        r2Key: "raw/tlsrpt/2026-08-20/beta.json",
      });

      // Same policy domain and identity with a different content digest also stores (conflict preserved).
      insertTlsReport(database, {
        policyDomain: "alpha.example.invalid",
        envelopeFrom: "",
        sha256: "2".repeat(64),
        contentSha256: "b".repeat(64),
        r2Key: "raw/tlsrpt/2026-08-20/alpha-conflict.json",
      });

      // Same policy domain, identity, and content digest with a different provenance also stores.
      insertTlsReport(database, {
        policyDomain: "alpha.example.invalid",
        envelopeFrom: "sender@reporter.example.invalid",
        sha256: "3".repeat(64),
        contentSha256: "a".repeat(64),
        r2Key: "raw/tlsrpt/2026-08-20/alpha-email.eml",
      });

      // Same policy domain, identity, provenance, and decoded content digest is rejected even when raw sha256 differs.
      expect(() =>
        insertTlsReport(database, {
          policyDomain: "alpha.example.invalid",
          envelopeFrom: "",
          sha256: "9".repeat(64),
          contentSha256: "a".repeat(64),
          r2Key: "raw/tlsrpt/2026-08-20/alpha-duplicate.json",
        }),
      ).toThrow();

      expect(
        database.prepare("SELECT COUNT(*) AS count FROM report WHERE report_type = 'tlsrpt'").get(),
      ).toEqual({ count: 4 });

      // Non-TLS-RPT report types keep their existing uniqueness constraint.
      database.exec(`
        INSERT INTO report (
          tenant_id, report_type, reporter_email, external_report_id,
          policy_domain, period_start, period_end, r2_key, schema_generation,
          received_at, record_count, sha256
        ) VALUES (
          'default', 'dmarc-aggregate', 'reporter@example.invalid', 'dmarc-shared',
          'alpha.example.invalid', 100, 200, 'raw/dmarc-aggregate/2026-08-20/first.xml',
          'rfc9990', '2026-08-20T00:00:00Z', 1, '${"3".repeat(64)}'
        );
      `);
      expect(() =>
        database.exec(`
          INSERT INTO report (
            tenant_id, report_type, reporter_email, external_report_id,
            policy_domain, period_start, period_end, r2_key, schema_generation,
            received_at, record_count, sha256
          ) VALUES (
            'default', 'dmarc-aggregate', 'reporter@example.invalid', 'dmarc-shared',
            'beta.example.invalid', 100, 200, 'raw/dmarc-aggregate/2026-08-20/second.xml',
            'rfc9990', '2026-08-20T00:00:01Z', 1, '${"4".repeat(64)}'
          );
        `),
      ).toThrow();
    } finally {
      database.close();
    }
  });

  it("round-trips the complete populated dependency graph, counters, triggers, and catalog", () => {
    const database = databaseThrough("0105_inbound_signal_by_kind.sql");

    try {
      seedCompleteReportGraph(database);
      const rowsBefore = graphRows(database);
      const countersBefore = database
        .prepare("SELECT * FROM diagnostics_daily_counters ORDER BY tenant_id, day")
        .all();
      const columnsBefore = graphColumnInventory(database);
      const indexesBefore = graphIndexInventory(database);
      const triggersBefore = allTriggerInventory(database);
      const foreignKeysBefore = graphForeignKeyInventory(database);
      const reportCountsBefore = reportCounts(database);

      database.exec("BEGIN");
      database.exec(readMigration("0106_tlsrpt_report_identity.sql"));
      database.exec("COMMIT");

      const expectedRowsAfter = {
        ...rowsBefore,
        report: rowsBefore.report.map((serialized) => {
          const row = JSON.parse(serialized);
          return JSON.stringify({
            ...row,
            content_sha256: row.report_type === "tlsrpt" ? row.sha256 : null,
          });
        }),
      };
      expect(graphRows(database)).toEqual(expectedRowsAfter);
      expect(
        database.prepare("SELECT * FROM diagnostics_daily_counters ORDER BY tenant_id, day").all(),
      ).toEqual(countersBefore);
      expect(graphColumnInventory(database)).toEqual([
        ...columnsBefore.filter((column) => column.table === "report"),
        {
          table: "report",
          name: "content_sha256",
          type: "TEXT",
          notnull: 0,
          dflt_value: null,
          pk: 0,
        },
        ...columnsBefore.filter((column) => column.table !== "report"),
      ]);
      expect(allTriggerInventory(database)).toEqual(triggersBefore);
      expect(graphForeignKeyInventory(database)).toEqual(foreignKeysBefore);
      expect(reportCounts(database)).toEqual(reportCountsBefore);
      expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(
        database
          .prepare(
            `SELECT name FROM sqlite_master
             WHERE name LIKE 'migration_0106_%'`,
          )
          .all(),
      ).toEqual([]);

      const indexesAfter = graphIndexInventory(database);
      const expectedIndexes = [
        ...indexesBefore.filter(
          (index) =>
            !(
              index.table === "report" &&
              index.columns.join(",") ===
                "tenant_id,report_type,reporter_email,external_report_id,period_start,period_end" &&
              index.origin === "u"
            ),
        ),
        {
          table: "report",
          name: "report_identity_non_tlsrpt",
          unique: 1,
          origin: "c",
          partial: 1,
          columns: [
            "tenant_id",
            "report_type",
            "reporter_email",
            "external_report_id",
            "period_start",
            "period_end",
          ],
        },
        {
          table: "report",
          name: "report_identity_tlsrpt",
          unique: 1,
          origin: "c",
          partial: 1,
          columns: [
            "tenant_id",
            "policy_domain",
            "reporter_email",
            "external_report_id",
            "period_start",
            "period_end",
            "authenticity_envelope_from",
            "content_sha256",
          ],
        },
      ].sort((left, right) =>
        `${left.table}:${left.name}`.localeCompare(`${right.table}:${right.name}`),
      );
      expect(indexesAfter).toEqual(expectedIndexes);
    } finally {
      database.close();
    }
  });
});

function databaseThrough(lastMigration) {
  const database = new DatabaseSync(":memory:");
  for (const migration of readdirSync(migrationsDirectory)
    .filter(
      (name) => name.endsWith(".sql") && (lastMigration === undefined || name <= lastMigration),
    )
    .sort()) {
    database.exec(readMigration(migration));
  }
  expect(database.prepare("PRAGMA foreign_keys").get()).toEqual({
    foreign_keys: 1,
  });
  return database;
}

function readMigration(name) {
  return readFileSync(join(migrationsDirectory, name), "utf8");
}

function insertTlsReport(database, { policyDomain, envelopeFrom, sha256, contentSha256, r2Key }) {
  database
    .prepare(
      `INSERT INTO report (
         tenant_id, report_type, reporter_email, external_report_id,
         policy_domain, period_start, period_end, r2_key, schema_generation,
         received_at, record_count, sha256, authenticity_envelope_from, content_sha256
       ) VALUES (
         'default', 'tlsrpt', 'tls@example.invalid', 'shared-tls-id',
         ?, 100, 200, ?, 'rfc8460', '2026-08-20T00:00:00Z', 1, ?, ?, ?
       )`,
    )
    .run(policyDomain, r2Key, sha256, envelopeFrom, contentSha256);
}

function seedCompleteReportGraph(database) {
  database.exec(`
    INSERT INTO ingest_receipt_event (
      tenant_id, r2_key, reporter_domain, received_at, ingest_origin
    ) VALUES (
      'default', 'raw/dmarc-aggregate/2026-08-20/aggregate.xml',
      'example.invalid', '2026-08-20T00:00:00Z', 'smtp'
    );

    INSERT INTO report (
      id, tenant_id, report_type, reporter_org, reporter_email,
      external_report_id, policy_domain, period_start, period_end, r2_key,
      schema_generation, received_at, record_count, discovery_method, raw_size,
      sha256, authenticity_envelope_from, authenticity_spf_aligned,
      authenticity_dkim_aligned, authenticity_assessed_at, authenticity_detail,
      authenticity_provenance_observed_at, authenticity_source_event_id,
      authenticity_confidence_score, authenticity_flagged,
      authenticity_excluded_by_default, authenticity_effective_disposition,
      raw_deleted_at, authenticity_provenance_source
    ) VALUES (
      10601, 'default', 'dmarc-aggregate', 'Example Reporter',
      'aggregate@example.invalid', 'aggregate-row', 'example.invalid', 100, 200,
      'raw/dmarc-aggregate/2026-08-20/aggregate.xml', 'rfc9990',
      '2026-08-20T00:00:00Z', 1, 'treewalk', 512,
      '${"0".repeat(64)}', 'bounce@example.invalid', 1, 0,
      '2026-08-20T00:01:00Z', 'safe detail', '2026-08-20T00:00:30Z', NULL,
      75, 1, 1, 'exclude', NULL, 'operator-upload'
    );
    INSERT INTO report (
      id, tenant_id, report_type, reporter_email, external_report_id,
      policy_domain, period_start, period_end, r2_key, schema_generation,
      received_at, record_count, sha256, authenticity_envelope_from
    ) VALUES (
      10602, 'default', 'tlsrpt', 'tls@example.invalid', 'tls-row',
      'example.invalid', 100, 200, 'raw/tlsrpt/2026-08-20/tls.json',
      'rfc8460', '2026-08-20T00:00:00Z', 1, '${"a".repeat(64)}', ''
    );
    INSERT INTO report (
      id, tenant_id, report_type, reporter_email, external_report_id,
      policy_domain, period_start, period_end, r2_key, schema_generation,
      received_at, record_count
    ) VALUES (
      10603, 'default', 'dmarc-failure', 'failure@example.invalid',
      'failure-row', 'example.invalid', 100, 200,
      'raw/dmarc-failure/2026-08-20/failure.eml', 'rfc9991',
      '2026-08-20T00:00:00Z', 1
    );

    INSERT INTO dmarc_row (
      id, tenant_id, report_id, source_ip, count, disposition,
      dkim_evaluated, spf_evaluated, header_from, envelope_from, envelope_to
    ) VALUES (
      10610, 'default', 10601, '192.0.2.1', 1, 'none', 'pass', 'fail',
      'example.invalid', NULL, NULL
    );
    INSERT INTO dmarc_auth_dkim
      (tenant_id, dmarc_row_id, domain, selector, result, human_result)
    VALUES
      ('default', 10610, 'example.invalid', 'selector', 'pass', NULL);
    INSERT INTO dmarc_auth_spf
      (tenant_id, dmarc_row_id, domain, scope, result)
    VALUES ('default', 10610, 'example.invalid', 'mfrom', 'pass');
    INSERT INTO dmarc_override
      (tenant_id, dmarc_row_id, reason_type, comment)
    VALUES ('default', 10610, 'forwarded', 'safe comment');

    INSERT INTO tlsrpt_policy (
      id, tenant_id, report_id, policy_type, policy_domain, mx_host,
      success_count, failure_count
    ) VALUES (
      10620, 'default', 10602, 'sts', 'example.invalid', 'mx.example.invalid',
      1, 1
    );
    INSERT INTO tlsrpt_failure (
      tenant_id, tlsrpt_policy_id, result_type, sending_mta_ip,
      receiving_mx_hostname, receiving_mx_helo, receiving_ip,
      failed_session_count, additional_information, failure_reason_code
    ) VALUES (
      'default', 10620, 'certificate-expired', '192.0.2.2',
      'mx.example.invalid', 'mx.example.invalid', '192.0.2.3', 1,
      'https://example.invalid/detail', 'safe-code'
    );

    INSERT INTO report_warning (
      tenant_id, report_id, warning_index, code, path, message
    ) VALUES ('default', 10601, 0, 'compatibility', NULL, 'safe warning');
    INSERT INTO report_authenticity_reason (
      tenant_id, report_id, reason_index, code, signal, detail
    ) VALUES (
      'default', 10601, 0, 'envelope-aligned', 'supporting', 'safe reason'
    );
    INSERT INTO report_authenticity_override (
      tenant_id, report_id, override_id, decision, reason, actor, at, commit_order
    ) VALUES (
      'default', 10603, 'override-1', 'exclude', 'safe reason', 'operator',
      '2026-08-20T00:02:00Z', 1
    );
    INSERT INTO report_authenticity_replay (
      tenant_id, report_id, state, failure_detail, claim_token, updated_at
    ) VALUES (
      'default', 10601, 'completed', NULL, NULL, '2026-08-20T00:03:00Z'
    );
    INSERT INTO dmarc_failure_report (
      tenant_id, report_id, feedback_type, auth_failure, identity_alignment,
      delivery_result, reported_domain, source_ip, arrival_date,
      original_envelope_id, original_mail_from_domain,
      original_rcpt_to_domain, dkim_domain, dkim_selector,
      dkim_identity_domain, spf_dns, schema_generation
    ) VALUES (
      'default', 10603, 'auth-failure', '["dmarc"]', 'dkim', 'delivered',
      'example.invalid', '192.0.2.1', '2026-08-20T00:00:00Z', 'envelope-1',
      'sender.example.invalid', 'recipient.example.invalid',
      'example.invalid', 'selector', 'example.invalid', 'example.invalid',
      'rfc9991'
    );
    INSERT INTO bimi_reporting_evidence (
      tenant_id, report_id, policy_domain, namespace, status, projection_json, observed_at
    ) VALUES (
      'default', 10601, 'example.invalid', 'urn:ietf:params:xml:ns:bimi',
      'available', '{"supported":true}', '2026-08-20T00:04:00Z'
    );
    INSERT INTO source (
      tenant_id, ip, ptr, fcrdns_ok, asn, as_org, provider_key, classification,
      first_seen, last_seen
    ) VALUES (
      'default', '192.0.2.1', 'mail.example.invalid', 1, 64500, 'Synthetic AS',
      NULL, 'unknown', '2026-08-20T00:00:00Z', '2026-08-20T00:00:00Z'
    );
    INSERT INTO spoof_incident (
      tenant_id, incident_id, source_ip, source_network, status, opened_at,
      last_observed_at, resolution, updated_at, updated_by
    ) VALUES (
      'default', 'inc-1', '192.0.2.1', '192.0.2.0/24', 'open',
      '2026-08-20T00:00:00Z', '2026-08-20T00:00:00Z', NULL,
      '2026-08-20T00:00:00Z', 'operator'
    );
    INSERT INTO spoof_incident_evidence (
      tenant_id, incident_id, observation_key, report_id, source_ip,
      source_network, observed_at, volume, verdict, verdict_quality,
      policy_domain, recipient_domain, reporter_org, report_period_start,
      report_period_end
    ) VALUES (
      'default', 'inc-1', 'obs-1', 10601, '192.0.2.1', '192.0.2.0/24',
      '2026-08-20T00:00:00Z', 1, 'fail', 'observed', 'example.invalid',
      NULL, 'Example Reporter', '2026-08-19T00:00:00Z', '2026-08-19T23:59:59Z'
    );
  `);
}

function graphRows(database) {
  return Object.fromEntries(
    graphTables.map((table) => [
      table,
      database
        .prepare(`SELECT * FROM ${table}`)
        .all()
        .map((row) => JSON.stringify(row))
        .sort(),
    ]),
  );
}

function graphColumnInventory(database) {
  return graphTables.flatMap((table) =>
    database
      .prepare(`PRAGMA table_info(${table})`)
      .all()
      .map(({ name, type, notnull, dflt_value, pk }) => ({
        table,
        name,
        type,
        notnull,
        dflt_value,
        pk,
      })),
  );
}

function graphIndexInventory(database) {
  return graphTables
    .flatMap((table) =>
      database
        .prepare(`PRAGMA index_list(${table})`)
        .all()
        .map(({ name, unique, origin, partial }) => ({
          table,
          name,
          unique,
          origin,
          partial,
          columns: database
            .prepare(`PRAGMA index_info(${JSON.stringify(name)})`)
            .all()
            .map((column) => column.name),
        })),
    )
    .sort((left, right) =>
      `${left.table}:${left.name}`.localeCompare(`${right.table}:${right.name}`),
    );
}

function allTriggerInventory(database) {
  return database
    .prepare(
      `SELECT name, tbl_name, sql FROM sqlite_master
       WHERE type = 'trigger'
       ORDER BY name`,
    )
    .all()
    .map(({ name, tbl_name, sql }) => ({
      name,
      table: tbl_name,
      sql: sql.replaceAll(/\s+/g, " ").trim(),
    }));
}

function graphForeignKeyInventory(database) {
  return graphTables.flatMap((table) =>
    database
      .prepare(`PRAGMA foreign_key_list(${table})`)
      .all()
      .map(({ id, seq, table: parent, from, to, on_update, on_delete, match }) => ({
        table,
        id,
        seq,
        parent,
        from,
        to,
        on_update,
        on_delete,
        match,
      })),
  );
}

function reportCounts(database) {
  return database
    .prepare(
      `SELECT report_type, COUNT(*) AS count
       FROM report GROUP BY report_type ORDER BY report_type`,
    )
    .all();
}
