import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import {
  createD1RegistrationPersistence,
  createD1RegistrationStore,
  recordRegistrationRefreshSkipped,
  refreshRegistrationDomain,
} from "../../src/api/modules/registration";
import { createAlertEvaluationHandler } from "../../src/coordination/handlers";
import { createD1MonitoredDomainStore } from "../../src/data/domains";
import { createRdapClient, IANA_DNS_BOOTSTRAP_URL } from "../../src/domains/rdap";

const DAY = 86_400_000;

beforeAll(async () => {
  await applyD1Migrations(required(env.DB), env.TEST_MIGRATIONS);
});

it("writes a registration event only after an enabled rule observes a non-initial transition", async () => {
  const fixture = await registrationFixture("transition");
  const expiresAt = fixture.at(180);
  const before = registrationResponse(fixture.domain, expiresAt);
  const after = {
    ...before,
    status: ["client update prohibited"], // Transfer lock was removed, update lock remains.
    nameservers: [{ ldhName: `second-ns.${fixture.domain}` }],
    entities: [{ roles: ["registrant"], handle: "fixture-registrant-b" }],
  };

  expect(await fixture.observe(-3, before)).toBe("observed");
  expect(await fixture.rule()).toEqual({ is_enabled: 0 });
  await fixture.enable();
  await fixture.evaluate();
  expect(await fixture.events()).toEqual([]);

  expect(await fixture.observe(-2, after)).toBe("observed");
  // A failed lookup cannot erase a confirmed A-to-B change before evaluation sees it.
  expect(await fixture.observe(-1, null)).toBe("unavailable");
  await fixture.evaluate();
  const expected = [
    {
      domain: fixture.domain,
      event_type: "registration-change",
      event_key: `registration-change:${fixture.domain}:${fixture.at(-2)}`,
      detail: JSON.stringify({
        observedAt: fixture.at(-2),
        expiresAt,
        changedFields: ["lock-codes", "nameservers", "registrant-handle"],
        expiryWarningDays: 30,
      }),
    },
  ];
  expect(await fixture.events()).toEqual(expected);
  // A repeat evaluation and then a fresh, unchanged refresh cannot create a second event.
  await fixture.evaluate();
  expect(await fixture.observe(0, after)).toBe("observed");
  await fixture.evaluate();
  expect(await fixture.events()).toEqual(expected);
});

it("withholds expiry warnings during an unavailable or skipped refresh and resumes after recovery", async () => {
  const fixture = await registrationFixture("recovery");
  const expiresAt = fixture.at(10);
  const state = registrationResponse(fixture.domain, expiresAt);
  expect(await fixture.observe(-40, state)).toBe("observed");
  await fixture.enable();

  expect(await fixture.observe(-2, null)).toBe("unavailable");
  expect(await fixture.portfolio()).toMatchObject([
    { domain: fixture.domain, refreshOutcome: "unavailable", observedAt: fixture.at(-40) },
  ]);
  await fixture.evaluate();
  expect(await fixture.events()).toEqual([]);

  await fixture.skip(-1);
  expect(await fixture.portfolio()).toMatchObject([
    { domain: fixture.domain, refreshOutcome: "skipped", observedAt: fixture.at(-40) },
  ]);
  await fixture.evaluate();
  expect(await fixture.events()).toEqual([]);

  expect(await fixture.observe(0, state)).toBe("observed");
  expect(await fixture.portfolio()).toMatchObject([
    { domain: fixture.domain, refreshOutcome: "observed", observedAt: fixture.at(0) },
  ]);
  await fixture.evaluate();
  expect(await fixture.events()).toEqual([
    {
      domain: fixture.domain,
      event_type: "registration-expiry-approaching",
      event_key: `registration-expiry:${fixture.domain}:${expiresAt}`,
      detail: JSON.stringify({
        observedAt: fixture.at(0),
        expiresAt,
        changedFields: [],
        expiryWarningDays: 30,
      }),
    },
  ]);
});

function registrationResponse(domain: string, expiresAt: string) {
  return {
    objectClassName: "domain",
    ldhName: domain,
    events: [{ eventAction: "expiration", eventDate: expiresAt }],
    status: ["client transfer prohibited", "client update prohibited"],
    nameservers: [{ ldhName: `first-ns.${domain}` }],
    entities: [{ roles: ["registrant"], handle: "fixture-registrant-a" }],
    secureDNS: { delegationSigned: true },
  };
}

async function registrationFixture(label: string) {
  const database = required(env.DB);
  const tenantId = `fixture-rdap-${label}`;
  const domain = `owned-${label}.invalid`;
  const anchor = Date.now();
  const clock = (days: number) => new Date(anchor + days * DAY);
  const at = (days: number) => clock(days).toISOString();
  await database
    .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
    .bind(tenantId, "Fixture portfolio", at(-60))
    .run();
  await createD1MonitoredDomainStore(database).insert(
    tenantId,
    domain,
    "central",
    (label === "transition" ? "7" : "8").repeat(48),
    at(-60),
  );
  const registration = createD1RegistrationPersistence(database);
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
    ALERT_CHANNEL_APPROVED_HOSTS: "[]",
  });
  return {
    at,
    domain,
    portfolio: () => createD1RegistrationStore(database).list(tenantId),
    rule: () =>
      database
        .prepare(
          `SELECT is_enabled FROM alert_rule
           WHERE tenant_id = ? AND subject_domain = ? AND rule_type = 'registration-change'`,
        )
        .bind(tenantId, domain)
        .first(),
    async enable() {
      const channelId = "rdap-fixture";
      // A digest event needs a real channel row. Mark today's digest as already delivered
      // so this fixture exercises event persistence, not the daily freeze or delivery.
      await database.batch([
        database
          .prepare(
            `INSERT INTO alert_channel (tenant_id, channel_id, kind, enabled, target, created_at)
             VALUES (?, ?, 'webhook', 0, ?, ?)`,
          )
          .bind(tenantId, channelId, "https://hooks.example.invalid/rdap", at(-60)),
        database
          .prepare(
            `INSERT INTO alert_digest (tenant_id, digest_id, channel_id, period_start, period_end, state)
             VALUES (?, ?, ?, ?, ?, 'delivered')`,
          )
          .bind(tenantId, crypto.randomUUID(), channelId, at(-1), at(0)),
        database
          .prepare(
            `UPDATE alert_rule
             SET is_enabled = 1,
                 config_json = json_set(config_json, '$.evaluationIntervalSeconds', 0,
                                        '$.channelIds', json_array(?3))
             WHERE tenant_id = ?1 AND subject_domain = ?2 AND rule_type = 'registration-change'`,
          )
          .bind(tenantId, domain, channelId),
      ]);
    },
    observe(days: number, response: ReturnType<typeof registrationResponse> | null) {
      const registry = "https://registry.example.invalid/rdap/";
      const rdap = createRdapClient({
        now: () => clock(days),
        sleep: async () => undefined,
        fetch: async (request) => {
          if (request === IANA_DNS_BOOTSTRAP_URL) {
            return Response.json({ services: [[["invalid"], [registry]]] });
          }
          if (request === `${registry}domain/${domain}`) {
            return response === null
              ? new Response(null, { status: 503 })
              : Response.json(response);
          }
          throw new Error("Unexpected fixture request");
        },
      });
      return refreshRegistrationDomain({
        tenantId,
        domain,
        registration,
        lookup: rdap.lookup,
        now: () => clock(days),
      });
    },
    skip: (days: number) =>
      recordRegistrationRefreshSkipped({ tenantId, domain, registration, now: () => clock(days) }),
    async evaluate() {
      await expect(
        handler.runChunk({
          tenantId,
          leaseId: crypto.randomUUID(),
          cursor: null,
          deadlineAt: Date.now() + 10_000,
        }),
      ).resolves.toMatchObject({ outcome: "complete" });
    },
    async events() {
      const rows = await database
        .prepare(
          "SELECT domain, event_type, event_key, detail FROM alert_event WHERE tenant_id = ?",
        )
        .bind(tenantId)
        .all();
      return rows.results;
    },
  };
}

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Required test binding is missing");
  return value;
}
