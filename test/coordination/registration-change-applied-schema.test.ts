import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, it, vi } from "vitest";
import {
  createD1RegistrationPersistence,
  createD1RegistrationStore,
  recordRegistrationRefreshSkipped,
  refreshRegistrationDomain,
} from "../../src/api/modules/registration";
import { buildPublicSuffixIndex } from "../../src/assessment/checks/dmarc/public-suffix";
import { createAlertEvaluationHandler } from "../../src/coordination/handlers";
import { createD1MonitoredDomainStore } from "../../src/data/domains";
import { createRdapClient, IANA_DNS_BOOTSTRAP_URL } from "../../src/domains/rdap";
import type { LeaseKind } from "../../src/shared/types";
import { runScheduledPortfolioMonitoring } from "../../src/workers/processor";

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

it("wakes an idle tenant only when a fresh unchanged expiry reaches the configured warning window", async () => {
  const fixture = await registrationFixture("expiry-wake");
  const expiresAt = fixture.at(4);
  const state = registrationResponse(fixture.domain, expiresAt);
  expect(await fixture.observe(-4, state)).toBe("observed");

  const bindings = env as Cloudflare.ProcessorEnv;
  await bindings.REFERENCE_DATA.put(
    "public-suffix-list/current.v1.bin",
    buildPublicSuffixIndex("invalid\n"),
  );
  const registry = "https://registry.example.invalid/rdap/";
  const resolver = "https://resolver.example.invalid/dns-query";
  const wakes: { tenantId: string; kind: LeaseKind }[] = [];
  // Capture only the alarm RPC. Drain an actual request through the normal handler below,
  // with real D1 event/digest writes and coordinator claims but no secrets or external delivery.
  const coordinator = new Proxy(bindings.TENANT_COORDINATOR, {
    get(target, property) {
      if (property !== "getByName") return Reflect.get(target, property, target);
      return (tenantId: string) => ({
        async scheduleNextRun(kind: LeaseKind) {
          wakes.push({ tenantId, kind });
        },
      });
    },
  });
  const processorEnv: Cloudflare.ProcessorEnv = {
    ...bindings,
    DNS_RESOLVER_PRIMARY: resolver,
    DNS_RESOLVER_SECONDARY: resolver,
    TENANT_COORDINATOR: coordinator,
  };
  const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (request) => {
    const url = new URL(request instanceof Request ? request.url : request.toString());
    if (url.href === IANA_DNS_BOOTSTRAP_URL)
      return Response.json({ services: [[["invalid"], [registry]]] });
    if (url.href === `${registry}domain/${fixture.domain}`) return Response.json(state);
    if (url.href.startsWith(registry)) return new Response(null, { status: 404 });
    if (`${url.origin}${url.pathname}` === resolver) return Response.json({ Status: 0 });
    throw new Error("Unexpected fixture network request");
  });
  async function refresh(days: number) {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(fixture.at(days)));
      await runScheduledPortfolioMonitoring(processorEnv);
    } finally {
      vi.useRealTimers();
    }
    expect(await fixture.portfolio()).toMatchObject([
      {
        domain: fixture.domain,
        refreshOutcome: "observed",
        observedAt: fixture.at(days),
        expiresAt,
        changedFields: [],
      },
    ]);
  }
  try {
    await refresh(-3); // Inside the default 30 days, but the rule is disabled.
    expect(wakes).toEqual([]);
    await fixture.enable(5, 0); // A zero dedupe window exposes any repeat wake after dispatch.
    await refresh(-2); // Six days remain, so the configured warning is not yet due.
    expect(wakes).toEqual([]);

    await refresh(0); // Same expiry and no other changes; now only four days remain.
    expect(wakes.splice(0)).toEqual([{ tenantId: fixture.tenantId, kind: "alert-evaluation" }]);
    await fixture.evaluate();
    const expected = [
      {
        domain: fixture.domain,
        event_type: "registration-expiry-approaching",
        event_key: `registration-expiry:${fixture.domain}:${expiresAt}`,
        detail: JSON.stringify({
          observedAt: fixture.at(0),
          expiresAt,
          changedFields: [],
          expiryWarningDays: 5,
        }),
      },
    ];
    expect(await fixture.events()).toEqual(expected);

    await refresh(1);
    expect(wakes).toEqual([]);
    expect(await fixture.events()).toEqual(expected);
  } finally {
    fetcher.mockRestore();
  }
});

it.each([false, true])(
  "writes an independent registration change while expiry is due (expiry already dispatched: %s)",
  async (expiryDispatched) => {
    const fixture = await registrationFixture(`coincident-${String(expiryDispatched)}`);
    const expiresAt = fixture.at(10);
    const before = registrationResponse(fixture.domain, expiresAt);
    const after = { ...before, status: ["client update prohibited"] };
    expect(await fixture.observe(-2, before)).toBe("observed");
    await fixture.enable();

    const expiry = {
      domain: fixture.domain,
      event_type: "registration-expiry-approaching",
      event_key: `registration-expiry:${fixture.domain}:${expiresAt}`,
      detail: JSON.stringify({
        observedAt: fixture.at(expiryDispatched ? -2 : -1),
        expiresAt,
        changedFields: expiryDispatched ? [] : ["lock-codes"],
        expiryWarningDays: 30,
      }),
    };
    if (expiryDispatched) {
      await fixture.evaluate();
      expect(await fixture.events()).toEqual([expiry]);
    }
    expect(await fixture.observe(-1, after)).toBe("observed");
    await fixture.evaluate();
    const expected = [
      expiry,
      {
        domain: fixture.domain,
        event_type: "registration-change",
        event_key: `registration-change:${fixture.domain}:${fixture.at(-1)}`,
        detail: JSON.stringify({
          observedAt: fixture.at(-1),
          expiresAt,
          changedFields: ["lock-codes"],
          expiryWarningDays: 30,
        }),
      },
    ];
    // Both signals must survive dispatch regardless of their storage order.
    const byKey = (left: Record<string, unknown>, right: Record<string, unknown>) =>
      String(left.event_key).localeCompare(String(right.event_key));
    const expectedByKey = expected.toSorted(byKey);
    expect((await fixture.events()).toSorted(byKey)).toEqual(expectedByKey);
    await fixture.evaluate();
    expect((await fixture.events()).toSorted(byKey)).toEqual(expectedByKey);
  },
);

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
    `${crypto.randomUUID().replaceAll("-", "")}${"0".repeat(16)}`,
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
    tenantId,
    portfolio: () => createD1RegistrationStore(database).list(tenantId),
    rule: () =>
      database
        .prepare(
          `SELECT is_enabled FROM alert_rule
           WHERE tenant_id = ? AND subject_domain = ? AND rule_type = 'registration-change'`,
        )
        .bind(tenantId, domain)
        .first(),
    async enable(expiryWarningDays = 30, dedupeWindowSeconds = 86_400) {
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
                                        '$.channelIds', json_array(?3),
                                        '$.parameters.expiryWarningDays', ?4,
                                        '$.dedupeWindowSeconds', ?5)
             WHERE tenant_id = ?1 AND subject_domain = ?2 AND rule_type = 'registration-change'`,
          )
          .bind(tenantId, domain, channelId, expiryWarningDays, dedupeWindowSeconds),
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
          "SELECT domain, event_type, event_key, detail FROM alert_event WHERE tenant_id = ? ORDER BY id",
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
