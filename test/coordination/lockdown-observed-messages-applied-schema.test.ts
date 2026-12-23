import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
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

afterEach(() => {
  vi.unstubAllGlobals();
});

it("counts only included DMARC aggregate reports of the last 30 days in the scheduled refresh", async () => {
  // No DNS in this test. The count alone is under test.
  vi.stubGlobal("fetch", () => Promise.reject(new Error("no network")));
  const database = required(env.DB);
  const tenantId = "default";
  const policyDomain = "parked-count.invalid";
  const now = Math.floor(Date.now() / 1_000);
  const old = now - 31 * 86_400;

  await createD1MonitoredDomainStore(database).insert(
    tenantId,
    policyDomain,
    "central",
    "b".repeat(48),
    new Date().toISOString(),
  );
  await database
    .prepare(
      "UPDATE monitored_domain SET intentionally_non_sending = 1 WHERE tenant_id = ? AND domain = ?",
    )
    .bind(tenantId, policyDomain)
    .run();

  // Each row has its own message count, so a wrong total names the rows it took.
  await database.batch(
    [
      report(database, 1, policyDomain, "dmarc-aggregate", now, "include", 1),
      report(database, 2, policyDomain, "dmarc-aggregate", now, null, 2),
      report(database, 3, policyDomain, "dmarc-aggregate", old, "include", 4),
      report(database, 4, policyDomain, "dmarc-aggregate", now, "exclude", 8),
      report(database, 5, policyDomain, "dmarc-failure", now, "include", 16),
    ].flat(),
  );

  const handler = createAlertEvaluationHandler({
    DB: database,
    CACHE: required(env.CACHE),
    REFERENCE_DATA: required(env.REFERENCE_DATA),
    DNS_RESOLVER_PRIMARY: "https://resolver.invalid/dns-query",
    DNS_RESOLVER_SECONDARY: "https://resolver-backup.invalid/dns-query",
    REPORTING_DOMAIN: "reports.example.invalid",
    APPLICATION_BASE_URL: "https://app.example.invalid",
    EMAIL: required(env.EMAIL),
    TENANT_COORDINATOR: required(env.TENANT_COORDINATOR),
    ALERT_CHANNEL_APPROVED_HOSTS: "[]",
  });
  await handler.runChunk({
    tenantId,
    leaseId: crypto.randomUUID(),
    cursor: null,
    deadlineAt: Date.now() + 10_000,
  });

  await expect(
    database
      .prepare(
        "SELECT observed_message_count FROM lockdown_state WHERE tenant_id = ? AND policy_domain = ?",
      )
      .bind(tenantId, policyDomain)
      .first(),
  ).resolves.toEqual({ observed_message_count: 3 });
});

function report(
  database: D1Database,
  id: number,
  policyDomain: string,
  reportType: "dmarc-aggregate" | "dmarc-failure",
  periodEnd: number,
  disposition: "include" | "exclude" | null,
  messages: number,
): D1PreparedStatement[] {
  const assessed = disposition !== null;
  const receivedAt = new Date().toISOString();
  return [
    database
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
           ?, 'default', ?, 'Synthetic reporter', ?, ?, ?, ?, ?, ?,
           'rfc9990', ?, 1, 1, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?
         )`,
      )
      .bind(
        id,
        reportType,
        `reporter-${String(id)}@example.invalid`,
        `external-${String(id)}`,
        policyDomain,
        periodEnd - 1,
        periodEnd,
        `raw/synthetic/${String(id)}`,
        receivedAt,
        "a".repeat(64),
        assessed ? `sender-${String(id)}@example.invalid` : null,
        assessed ? 1 : null,
        assessed ? 1 : null,
        assessed ? receivedAt : null,
        assessed ? "Synthetic assessment" : null,
        assessed ? "operator-upload" : null,
        assessed ? receivedAt : null,
        assessed ? 100 : null,
        assessed ? 0 : null,
        assessed ? (disposition === "exclude" ? 1 : 0) : null,
        disposition,
      ),
    database
      .prepare(
        `INSERT INTO dmarc_row (
           tenant_id, report_id, source_ip, count, disposition, dkim_evaluated,
           spf_evaluated, header_from
         ) VALUES ('default', ?, '192.0.2.1', ?, 'none', 'pass', 'pass', ?)`,
      )
      .bind(id, messages, policyDomain),
  ];
}

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("required test binding is missing");
  return value;
}
