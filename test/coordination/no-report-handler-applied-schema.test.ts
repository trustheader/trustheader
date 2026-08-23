import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import type { AlertRuleEvaluationContext } from "../../src/alerting/evaluation";
import { createD1NoReportProvider } from "../../src/alerting/evaluators/no-report";
import { createAlertEvaluationHandler } from "../../src/coordination/handlers";
import { createD1MonitoredDomainStore } from "../../src/data/domains";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    DB: D1Database;
    TEST_MIGRATIONS: D1Migration[];
  }
}

beforeAll(async () => {
  await applyD1Migrations(required(env.DB), env.TEST_MIGRATIONS);
});

it("provisions and fires one no-report rule through the applied-schema handler", async () => {
  const database = required(env.DB);
  const tenantId = "default";
  const policyDomain = "no-report-handler.invalid";
  const channelId = "no-report-proof";
  const now = new Date();
  const addedAt = new Date(now.getTime() - 2 * 86_400_000).toISOString();
  const frozenAt = new Date(now.getTime() - 1_000).toISOString();
  const periodStart = new Date(now.getTime() - 86_400_000).toISOString();

  await createD1MonitoredDomainStore(database).insert(
    tenantId,
    policyDomain,
    "central",
    "a".repeat(48),
    addedAt,
  );
  const rule = await database
    .prepare(
      `SELECT id, config_json, is_enabled
       FROM alert_rule
       WHERE tenant_id = ? AND rule_type = 'no-report' AND subject_domain = ?`,
    )
    .bind(tenantId, policyDomain)
    .first<{ id: number; config_json: string; is_enabled: number }>();
  if (rule === null) throw new Error("no-report rule was not provisioned");
  const config = JSON.parse(rule.config_json) as Record<string, unknown>;
  await database.batch([
    database
      .prepare(
        `INSERT INTO alert_channel
           (tenant_id, channel_id, kind, enabled, target, created_at,
            last_attempt_at, last_outcome)
         VALUES (?, ?, 'webhook', 1, ?, ?, NULL, NULL)`,
      )
      .bind(tenantId, channelId, "https://hooks.example.com/no-report", now.toISOString()),
    database
      .prepare(
        `UPDATE alert_rule
         SET config_json = ?, is_enabled = 1, updated_at = ?
         WHERE tenant_id = ? AND id = ?`,
      )
      .bind(
        JSON.stringify({ ...config, channelIds: [channelId] }),
        now.toISOString(),
        tenantId,
        rule.id,
      ),
    database
      .prepare(
        `INSERT INTO alert_digest
           (tenant_id, digest_id, channel_id, period_start, period_end, state)
         VALUES (?, ?, ?, ?, ?, 'delivered')`,
      )
      .bind(tenantId, crypto.randomUUID(), channelId, periodStart, frozenAt),
  ]);

  const handler = createAlertEvaluationHandler({
    DB: database,
    CACHE: required(env.CACHE),
    REFERENCE_DATA: required(env.REFERENCE_DATA),
    DNS_RESOLVER_PRIMARY: required(env.DNS_RESOLVER_PRIMARY),
    DNS_RESOLVER_SECONDARY: required(env.DNS_RESOLVER_SECONDARY),
    REPORTING_DOMAIN: required(env.REPORTING_DOMAIN),
    APPLICATION_BASE_URL: "https://app.example.invalid",
    EMAIL: required(env.EMAIL),
    TENANT_COORDINATOR: required(env.TENANT_COORDINATOR),
    ALERT_CHANNEL_APPROVED_HOSTS: '["hooks.example.com"]',
  });
  await expect(
    handler.runChunk({
      tenantId,
      leaseId: crypto.randomUUID(),
      cursor: null,
      deadlineAt: Date.now() + 10_000,
    }),
  ).resolves.toMatchObject({ outcome: "complete" });

  const evaluation = await database
    .prepare(
      `SELECT scope_kind, domain
       FROM alert_rule_evaluation
       WHERE tenant_id = ? AND alert_rule_id = ?`,
    )
    .bind(tenantId, rule.id)
    .all();
  const event = await database
    .prepare(
      `SELECT id, event_key, event_type, severity, delivery_state
       FROM alert_event
       WHERE tenant_id = ? AND alert_rule_id = ?`,
    )
    .bind(tenantId, rule.id)
    .first<{
      id: number;
      event_key: string;
      event_type: string;
      severity: string;
      delivery_state: string;
    }>();
  if (event === null) throw new Error("no-report event was not created");
  const membership = await database
    .prepare(
      `SELECT digest.state, member.channel_id
       FROM alert_digest_member AS member
       INNER JOIN alert_digest AS digest
         ON digest.tenant_id = member.tenant_id
        AND digest.digest_id = member.digest_id
        AND digest.channel_id = member.channel_id
       WHERE member.tenant_id = ? AND member.event_id = ?`,
    )
    .bind(tenantId, event.id)
    .all();
  const attempts = await database
    .prepare(
      `SELECT COUNT(*) AS count FROM alert_delivery_attempt
       WHERE tenant_id = ? AND (event_id = ? OR digest_id IN (
         SELECT digest_id FROM alert_digest_member
         WHERE tenant_id = ? AND event_id = ?
       ))`,
    )
    .bind(tenantId, event.id, tenantId, event.id)
    .first<{ count: number }>();

  expect(evaluation.results).toEqual([{ scope_kind: "domain", domain: policyDomain }]);
  expect(event).toMatchObject({
    event_key: `${String(rule.id)}:${policyDomain}:no-report`,
    event_type: "no-report",
    severity: "warn",
    delivery_state: "digested",
  });
  expect(membership.results).toEqual([{ state: "open", channel_id: channelId }]);
  expect(attempts).toEqual({ count: 0 });
});

it("admits parsed SMTP aggregate arrivals independently of authenticity and enforces applicability", async () => {
  const database = required(env.DB);
  const tenantId = "default";
  const policyDomain = "no-report-provider.invalid";
  const epoch = "2026-08-20T00:00:00.000Z";
  await createD1MonitoredDomainStore(database).insert(
    tenantId,
    policyDomain,
    "central",
    "b".repeat(48),
    epoch,
  );
  await database.batch([
    reportInsert(
      database,
      2_400_001,
      policyDomain,
      "dmarc-aggregate",
      "include",
      "email-routing-activity",
      "2026-08-22T00:00:00.000Z",
    ),
    reportInsert(
      database,
      2_400_002,
      policyDomain,
      "dmarc-aggregate",
      "include",
      "operator-upload",
      "2026-08-23T00:00:00.000Z",
    ),
    reportInsert(
      database,
      2_400_003,
      policyDomain,
      "tlsrpt",
      "include",
      "email-routing-activity",
      "2026-08-23T01:00:00.000Z",
    ),
    reportInsert(
      database,
      2_400_004,
      policyDomain,
      "dmarc-failure",
      "include",
      "email-routing-activity",
      "2026-08-23T02:00:00.000Z",
    ),
    reportInsert(
      database,
      2_400_005,
      policyDomain,
      "dmarc-aggregate",
      "exclude",
      "email-routing-activity",
      "2026-08-23T03:00:00.000Z",
    ),
    receiptInsert(database, 2_400_001, "2026-08-22T00:00:00.000Z"),
    arrivalInsert(database, 2_400_001, policyDomain, "2026-08-22T00:00:00.000Z"),
    receiptInsert(database, 2_400_005, "2026-08-23T03:00:00.000Z"),
    arrivalInsert(database, 2_400_005, policyDomain, "2026-08-23T03:00:00.000Z"),
  ]);
  const provider = createD1NoReportProvider(database);
  const context = noReportContext(tenantId, policyDomain);

  await expect(provider.load(context)).resolves.toEqual({
    expectationStartedAt: epoch,
    lastQualifyingReceivedAt: "2026-08-23T03:00:00.000Z",
  });

  await database
    .prepare(
      `UPDATE monitored_domain SET intentionally_non_sending = 1
       WHERE tenant_id = ? AND domain = ?`,
    )
    .bind(tenantId, policyDomain)
    .run();
  await expect(provider.load(context)).resolves.toBeNull();

  await database
    .prepare(
      `UPDATE monitored_domain
       SET intentionally_non_sending = 0, is_active = 0
       WHERE tenant_id = ? AND domain = ?`,
    )
    .bind(tenantId, policyDomain)
    .run();
  await expect(provider.load(context)).resolves.toBeNull();

  await database.batch([
    database
      .prepare(
        `UPDATE monitored_domain SET is_active = 1
         WHERE tenant_id = ? AND domain = ?`,
      )
      .bind(tenantId, policyDomain),
    database
      .prepare(
        `UPDATE ingest_address SET state = 'removed'
         WHERE tenant_id = ? AND policy_domain = ? AND state = 'active'`,
      )
      .bind(tenantId, policyDomain),
  ]);
  await expect(provider.load(context)).rejects.toThrow(
    "no-report domain has no single matching active ingest address",
  );
});

it("reconciles one stable no-report rule across domain lifecycle changes", async () => {
  const database = required(env.DB);
  const tenantId = "default";
  const policyDomain = "no-report-lifecycle.invalid";
  const store = createD1MonitoredDomainStore(database);
  const firstEpoch = "2026-08-20T00:00:00.000Z";
  const reactivatedAt = "2026-08-22T00:00:00.000Z";
  const readdedAt = "2026-08-23T00:00:00.000Z";
  await store.insert(tenantId, policyDomain, "central", "c".repeat(48), firstEpoch);
  const firstRule = await noReportRule(database, tenantId, policyDomain);
  await database
    .prepare(
      `UPDATE alert_rule SET config_json = ?, is_enabled = 1
       WHERE tenant_id = ? AND id = ?`,
    )
    .bind(
      JSON.stringify({
        ...JSON.parse(firstRule.config_json),
        channelIds: ["operator-choice"],
        parameters: { severity: "warn", expectedReportIntervalSeconds: 172_800 },
      }),
      tenantId,
      firstRule.id,
    )
    .run();

  await expect(
    store.update(tenantId, policyDomain, "central", 0, null, "2026-08-21T00:00:00.000Z"),
  ).resolves.toBe(true);
  expect(await domainLifecycle(database, tenantId, policyDomain)).toEqual({
    is_active: 0,
    report_expectation_started_at: firstEpoch,
    address_state: "inactive",
  });

  await expect(
    store.update(tenantId, policyDomain, "central", 1, null, reactivatedAt),
  ).resolves.toBe(true);
  expect(await domainLifecycle(database, tenantId, policyDomain)).toEqual({
    is_active: 1,
    report_expectation_started_at: reactivatedAt,
    address_state: "active",
  });

  await expect(store.remove(tenantId, policyDomain)).resolves.toBe(true);
  expect(await domainLifecycle(database, tenantId, policyDomain)).toEqual({
    is_active: null,
    report_expectation_started_at: null,
    address_state: "removed",
  });
  await expect(
    createD1NoReportProvider(database).load(noReportContext(tenantId, policyDomain)),
  ).resolves.toBeNull();
  const retained = await noReportRule(database, tenantId, policyDomain);
  expect(retained).toMatchObject({ id: firstRule.id, is_enabled: 1 });

  await store.insert(tenantId, policyDomain, "central", "d".repeat(48), readdedAt);
  const reconciled = await noReportRule(database, tenantId, policyDomain);
  expect(reconciled).toEqual(retained);
  expect(JSON.parse(reconciled.config_json)).toMatchObject({
    channelIds: ["operator-choice"],
    parameters: { expectedReportIntervalSeconds: 172_800 },
  });
  expect(await domainLifecycle(database, tenantId, policyDomain)).toEqual({
    is_active: 1,
    report_expectation_started_at: readdedAt,
    address_state: "active",
  });
});

async function noReportRule(
  database: D1Database,
  tenantId: string,
  policyDomain: string,
): Promise<{ id: number; config_json: string; is_enabled: number }> {
  const row = await database
    .prepare(
      `SELECT id, config_json, is_enabled FROM alert_rule
       WHERE tenant_id = ? AND rule_type = 'no-report' AND subject_domain = ?`,
    )
    .bind(tenantId, policyDomain)
    .first<{ id: number; config_json: string; is_enabled: number }>();
  if (row === null) throw new Error("no-report rule missing");
  return row;
}

async function domainLifecycle(
  database: D1Database,
  tenantId: string,
  policyDomain: string,
): Promise<{
  is_active: number | null;
  report_expectation_started_at: string | null;
  address_state: string | null;
}> {
  const row = await database
    .prepare(
      `SELECT domain.is_active, domain.report_expectation_started_at,
              CASE
                WHEN domain.domain IS NOT NULL THEN (
                  SELECT address.state
                  FROM ingest_address AS address
                  WHERE address.tenant_id = identity.tenant_id
                    AND address.policy_domain = identity.policy_domain
                    AND (
                      (domain.ingest_mode = 'central'
                        AND address.address_kind = 'central-token'
                        AND address.address_key = domain.report_token)
                      OR
                      (domain.ingest_mode = 'per-zone'
                        AND address.address_kind = 'per-zone-domain'
                        AND address.address_key = domain.domain)
                    )
                  LIMIT 1
                )
                ELSE (
                  SELECT address.state
                  FROM ingest_address AS address
                  WHERE address.tenant_id = identity.tenant_id
                    AND address.policy_domain = identity.policy_domain
                  ORDER BY address.updated_at DESC
                  LIMIT 1
                )
              END AS address_state
       FROM (SELECT ? AS tenant_id, ? AS policy_domain) AS identity
       LEFT JOIN monitored_domain AS domain
         ON domain.tenant_id = identity.tenant_id
        AND domain.domain = identity.policy_domain
       LIMIT 1`,
    )
    .bind(tenantId, policyDomain)
    .first<{
      is_active: number | null;
      report_expectation_started_at: string | null;
      address_state: string | null;
    }>();
  if (row === null) throw new Error("domain lifecycle projection missing");
  return row;
}

function reportInsert(
  database: D1Database,
  id: number,
  policyDomain: string,
  reportType: "dmarc-aggregate" | "dmarc-failure" | "tlsrpt",
  disposition: "include" | "exclude",
  provenance: "email-routing-activity" | "operator-upload",
  receivedAt: string,
): D1PreparedStatement {
  return database
    .prepare(
      `INSERT INTO report (
         id, tenant_id, report_type, reporter_org, reporter_email,
         external_report_id, policy_domain, period_start, period_end, r2_key,
         schema_generation, received_at, record_count, raw_size, sha256,
         authenticity_envelope_from, authenticity_spf_aligned,
         authenticity_dkim_aligned, authenticity_assessed_at,
         authenticity_detail, authenticity_provenance_source,
         authenticity_provenance_observed_at, authenticity_source_event_id,
         authenticity_confidence_score, authenticity_flagged,
         authenticity_excluded_by_default, authenticity_effective_disposition
       ) VALUES (
         ?, 'default', ?, 'Synthetic reporter', ?, ?, ?, 1, 2, ?,
         'rfc9990', ?, 1, 1, ?, ?, 1, 1, ?, 'Synthetic assessment', ?, ?, ?,
         100, 0, ?, ?
       )`,
    )
    .bind(
      id,
      reportType,
      `reporter-${String(id)}@example.invalid`,
      `external-${String(id)}`,
      policyDomain,
      `raw/synthetic/${String(id)}`,
      receivedAt,
      "a".repeat(64),
      `sender-${String(id)}@example.invalid`,
      receivedAt,
      provenance,
      receivedAt,
      provenance === "email-routing-activity" ? `event-${String(id)}` : null,
      disposition === "exclude" ? 1 : 0,
      disposition,
    );
}

function receiptInsert(database: D1Database, id: number, receivedAt: string): D1PreparedStatement {
  return database
    .prepare(
      `INSERT INTO ingest_receipt_event (
         tenant_id, r2_key, reporter_domain, received_at, ingest_origin
       ) VALUES ('default', ?, 'reporter.invalid', ?, 'smtp')`,
    )
    .bind(`raw/synthetic/${String(id)}`, receivedAt);
}

function arrivalInsert(
  database: D1Database,
  id: number,
  policyDomain: string,
  receivedAt: string,
): D1PreparedStatement {
  return database
    .prepare(
      `INSERT INTO dmarc_aggregate_arrival (
         tenant_id, r2_key, policy_domain, received_at, parsed_at
       ) VALUES ('default', ?, ?, ?, ?)`,
    )
    .bind(`raw/synthetic/${String(id)}`, policyDomain, receivedAt, receivedAt);
}

function noReportContext(tenantId: string, policyDomain: string): AlertRuleEvaluationContext {
  const config = {
    configVersion: 1 as const,
    delivery: "digest" as const,
    scope: [policyDomain],
    channelIds: ["primary"],
    threshold: 1,
    evaluationIntervalSeconds: 3_600,
    dedupeWindowSeconds: 86_400,
    baselineWindowDays: null,
    comparisonWindowDays: null,
    suppressions: [],
    parameters: { severity: "warn", expectedReportIntervalSeconds: 86_400 },
  };
  return {
    tenantId,
    policyDomain,
    rule: {
      ruleId: 24,
      ruleType: "no-report",
      subjectDomain: policyDomain,
      enabled: true,
      severity: "warn",
      config,
    },
    config,
    now: new Date("2026-08-23T12:00:00.000Z"),
  };
}

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("required test binding is missing");
  return value;
}
