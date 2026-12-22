import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { routeApiV1Request } from "../../src/api/routes";
import { attachAccessAuthorization } from "../../src/security/roles";
import { migratedDatabase } from "../support/migrated-database";

const ENTITIES = "/api/v1/source-entities/decisions";
const ADDRESSES = "/api/v1/sources/decisions";
const first = "192.0.2.1";
const second = "192.0.2.2";
const foreign = "198.51.100.9";
let sqlite;

beforeEach(() => {
  sqlite = migratedDatabase();
  seedTenant("tenant-a", [
    ["catalogue:mail", first],
    ["asn:64500", second],
  ]);
  // The second tenant shares one key and one address with the first.
  seedTenant("tenant-b", [
    ["catalogue:mail", first],
    ["domain:foreign.example.invalid", foreign],
  ]);
});
afterEach(() => sqlite.close());

describe("bulk decisions on named sources", () => {
  it("stores one decision for each listed source of the caller's tenant only", async () => {
    const response = await send(ENTITIES, "POST", {
      entityKeys: ["catalogue:mail", "domain:foreign.example.invalid", "asn:64500"],
      decision: "authorized",
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      data: {
        applied: [
          { entityKey: "catalogue:mail", decision: "authorized", operatorOverride: true },
          { entityKey: "asn:64500", decision: "authorized", operatorOverride: true },
        ],
        rejected: [{ entityKey: "domain:foreign.example.invalid", reason: "Source not found." }],
      },
    });
    expect(entityDecisions()).toEqual([
      ["tenant-a", "asn:64500", "authorized", "operator@example.invalid"],
      ["tenant-a", "catalogue:mail", "authorized", "operator@example.invalid"],
    ]);
  });

  it("does not authorise the addresses of a source named only by its network", async () => {
    await send(ENTITIES, "POST", {
      entityKeys: ["catalogue:mail", "asn:64500"],
      decision: "authorized",
    });

    expect(await onboardingStates()).toEqual({ [first]: "resolved", [second]: "detected" });

    await send(ADDRESSES, "POST", { sourceIps: [second], decision: "authorized" });
    expect(await onboardingStates()).toEqual({ [first]: "resolved", [second]: "resolved" });
  });

  it("reports the source that failed and keeps the ones that were stored", async () => {
    sqlite.exec(`
      CREATE TRIGGER refuse_one BEFORE INSERT ON source_entity_decision
      WHEN NEW.entity_key = 'catalogue:mail'
      BEGIN SELECT RAISE(ABORT, 'synthetic storage failure'); END
    `);

    const response = await send(ENTITIES, "POST", {
      entityKeys: ["catalogue:mail", "asn:64500"],
      decision: "unauthorized",
    });

    await expect(response.json()).resolves.toMatchObject({
      data: {
        applied: [{ entityKey: "asn:64500" }],
        rejected: [{ entityKey: "catalogue:mail", reason: "Decision could not be stored." }],
      },
    });
    expect(entityDecisions()).toHaveLength(1);
  });

  it.each([
    [{ entityKeys: [], decision: "authorized" }],
    [{ entityKeys: ["catalogue:mail", "catalogue:mail"], decision: "authorized" }],
    [{ entityKeys: ["catalogue:mail", ""], decision: "authorized" }],
    [{ entityKeys: ["catalogue:mail", 1], decision: "authorized" }],
    [{ entityKeys: ["catalogue:mail", "x".repeat(301)], decision: "authorized" }],
    [
      {
        entityKeys: Array.from({ length: 101 }, (_, index) => `domain:${index}`),
        decision: "authorized",
      },
    ],
    [{ entityKeys: ["catalogue:mail"], decision: "approved" }],
    [{ entityKeys: ["catalogue:mail"] }],
    [{ entityKeys: ["catalogue:mail"], decision: "authorized", tenantId: "tenant-b" }],
  ])("refuses an invalid request before any write (case %#)", async (body) => {
    const response = await send(ENTITIES, "POST", body);

    expect(response.status).toBe(400);
    expect(entityDecisions()).toEqual([]);
  });
});

describe("bulk decisions on source addresses", () => {
  it("stores only the caller's addresses and names the rejected one", async () => {
    const response = await send(ADDRESSES, "POST", {
      sourceIps: [first, foreign],
      decision: "forwarder",
    });

    await expect(response.json()).resolves.toMatchObject({
      data: {
        applied: [{ sourceIp: first, decision: "forwarder" }],
        rejected: [{ sourceIp: foreign, reason: "Source not found." }],
      },
    });
    expect(addressDecisions()).toEqual([["tenant-a", first, "third-party"]]);
  });
});

describe("sender onboarding", () => {
  it("lists and resolves only the caller's addresses", async () => {
    expect(await onboardingStates()).toEqual({ [first]: "detected", [second]: "detected" });

    const missing = await send(`/api/v1/sources/${foreign}/onboarding`, "PATCH", {
      kind: "unauthorized",
    });
    expect(missing.status).toBe(404);

    const stored = await send(`/api/v1/sources/${first}/onboarding`, "PATCH", {
      kind: "needs-investigation",
    });
    expect(stored.status).toBe(200);
    expect(addressDecisions()).toEqual([["tenant-a", first, "unreviewed"]]);
    expect(await onboardingStates()).toEqual({
      [first]: "needs-investigation",
      [second]: "detected",
    });
  });
});

describe("a viewer", () => {
  it.each([
    [ENTITIES, "POST", { entityKeys: ["catalogue:mail"], decision: "authorized" }],
    [ADDRESSES, "POST", { sourceIps: [first], decision: "authorized" }],
    [`/api/v1/sources/${first}/onboarding`, "PATCH", { kind: "unauthorized" }],
  ])("reads the queue but cannot write through %s", async (path, method, body) => {
    const response = await send(path, method, body, "viewer");

    expect(response.status).toBe(403);
    expect(entityDecisions()).toEqual([]);
    expect(addressDecisions()).toEqual([]);
    expect((await send("/api/v1/sources/onboarding", "GET", undefined, "viewer")).status).toBe(200);
  });
});

async function onboardingStates() {
  const body = await (await send("/api/v1/sources/onboarding", "GET")).json();
  return Object.fromEntries(body.data.onboarding.map((entry) => [entry.sourceIp, entry.state]));
}

function entityDecisions() {
  return sqlite
    .prepare(
      "SELECT tenant_id, entity_key, decision, decided_by FROM source_entity_decision ORDER BY 1, 2",
    )
    .all()
    .map((row) => Object.values(row));
}

function addressDecisions() {
  return sqlite
    .prepare("SELECT tenant_id, source_ip, decision FROM source_decision ORDER BY 1, 2")
    .all()
    .map((row) => Object.values(row));
}

function send(path, method, body, role = "operator") {
  const identityKey = `${role}@example.invalid`;
  return routeApiV1Request(
    new Request(`https://dashboard.example.invalid${path}`, {
      method,
      headers: {
        "cf-access-jwt-assertion": "verified-by-test-double",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    {
      accessEnvironment: {
        ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
        ACCESS_POLICY_AUD: "a".repeat(32),
      },
      accessVerification: {
        verifyToken: () =>
          Promise.resolve(
            attachAccessAuthorization(
              { email: identityKey },
              { identityKey, role, source: "identity-role", bootstrapOpen: false },
            ),
          ),
      },
      tenantId: "tenant-a",
      reports: {},
      audit: { append: vi.fn(() => Promise.resolve()), list: vi.fn() },
      sourceSurfaces: {
        first: async ({ sql, params }) => sqlite.prepare(sql).get(...params) ?? null,
        all: async ({ sql, params }) => sqlite.prepare(sql).all(...params),
        run: async ({ sql, params }) => void sqlite.prepare(sql).run(...params),
        batch: async (queries) =>
          queries.map(({ sql, params }) => ({
            changes: Number(sqlite.prepare(sql).run(...params).changes),
          })),
      },
    },
  );
}

function seedTenant(tenant, sources) {
  sqlite
    .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, 'Fixture', ?)")
    .run(tenant, "2026-01-01T00:00:00.000Z");
  for (const [entityKey, ip] of sources) {
    const weak = entityKey.startsWith("asn:");
    sqlite
      .prepare(
        "INSERT INTO source (tenant_id, ip, first_seen, last_seen) VALUES (?, ?, '2026-08-19T18:00:00.000Z', '2026-08-19T18:00:00.000Z')",
      )
      .run(tenant, ip);
    sqlite
      .prepare(
        "INSERT INTO source_entity (tenant_id, entity_key, name, attribution, weak) VALUES (?, ?, ?, ?, ?)",
      )
      .run(tenant, entityKey, entityKey, weak ? "asn-weak" : "catalogue", weak ? 1 : 0);
    sqlite
      .prepare(
        "INSERT INTO source_entity_address (tenant_id, source_ip, entity_key) VALUES (?, ?, ?)",
      )
      .run(tenant, ip, entityKey);
  }
}
