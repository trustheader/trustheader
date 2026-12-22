import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  createD1NewSenderProvider,
  createNewSenderEvaluator,
} from "../../../src/alerting/evaluators/new-sender";
import { createD1RolloutRepository } from "../../../src/features/rollout/repository";
import { saveSourceEntityDecision } from "../../../src/features/sources/entities";
import {
  applySenderOnboardingResolution,
  loadSenderInventoryForRollout,
  loadSenderOnboardingQueue,
} from "../../../src/features/sources/onboarding-repository";
import {
  applySourceDecision,
  createD1SourceDatabase,
  loadSourceDecision,
} from "../../../src/features/sources/repository";

const now = new Date("2026-08-20T00:00:00.000Z");
const decidedAt = "2026-08-19T12:00:00.000Z";
const domain = "example.invalid";
const entityKey = "catalogue:fictional";
const networkKey = "asn:64500";
const first = "192.0.2.1";
const second = "192.0.2.2";

let sqlite;
let d1;
let sources;

beforeEach(() => {
  sqlite = new DatabaseSync(":memory:");
  for (const file of readdirSync("migrations")
    .filter((name) => name.endsWith(".sql"))
    .sort()) {
    sqlite.exec(readFileSync(`migrations/${file}`, "utf8"));
  }
  d1 = d1Database(sqlite);
  sources = createD1SourceDatabase(d1);
  for (const tenant of ["tenant-a", "tenant-b"]) seedTenant(tenant);
});
afterEach(() => sqlite.close());

describe("one decision for an address and its named source", () => {
  it("stops the new-sender alert for every address of an authorised named source", async () => {
    expect(await alertedAddresses()).toEqual([first, second]);

    await decideNamedSource("authorized");

    expect(await alertedAddresses()).toEqual([]);
    expect(await alertedAddresses("tenant-b")).toEqual([first, second]);

    await decideNamedSource("uncategorized");
    expect(await alertedAddresses()).toEqual([first, second]);
  });

  it("follows a named-source decision that was saved before this read existed", async () => {
    sqlite.exec(`
      INSERT INTO source_entity_decision
        (tenant_id, entity_key, decision, operator_override, decided_at, decided_by)
      VALUES ('tenant-a', '${entityKey}', 'authorized', 1, '2026-01-01T00:00:00.000Z', 'operator')
    `);

    expect(await alertedAddresses()).toEqual([]);
  });

  it.each(["unauthorized", "suspicious", "forwarder"])(
    "keeps alerting when the named source is %s",
    async (decision) => {
      await decideNamedSource(decision);

      expect(await alertedAddresses()).toEqual([first, second]);
    },
  );

  it("lets an explicit address decision win in both directions", async () => {
    await decideNamedSource("authorized");
    await decideAddress(first, { decision: "unauthorized" });
    expect(await alertedAddresses()).toEqual([first]);

    await decideNamedSource("unauthorized");
    await decideAddress(first, { decision: "authorized" });
    expect(await alertedAddresses()).toEqual([second]);
  });

  it("does not treat an uncategorized address row as a decision, and still honours its mute", async () => {
    await decideAddress(first, { decision: "uncategorized", note: "Seen before" });
    await decideAddress(second, { mutedUntil: "2026-08-21T00:00:00.000Z" });
    expect(await alertedAddresses()).toEqual([first]);

    await decideNamedSource("authorized");
    expect(await alertedAddresses()).toEqual([]);
  });

  it("shows the inherited decision without copying it into the address row", async () => {
    await decideNamedSource("authorized");

    await expect(loadSourceDecision(sources, "tenant-a", first)).resolves.toMatchObject({
      decision: "authorized",
      decidedAt,
      decidedBy: "operator",
    });
    await expect(decideAddress(first, { note: "Checked" })).resolves.toMatchObject({
      decision: { decision: "authorized", note: "Checked" },
      history: [{ fromDecision: "uncategorized", toDecision: "uncategorized", noteChanged: true }],
    });
    expect(
      sqlite.prepare("SELECT decision FROM source_decision WHERE source_ip = ?").get(first),
    ).toEqual({ decision: "unreviewed" });

    await decideNamedSource("unauthorized");
    await expect(loadSourceDecision(sources, "tenant-a", first)).resolves.toMatchObject({
      decision: "unauthorized",
      note: "Checked",
    });
  });

  it.each([
    ["unreviewed", "uncategorized"],
    ["approved", "authorized"],
    ["third-party", "forwarder"],
    ["unauthorized", "unauthorized"],
  ])("reads the stored word %s as %s and writes it back unchanged", async (stored, decision) => {
    sqlite
      .prepare(
        `INSERT INTO source_decision (tenant_id, source_ip, decision, tags, decided_at, decided_by)
         VALUES ('tenant-a', ?, ?, '[]', ?, 'operator')`,
      )
      .run(first, stored, decidedAt);

    await expect(loadSourceDecision(sources, "tenant-a", first)).resolves.toMatchObject({
      decision,
    });
    await expect(decideAddress(second, { decision })).resolves.toMatchObject({
      decision: { decision },
      history: [{ fromDecision: "uncategorized", toDecision: decision }],
    });
    expect(sqlite.prepare("SELECT source_ip, decision FROM source_decision").all()).toEqual(
      expect.arrayContaining([
        { source_ip: first, decision: stored },
        { source_ip: second, decision: stored },
      ]),
    );
    expect(await alertedAddresses()).toEqual(decision === "authorized" ? [] : [first, second]);
  });

  it.each([
    ["authorized", "authorized", "authorised-sender"],
    ["forwarder", "forwarder", "forwarder"],
    ["unauthorized", "unauthorized", "unknown"],
  ])(
    "gives onboarding and the rollout inventory the %s named-source decision",
    async (decision, resolution, classification) => {
      await decideNamedSource(decision);

      const queue = await loadSenderOnboardingQueue(sources, "tenant-a", now.toISOString());
      expect(queue).toHaveLength(2);
      for (const entry of queue) {
        expect(entry).toMatchObject({
          state: "resolved",
          stateChangedAt: decidedAt,
          resolution,
          classification,
        });
      }
      const inventory = await loadSenderInventoryForRollout(sources, "tenant-a", domain);
      expect(inventory.sources.map((source) => source.classification)).toEqual([
        classification,
        classification,
      ]);
    },
  );
});

describe("a decision made after sender onboarding", () => {
  // Onboarding also records a classification for the rollout inventory.
  it.each([
    [{ kind: "authorized", spfInclude: null }, "unauthorized", "unknown"],
    [{ kind: "authorized", spfInclude: null }, "uncategorized", "unknown"],
    [{ kind: "unauthorized" }, "authorized", "authorised-sender"],
    [{ kind: "forwarder" }, "authorized", "authorised-sender"],
  ])(
    "replaces the classification of %j when the address becomes %s",
    async (resolution, decision, classification) => {
      await onboard(resolution);
      await decideAddress(first, { decision });

      expect(await rolloutClassification(first)).toBe(classification);
    },
  );

  it("keeps the classification when only the note changes", async () => {
    await onboard({ kind: "authorized", spfInclude: null });
    await decideAddress(first, { note: "Checked" });

    expect(await rolloutClassification(first)).toBe("authorised-sender");
  });
});

describe("a reminder to investigate an address of a decided source", () => {
  const investigate = { kind: "needs-investigation" };

  it.each(["authorized", "forwarder", "unauthorized"])(
    "returns the address to the queue while the %s decision of its source still applies",
    async (decision) => {
      await decideNamedSource(decision);
      await onboard(investigate);

      const [waiting, resolved] = await onboardingQueue();
      expect(waiting).toMatchObject({
        sourceIp: first,
        state: "needs-investigation",
        resolution: "needs-investigation",
        stateChangedAt: "2026-08-19T09:00:00.000Z",
        decision,
      });
      expect(resolved).toMatchObject({ sourceIp: second, state: "resolved", decision });
      expect(await alertedAddresses()).toEqual(decision === "authorized" ? [] : [first, second]);
    },
  );

  it("stays when its source is decided later, and ends when the address is decided", async () => {
    await onboard(investigate);
    await decideNamedSource("authorized");
    expect((await onboardingQueue())[0]).toMatchObject({
      sourceIp: first,
      state: "needs-investigation",
    });

    await decideAddress(first, { decision: "unauthorized" });
    const entry = (await onboardingQueue()).find(({ sourceIp }) => sourceIp === first);
    expect(entry).toMatchObject({ state: "resolved", resolution: "unauthorized" });
  });
});

describe("a source named only by its network", () => {
  // The first address belongs to a recognised service, the second only to a network.
  beforeEach(async () => {
    moveSecondToNetworkSource();
    await decideNamedSource("authorized");
    await decideNamedSource("authorized", networkKey);
  });

  it("keeps alerting for its addresses, while a recognised service passes its authorisation on", async () => {
    expect(await alertedAddresses()).toEqual([second]);

    await decideAddress(second, { decision: "authorized" });

    expect(await alertedAddresses()).toEqual([]);
  });

  it("leaves its addresses undecided in every other read", async () => {
    await expect(loadSourceDecision(sources, "tenant-a", first)).resolves.toMatchObject({
      decision: "authorized",
    });
    await expect(loadSourceDecision(sources, "tenant-a", second)).resolves.toMatchObject({
      decision: "uncategorized",
      decidedAt: null,
      decidedBy: null,
    });
    const queue = await loadSenderOnboardingQueue(sources, "tenant-a", now.toISOString());
    expect(Object.fromEntries(queue.map((entry) => [entry.sourceIp, entry.state]))).toEqual({
      [first]: "resolved",
      [second]: "detected",
    });
    const inventory = await loadSenderInventoryForRollout(sources, "tenant-a", domain);
    expect(
      Object.fromEntries(
        inventory.sources.map((source) => [source.sourceIp, source.classification]),
      ),
    ).toEqual({ [first]: "authorised-sender", [second]: "unknown" });
    expect(await blockedSpoofing()).toEqual([second]);
  });

  it("still passes on a rejection", async () => {
    await decideNamedSource("unauthorized", networkKey);

    await expect(loadSourceDecision(sources, "tenant-a", second)).resolves.toMatchObject({
      decision: "unauthorized",
    });
  });
});

describe("rollout readiness", () => {
  it("does not call an authorised sender spoofing when its entity is past the inventory bound", async () => {
    // The rollout reads at most 100 named sources, ordered by name. This one sorts after them.
    const source = sqlite.prepare(
      "INSERT INTO source (tenant_id, ip, first_seen, last_seen) VALUES ('tenant-a', ?, ?, ?)",
    );
    const entity = sqlite.prepare(
      "INSERT INTO source_entity (tenant_id, entity_key, name, attribution, weak) VALUES ('tenant-a', ?, ?, 'unresolved', 0)",
    );
    const address = sqlite.prepare(
      "INSERT INTO source_entity_address (tenant_id, source_ip, entity_key) VALUES ('tenant-a', ?, ?)",
    );
    for (let index = 1; index <= 100; index += 1) {
      const ip = `198.51.100.${String(index)}`;
      source.run(ip, decidedAt, decidedAt);
      entity.run(`address:${ip}`, `A${ip}`);
      address.run(ip, `address:${ip}`);
    }
    expect(await blockedSpoofing()).toEqual([first, second]);

    await decideNamedSource("authorized");

    expect(await blockedSpoofing()).toEqual([]);
  });

  it("lets an explicit address rejection win over its authorised named source", async () => {
    await decideNamedSource("authorized");
    expect(await blockedSpoofing()).toEqual([]);

    await decideAddress(first, { decision: "unauthorized" });

    expect(await blockedSpoofing()).toEqual([first]);
  });
});

function moveSecondToNetworkSource() {
  sqlite.exec(`
    INSERT INTO source_entity (tenant_id, entity_key, name, attribution, weak)
      VALUES ('tenant-a', '${networkKey}', 'Example Network', 'asn-weak', 1);
    UPDATE source_entity_address SET entity_key = '${networkKey}'
      WHERE tenant_id = 'tenant-a' AND source_ip = '${second}';
  `);
}

function decideNamedSource(decision, key = entityKey) {
  return saveSourceEntityDecision(sources, {
    tenantId: "tenant-a",
    entityKey: key,
    decision,
    decidedAt,
    decidedBy: "operator",
  });
}

function decideAddress(sourceIp, patch) {
  return applySourceDecision(sources, {
    tenantId: "tenant-a",
    sourceIp,
    ...patch,
    decidedAt: "2026-08-19T13:00:00.000Z",
    decidedBy: "operator",
  });
}

async function alertedAddresses(tenantId = "tenant-a") {
  const config = {
    configVersion: 1,
    delivery: "digest",
    scope: "all",
    channelIds: ["primary"],
    threshold: 5,
    evaluationIntervalSeconds: 3_600,
    dedupeWindowSeconds: 86_400,
    baselineWindowDays: null,
    comparisonWindowDays: null,
    suppressions: [],
    parameters: {},
  };
  const rule = { ruleId: 17, ruleType: "new-sender", enabled: true, severity: "warn", config };
  const result = await createNewSenderEvaluator(createD1NewSenderProvider(d1)).evaluate({
    tenantId,
    policyDomain: domain,
    rule,
    config,
    now,
  });
  if (result === null) return [];
  return [result, ...(result.additionalSignals ?? [])]
    .map(({ detail }) => JSON.parse(detail).sourceIp)
    .sort();
}

function onboardingQueue() {
  return loadSenderOnboardingQueue(sources, "tenant-a", now.toISOString());
}

function onboard(resolution) {
  return applySenderOnboardingResolution(sources, {
    tenantId: "tenant-a",
    sourceIp: first,
    resolution,
    decidedAt: "2026-08-19T09:00:00.000Z",
    decidedBy: "operator",
  });
}

async function rolloutClassification(sourceIp) {
  const inventory = await loadSenderInventoryForRollout(sources, "tenant-a", domain);
  return inventory.sources.find((source) => source.sourceIp === sourceIp)?.classification;
}

async function blockedSpoofing() {
  const [assessment] = await createD1RolloutRepository(d1, undefined, () => now).load("tenant-a");
  expect(assessment.currentStage.kind).toBe("reject");
  return assessment.blockedSpoofing.map(({ sourceIp }) => sourceIp).sort();
}

function seedTenant(tenant) {
  sqlite.exec(`
    INSERT INTO tenant (tenant_id, name, created_at)
      VALUES ('${tenant}', 'Fixture', '2026-01-01T00:00:00.000Z');
    INSERT INTO monitored_domain (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
      VALUES ('${tenant}', '${domain}', '2026-01-01T00:00:00.000Z', 'central', '${tenant}', 1);
    INSERT INTO domain_dns_snapshot (tenant_id, id, domain, observed_at, trigger)
      VALUES ('${tenant}', 'policy', '${domain}', '2026-08-19T00:00:00.000Z', 'scheduled');
    INSERT INTO domain_dns_snapshot_record
      (tenant_id, snapshot_id, record_kind, lookup_name, record_type, selector_key, answer_index, state, value)
      VALUES ('${tenant}', 'policy', 'dmarc', '_dmarc.${domain}', 'TXT', '', 0, 'present', 'v=DMARC1; p=reject');
    INSERT INTO source (tenant_id, ip, first_seen, last_seen) VALUES
      ('${tenant}', '${first}', '2026-08-19T18:00:00.000Z', '2026-08-19T18:00:00.000Z'),
      ('${tenant}', '${second}', '2026-08-19T18:00:00.000Z', '2026-08-19T18:00:00.000Z');
    INSERT INTO source_entity (tenant_id, entity_key, name, attribution, weak)
      VALUES ('${tenant}', '${entityKey}', 'Fictional Mail', 'catalogue', 0);
    INSERT INTO source_entity_address (tenant_id, source_ip, entity_key) VALUES
      ('${tenant}', '${first}', '${entityKey}'), ('${tenant}', '${second}', '${entityKey}');
  `);
  const { lastInsertRowid } = sqlite
    .prepare(
      `INSERT INTO report
         (tenant_id, report_type, reporter_email, external_report_id, policy_domain, period_start,
          period_end, r2_key, schema_generation, received_at, record_count)
       VALUES (?, 'dmarc-aggregate', 'reporter@example.invalid', 'fixture', ?, 1787011200,
               1787097600, ?, 'rfc9990', '2026-08-19T18:00:00.000Z', 2)`,
    )
    .run(tenant, domain, `${tenant}.xml`);
  for (const ip of [first, second]) {
    sqlite
      .prepare(
        `INSERT INTO dmarc_row
           (tenant_id, report_id, source_ip, count, disposition, dkim_evaluated, spf_evaluated, header_from)
         VALUES (?, ?, ?, 10, 'reject', 'fail', 'fail', ?)`,
      )
      .run(tenant, lastInsertRowid, ip, domain);
  }
}

function d1Database(database) {
  return {
    prepare(sql) {
      let bindings = [];
      const run = () => {
        const result = database.prepare(sql).run(...bindings);
        return { success: true, meta: { changes: Number(result.changes) } };
      };
      const statement = {
        bind(...values) {
          bindings = values;
          return statement;
        },
        first: async () => database.prepare(sql).get(...bindings) ?? null,
        all: async () => ({ success: true, results: database.prepare(sql).all(...bindings) }),
        run: async () => run(),
        runNow: run,
      };
      return statement;
    },
    batch: async (statements) => statements.map((statement) => statement.runNow()),
  };
}
