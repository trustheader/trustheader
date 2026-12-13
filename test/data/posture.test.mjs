import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it } from "vitest";
import { handle } from "../../src/api/modules/lookalikes";
import { persistFindings } from "../../src/features/lookalike";
import { AlertEvaluationEngine } from "../../src/alerting/evaluation";
import { postureEvaluators } from "../../src/alerting/evaluators/posture";
let sqlite;
const domain = "brand.invalid",
  tenantId = "default";
const db = {
  prepare(sql) {
    return {
      bind(...values) {
        const stmt = sqlite.prepare(sql);
        return {
          async first() {
            return stmt.get(...values) ?? null;
          },
          async all() {
            return { results: stmt.all(...values) };
          },
          async run() {
            return { meta: stmt.run(...values) };
          },
        };
      },
    };
  },
  async batch(statements) {
    return Promise.all(statements.map((stmt) => stmt.run()));
  },
};
beforeEach(() => {
  sqlite = new DatabaseSync(":memory:");
  for (const name of [
    "0001_initial",
    "0024_no_report_alerts",
    "0042_hosted_bimi_asset",
    "0049_hosted_spf_state",
  ])
    sqlite.exec(readFileSync("migrations/" + name + ".sql", "utf8"));
  sqlite.exec(
    "INSERT INTO monitored_domain (tenant_id,domain,added_at,ingest_mode,report_token,is_active) VALUES ('default','brand.invalid',CURRENT_TIMESTAMP,'central','test',1)",
  );
  sqlite.exec(readFileSync("migrations/0101_lookalike_findings.sql", "utf8"));
});
afterEach(() => sqlite.close());
function evaluate(type, now) {
  return postureEvaluators(db)
    .find((e) => e.ruleType === type)
    .evaluate({
      tenantId,
      policyDomain: domain,
      rule: { subjectDomain: domain, severity: "warn" },
      now: new Date(now),
    });
}
it("persists live CT evidence, scopes dismissal and keeps new issuances actionable", async () => {
  const resolver = {
    async query(name, type) {
      const [code, data] =
        type === "MX"
          ? [15, "10 mail.invalid."]
          : type === "A"
            ? [1, "192.0.2.1"]
            : [16, name.startsWith("_dmarc.") ? "v=DMARC1; p=reject" : "v=spf1 -all"];
      return { transport: "json", message: { Status: 0, Answer: [{ type: code, data }] } };
    },
  };
  const persist = (key) =>
    persistFindings(
      db,
      tenantId,
      domain,
      [
        {
          key,
          candidates: ["bramd.invalid"],
          techniques: ["replacement"],
          source: "primary",
          issuance: { observedAt: "2027-01-01", notAfter: "2027-06-01" },
        },
      ],
      resolver,
    );
  const api = (suffix = "", tenant = tenantId) =>
    handle(
      new Request("https://app.invalid/api/v1/domains/brand.invalid/lookalikes" + suffix, {
        method: suffix ? "POST" : "GET",
      }),
      { tenantId: tenant, lookalikeDatabase: db },
    );
  const list = async () => (await (await api()).json()).data.findings;
  await persist("one");
  const [row] = await list();
  expect(row).toMatchObject({ candidate: "bramd.invalid", mx: 1, a: 1, spf: 1, dmarc: 1 });
  expect(await evaluate("lookalike", "2027-01-02")).toMatchObject({ eventType: "lookalike" });
  const suffix = "/" + row.id + "/dismiss";
  expect((await api(suffix, "other")).status).toBe(404);
  expect((await api(suffix)).status).toBe(200);
  await persist("one");
  expect(await list()).toEqual([]);
  expect(await evaluate("lookalike", "2027-01-02")).toBeNull();
  await persist("two");
  expect((await list())[0].id).not.toBe(row.id);
});
it("uses separate event keys as hosted and assessed marks reach expiry thresholds", async () => {
  sqlite.exec(
    "INSERT INTO hosted_bimi_asset(tenant_id,domain,created_at,updated_at,certificate_expires_at) VALUES ('default','brand.invalid',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,'2027-01-31T00:00:00.000Z')",
  );
  expect(await evaluate("bimi-expiry", "2026-12-31")).toBeNull();
  for (const [date, days] of [
    ["2027-01-01", 30],
    ["2027-01-17", 14],
    ["2027-01-24", 7],
  ])
    expect((await evaluate("bimi-expiry", date)).eventKey).toMatch(new RegExp(":" + days + "$"));
  sqlite.exec(
    "INSERT INTO assessment_run(tenant_id,domain,started_at,finished_at) VALUES ('default','brand.invalid',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);INSERT INTO assessment_finding(tenant_id,assessment_run_id,check_id,status,severity,observed) VALUES ('default',1,'bimi-certificate','warn','warn','subject=example; notAfter=2027-01-08T00:00:00.000Z; type=CMC')",
  );
  expect((await evaluate("bimi-expiry", "2027-01-01")).eventKey).toContain(
    "2027-01-08T00:00:00.000Z:7",
  );
});

it("rotates sixteen DNS checks across stable candidates and preserves unvisited evidence", async () => {
  const candidates = Array.from(
    { length: 33 },
    (_, i) => "brand" + String(i).padStart(2, "0") + ".invalid",
  );
  const findings = [
    {
      key: "one",
      candidates,
      techniques: ["replacement"],
      source: "primary",
      issuance: { observedAt: "2027-01-01", notAfter: "2027-06-01" },
    },
  ];
  const calls = [];
  const resolver = {
    async query(name, type) {
      calls.push(name);
      if (name === candidates[0]) throw Error("resolver unavailable");
      return {
        transport: "json",
        message: {
          Status: 0,
          Answer: name === candidates[32] && type === "A" ? [{ type: 1, data: "192.0.2.1" }] : [],
        },
      };
    },
  };
  for (let pass = 0; pass < 3; pass++) {
    await persistFindings(db, tenantId, domain, findings, resolver);
    expect(calls).toHaveLength((pass + 1) * 64);
  }
  expect(new Set(calls.filter((name) => !name.startsWith("_dmarc."))).size).toBe(33);
  expect(await evaluate("lookalike", "2027-01-02")).toMatchObject({ eventType: "lookalike" });
  await persistFindings(db, tenantId, domain, findings, resolver);
  await persistFindings(db, tenantId, domain, findings);
  expect(await evaluate("lookalike", "2027-01-02")).toMatchObject({ eventType: "lookalike" });
});

it("dispatches an independent alert for every actionable issuance in the same evaluation", async () => {
  const now = new Date("2027-01-02");
  for (const id of ["one", "two", "three", "expired", "inactive", "dismissed"]) {
    sqlite
      .prepare(
        "INSERT INTO lookalike_finding(tenant_id,domain,id,candidate,issuance_id,observed_at,expires_at,techniques,source,mx,dismissed_at) VALUES (?,?,?,?,?,'2027-01-01',?,'[]','primary',?,?)",
      )
      .run(
        tenantId,
        domain,
        id,
        id + ".invalid",
        id,
        id === "expired" ? "2027-01-01" : "2027-06-01",
        id === "inactive" ? 0 : 1,
        id === "dismissed" ? "2027-01-01" : null,
      );
  }
  const events = [];
  const engine = new AlertEvaluationEngine({
    evaluators: postureEvaluators(db),
    now: () => now,
    store: {
      listRules: async () => [
        {
          ruleId: 1,
          ruleType: "lookalike",
          enabled: true,
          subjectDomain: domain,
          severity: "warn",
          config: {
            scope: [domain],
            threshold: 1,
            suppressions: [],
            delivery: "digest",
            channelIds: [],
            dedupeWindowSeconds: 86400,
            evaluationIntervalSeconds: 86400,
          },
        },
      ],
      lastEvaluatedAt: async () => null,
      markEvaluated: async () => {},
    },
    dispatcher: {
      async dispatch(event) {
        events.push([event.eventKey, JSON.parse(event.detail).candidate]);
        return { state: "suppressed" };
      },
    },
  });
  const result = await engine.evaluate({
    tenantId,
    policyDomains: [domain],
    deadlineAt: now.getTime() + 60000,
  });
  expect(result.errors).toEqual([]);
  expect(events.sort()).toEqual(
    ["one", "three", "two"].map((id) => ["lookalike:" + domain + ":" + id, id + ".invalid"]),
  );
});
