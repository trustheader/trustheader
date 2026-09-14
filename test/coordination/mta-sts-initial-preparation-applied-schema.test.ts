import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { handle } from "../../src/api/modules/mta-sts-initial";
import { createD1MonitoredDomainStore } from "../../src/data/domains";
import { createMtaStsInitialPreparationService } from "../../src/mta-sts/initial-preparation";
import { createD1MtaStsPolicyRepository } from "../../src/mta-sts/repository";
import { serveMtaStsPolicy } from "../../src/mta-sts/serving";
import { attachAccessAuthorization } from "../../src/security/roles";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    DB: D1Database;
    TEST_MIGRATIONS: D1Migration[];
  }
}

const tenantId = "mta-sts-initial-applied";
const domain = "example.invalid";
const createdAt = "2026-09-14T12:00:00.000Z";

beforeAll(async () => {
  await applyD1Migrations(requiredDatabase(), env.TEST_MIGRATIONS);
});

describe("initial MTA-STS preparation against the applied schema", () => {
  it("atomically refreshes current/history and moves public serving before discovery publication", async () => {
    const refreshDomain = "refresh.example.invalid";
    const database = requiredDatabase();
    await resetDomain(database, tenantId, refreshDomain);
    await insertDomain(database, tenantId, refreshDomain, 1);
    const service = createMtaStsInitialPreparationService({
      repository: createD1MtaStsPolicyRepository(database),
      domains: createD1MonitoredDomainStore(database),
      createResolver: () => resolverFor(refreshDomain, "mx-refresh.example.invalid"),
      now: vi
        .fn<() => Date>()
        .mockReturnValueOnce(new Date(createdAt))
        .mockReturnValueOnce(new Date("2026-09-14T13:00:00.000Z")),
    });
    const prepared = await service.prepare(tenantId, refreshDomain);
    const oldId = prepared.view.policy?.id;
    if (oldId === undefined) throw new Error("prepared policy id missing");
    const confirmation = createMtaStsInitialPreparationService({
      repository: createD1MtaStsPolicyRepository(database),
      domains: createD1MonitoredDomainStore(database),
      createResolver: () => resolverForTxt(refreshDomain, oldId),
      now: () => new Date("2026-09-14T12:30:00.000Z"),
    });
    await expect(
      confirmation.confirmPublished(tenantId, refreshDomain, oldId),
    ).resolves.toMatchObject({ confirmed: true, view: { discovery: "published" } });

    const refreshed = await service.refresh(tenantId, refreshDomain, oldId, 86_401);

    expect(refreshed.refreshed).toBe(true);
    expect(refreshed.view.policy?.id).not.toBe(oldId);
    expect(refreshed.view.policy?.maxAge).toBe(86_401);
    await expect(
      serveMtaStsPolicy(
        new Request(`https://mta-sts.${refreshDomain}/.well-known/mta-sts.txt`),
        database,
      ).then((response) => response.text()),
    ).resolves.toBe(refreshed.view.policy?.body);
    await expect(
      database
        .prepare(
          "SELECT COUNT(*) AS count FROM mta_sts_policy_version WHERE tenant_id = ? AND domain = ?",
        )
        .bind(tenantId, refreshDomain)
        .first<{ count: number }>(),
    ).resolves.toEqual({ count: 2 });
  });

  it("allows one CAS winner and rejects A-to-B-to-A retained-history reactivation", async () => {
    const refreshDomain = "refresh-race.example.invalid";
    const database = requiredDatabase();
    await resetDomain(database, tenantId, refreshDomain);
    await insertDomain(database, tenantId, refreshDomain, 1);
    const service = createMtaStsInitialPreparationService({
      repository: createD1MtaStsPolicyRepository(database),
      domains: createD1MonitoredDomainStore(database),
      createResolver: () => resolverFor(refreshDomain, "mx-refresh.example.invalid"),
      now: () => new Date("2026-09-14T13:00:00.000Z"),
    });
    const prepared = await service.prepare(tenantId, refreshDomain);
    const firstId = prepared.view.policy?.id;
    if (firstId === undefined) throw new Error("prepared policy id missing");
    const confirmation = createMtaStsInitialPreparationService({
      repository: createD1MtaStsPolicyRepository(database),
      domains: createD1MonitoredDomainStore(database),
      createResolver: () => resolverForTxt(refreshDomain, firstId),
      now: () => new Date("2026-09-14T12:30:00.000Z"),
    });
    await confirmation.confirmPublished(tenantId, refreshDomain, firstId);

    const contenders = await Promise.allSettled([
      service.refresh(tenantId, refreshDomain, firstId, 86_401),
      service.refresh(tenantId, refreshDomain, firstId, 86_401),
    ]);
    expect(contenders.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(contenders.filter((result) => result.status === "rejected")).toHaveLength(1);
    const current = await service.load(tenantId, refreshDomain);
    const secondId = current.policy?.id;
    if (secondId === undefined) throw new Error("refreshed policy id missing");

    const secondConfirmation = createMtaStsInitialPreparationService({
      repository: createD1MtaStsPolicyRepository(database),
      domains: createD1MonitoredDomainStore(database),
      createResolver: () => resolverForTxt(refreshDomain, secondId),
      now: () => new Date("2026-09-14T13:30:00.000Z"),
    });
    await secondConfirmation.confirmPublished(tenantId, refreshDomain, secondId);

    await expect(service.refresh(tenantId, refreshDomain, secondId, 86_400)).rejects.toThrow(
      /conflict/u,
    );
    await expect(service.load(tenantId, refreshDomain)).resolves.toMatchObject({
      policy: { id: secondId, maxAge: 86_401 },
    });
    await expect(
      database
        .prepare(
          "SELECT COUNT(*) AS count FROM mta_sts_policy_version WHERE tenant_id = ? AND domain = ?",
        )
        .bind(tenantId, refreshDomain)
        .first<{ count: number }>(),
    ).resolves.toEqual({ count: 2 });
  });

  it("moves public serving from 404 to the exact stored CRLF body through the API", async () => {
    const database = requiredDatabase();
    await resetDomain(database, tenantId, domain);
    await insertDomain(database, tenantId, domain, 1);
    const resolver = resolverFor(domain, "mx.example.invalid");
    const service = createMtaStsInitialPreparationService({
      repository: createD1MtaStsPolicyRepository(database),
      domains: createD1MonitoredDomainStore(database),
      createResolver: () => resolver,
      now: () => new Date(createdAt),
    });
    const context = dependencies(service, "operator");
    const publicRequest = () =>
      new Request("https://mta-sts.example.invalid/.well-known/mta-sts.txt");

    expect((await serveMtaStsPolicy(publicRequest(), database)).status).toBe(404);
    const prepared = await handle(
      apiRequest("PUT", { confirmation: "prepare-testing-policy" }),
      context,
    );
    if (prepared === null) throw new Error("initial preparation route did not match");
    expect(prepared.status).toBe(200);
    const preparedBody = (await prepared.json()) as {
      data?: {
        state?: string;
        discovery?: string;
        policy?: Record<string, unknown>;
        created?: boolean;
      };
    };
    expect(preparedBody).toMatchObject({
      data: {
        state: "prepared",
        discovery: "pending",
        created: true,
        policy: {
          mode: "testing",
          mx: ["mx.example.invalid"],
          maxAge: 86400,
          createdAt,
          publishedAt: null,
        },
      },
    });
    const body = String(preparedBody.data?.policy?.body ?? "");
    expect(body).toBe(
      "version: STSv1\r\nmode: testing\r\nmx: mx.example.invalid\r\nmax_age: 86400\r\n",
    );
    expect(body).not.toContain("\n\n");
    expect((await serveMtaStsPolicy(publicRequest(), database)).status).toBe(200);
    await expect(
      serveMtaStsPolicy(publicRequest(), database).then((response) => response.text()),
    ).resolves.toBe(body);

    const repeated = await handle(
      apiRequest("PUT", { confirmation: "prepare-testing-policy" }),
      context,
    );
    if (repeated === null) throw new Error("initial preparation route did not match");
    expect(repeated.status).toBe(200);
    await expect(repeated.json()).resolves.toMatchObject({
      data: { created: false, policy: { body, createdAt } },
    });
    expect(resolver.query).toHaveBeenCalledOnce();
  });

  it("lets only the winning initial insert create one current/history pair under a race", async () => {
    const raceDomain = "race.example.invalid";
    const database = requiredDatabase();
    await resetDomain(database, tenantId, raceDomain);
    await insertDomain(database, tenantId, raceDomain, 1);
    const resolver = resolverFor(raceDomain, "mx-race.example.invalid");
    const service = createMtaStsInitialPreparationService({
      repository: createD1MtaStsPolicyRepository(database),
      domains: createD1MonitoredDomainStore(database),
      createResolver: () => resolver,
      now: () => new Date(createdAt),
    });

    const results = await Promise.all([
      service.prepare(tenantId, raceDomain),
      service.prepare(tenantId, raceDomain),
    ]);
    expect(results.filter((result) => result.created)).toHaveLength(1);
    expect(results.filter((result) => !result.created)).toHaveLength(1);
    expect(results[0]?.view.policy?.createdAt).toBe(createdAt);
    expect(results[1]?.view.policy?.createdAt).toBe(createdAt);
    await expect(
      database
        .prepare("SELECT COUNT(*) AS count FROM mta_sts_policy WHERE tenant_id = ? AND domain = ?")
        .bind(tenantId, raceDomain)
        .first<{ count: number }>(),
    ).resolves.toEqual({ count: 1 });
    await expect(
      database
        .prepare(
          "SELECT COUNT(*) AS count FROM mta_sts_policy_version WHERE tenant_id = ? AND domain = ?",
        )
        .bind(tenantId, raceDomain)
        .first<{ count: number }>(),
    ).resolves.toEqual({ count: 1 });
  });

  it("keeps the pair atomic when retained history blocks the winning history insert", async () => {
    const rollbackDomain = "rollback.example.invalid";
    const database = requiredDatabase();
    await resetDomain(database, tenantId, rollbackDomain);
    await insertDomain(database, tenantId, rollbackDomain, 1);
    await database
      .prepare(
        `INSERT INTO mta_sts_policy_version
          (tenant_id, domain, policy_id, mode, mx_patterns, max_age, body,
           created_at, published_at)
         VALUES (?, ?, ?, 'testing', ?, 86400, ?, ?, NULL)`,
      )
      .bind(
        tenantId,
        rollbackDomain,
        "Retained1",
        '["mx-retained.example.invalid"]',
        "version: STSv1\r\nmode: testing\r\nmx: mx-retained.example.invalid\r\nmax_age: 86400\r\n",
        createdAt,
      )
      .run();
    const repository = createD1MtaStsPolicyRepository(database);

    await expect(
      repository.createInitial({
        tenantId,
        document: {
          domain: rollbackDomain,
          policyId: "Retained1",
          mode: "testing",
          mxPatterns: ["mx-new.example.invalid"],
          maxAge: 86400,
          body: "version: STSv1\r\nmode: testing\r\nmx: mx-new.example.invalid\r\nmax_age: 86400\r\n",
        },
        createdAt,
        publishedAt: null,
      }),
    ).rejects.toThrow(/UNIQUE constraint failed/u);
    await expect(
      database
        .prepare("SELECT COUNT(*) AS count FROM mta_sts_policy WHERE tenant_id = ? AND domain = ?")
        .bind(tenantId, rollbackDomain)
        .first<{ count: number }>(),
    ).resolves.toEqual({ count: 0 });
  });

  it("keeps the pair atomic when a different retained history identity exists", async () => {
    const rollbackDomain = "rollback-different.example.invalid";
    const database = requiredDatabase();
    await resetDomain(database, tenantId, rollbackDomain);
    await insertDomain(database, tenantId, rollbackDomain, 1);
    await database
      .prepare(
        `INSERT INTO mta_sts_policy_version
          (tenant_id, domain, policy_id, mode, mx_patterns, max_age, body,
           created_at, published_at)
         VALUES (?, ?, ?, 'testing', ?, 86400, ?, ?, NULL)`,
      )
      .bind(
        tenantId,
        rollbackDomain,
        "RetainedOther1",
        '["mx-retained.example.invalid"]',
        "version: STSv1\r\nmode: testing\r\nmx: mx-retained.example.invalid\r\nmax_age: 86400\r\n",
        createdAt,
      )
      .run();
    const repository = createD1MtaStsPolicyRepository(database);

    await expect(
      repository.createInitial({
        tenantId,
        document: {
          domain: rollbackDomain,
          policyId: "FreshOther1",
          mode: "testing",
          mxPatterns: ["mx-new.example.invalid"],
          maxAge: 86400,
          body: "version: STSv1\r\nmode: testing\r\nmx: mx-new.example.invalid\r\nmax_age: 86400\r\n",
        },
        createdAt,
        publishedAt: null,
      }),
    ).rejects.toThrow(/NOT NULL|not atomic/u);
    await expect(
      database
        .prepare("SELECT COUNT(*) AS count FROM mta_sts_policy WHERE tenant_id = ? AND domain = ?")
        .bind(tenantId, rollbackDomain)
        .first<{ count: number }>(),
    ).resolves.toEqual({ count: 0 });
  });

  it("blocks creation after deactivation inside the SQL guard", async () => {
    const inactiveDomain = "inactive-race.example.invalid";
    const database = requiredDatabase();
    await resetDomain(database, tenantId, inactiveDomain);
    await insertDomain(database, tenantId, inactiveDomain, 0);
    const repository = createD1MtaStsPolicyRepository(database);

    const outcome = await repository.createInitial({
      tenantId,
      document: {
        domain: inactiveDomain,
        policyId: "Inactive1",
        mode: "testing",
        mxPatterns: ["mx.example.invalid"],
        maxAge: 86400,
        body: "version: STSv1\r\nmode: testing\r\nmx: mx.example.invalid\r\nmax_age: 86400\r\n",
      },
      createdAt,
      publishedAt: null,
    });

    expect(outcome).toBe("already-present");
    await expect(
      database
        .prepare("SELECT COUNT(*) AS count FROM mta_sts_policy WHERE tenant_id = ? AND domain = ?")
        .bind(tenantId, inactiveDomain)
        .first<{ count: number }>(),
    ).resolves.toEqual({ count: 0 });
  });

  it("rolls back if the active-domain guard changes between the pair statements", async () => {
    const raceDomain = "deactivate-between-statements.example.invalid";
    const database = requiredDatabase();
    await resetDomain(database, tenantId, raceDomain);
    await insertDomain(database, tenantId, raceDomain, 1);
    const triggerName = "mta_sts_initial_deactivate_between_statements";
    await database
      .prepare(
        `CREATE TRIGGER ${triggerName}
         AFTER INSERT ON mta_sts_policy
         WHEN NEW."tenant_id" = '${tenantId}' AND NEW."domain" = '${raceDomain}'
         BEGIN
           UPDATE monitored_domain SET is_active = 0
           WHERE tenant_id = NEW."tenant_id" AND domain = NEW."domain";
         END`,
      )
      .run();
    try {
      const repository = createD1MtaStsPolicyRepository(database);
      await expect(
        repository.createInitial({
          tenantId,
          document: {
            domain: raceDomain,
            policyId: "Deactive1",
            mode: "testing",
            mxPatterns: ["mx.example.invalid"],
            maxAge: 86400,
            body: "version: STSv1\r\nmode: testing\r\nmx: mx.example.invalid\r\nmax_age: 86400\r\n",
          },
          createdAt,
          publishedAt: null,
        }),
      ).rejects.toThrow(/NOT NULL|not atomic/u);
    } finally {
      await database.prepare(`DROP TRIGGER ${triggerName}`).run();
    }
    await expect(
      database
        .prepare("SELECT COUNT(*) AS count FROM mta_sts_policy WHERE tenant_id = ? AND domain = ?")
        .bind(tenantId, raceDomain)
        .first<{ count: number }>(),
    ).resolves.toEqual({ count: 0 });
    await expect(
      database
        .prepare("SELECT is_active FROM monitored_domain WHERE tenant_id = ? AND domain = ?")
        .bind(tenantId, raceDomain)
        .first<{ is_active: number }>(),
    ).resolves.toEqual({ is_active: 1 });
  });
});

function dependencies(
  service: ReturnType<typeof createMtaStsInitialPreparationService>,
  role: "operator",
) {
  const identityKey = `${role}@example.invalid`;
  return {
    accessEnvironment: {
      ACCESS_TEAM_DOMAIN: `https://team.${["cloudflareaccess", "com"].join(".")}`,
      ACCESS_POLICY_AUD: "a".repeat(32),
    },
    accessVerification: {
      verifyToken: vi.fn(() =>
        Promise.resolve(
          attachAccessAuthorization(
            { email: identityKey },
            { identityKey, role, source: "identity-role", bootstrapOpen: false },
          ),
        ),
      ),
    },
    tenantId,
    reports: {},
    initialMtaSts: service,
  } as never;
}

function apiRequest(method: "GET" | "PUT", body?: unknown): Request {
  const serialized = body === undefined ? undefined : JSON.stringify(body);
  return new Request("https://dashboard.example.invalid/api/v1/domains/example.invalid/mta-sts", {
    method,
    headers: {
      "cf-access-jwt-assertion": "verified-by-test-double",
      ...(serialized === undefined
        ? {}
        : { "content-type": "application/json", "content-length": String(serialized.length) }),
    },
    ...(serialized === undefined ? {} : { body: serialized }),
  });
}

function resolverFor(recordDomain: string, host: string) {
  return {
    query: vi.fn(() =>
      Promise.resolve({
        transport: "json" as const,
        resolver: "primary" as const,
        message: {
          Status: 0,
          Answer: [{ name: `${recordDomain}.`, type: 15, TTL: 300, data: `10 ${host}.` }],
        },
      }),
    ),
  };
}

function resolverForTxt(recordDomain: string, policyId: string) {
  return {
    query: vi.fn(() =>
      Promise.resolve({
        transport: "json" as const,
        resolver: "primary" as const,
        message: {
          Status: 0,
          Answer: [
            {
              name: `_mta-sts.${recordDomain}.`,
              type: 16,
              TTL: 300,
              data: `"v=STSv1; id=${policyId}"`,
            },
          ],
        },
      }),
    ),
  };
}

async function resetDomain(database: D1Database, scopeTenantId: string, policyDomain: string) {
  await database
    .prepare("DELETE FROM mta_sts_policy WHERE tenant_id = ? AND domain = ?")
    .bind(scopeTenantId, policyDomain)
    .run();
  await database
    .prepare("DELETE FROM mta_sts_policy_version WHERE tenant_id = ? AND domain = ?")
    .bind(scopeTenantId, policyDomain)
    .run();
  await database
    .prepare("DELETE FROM monitored_domain WHERE tenant_id = ? AND domain = ?")
    .bind(scopeTenantId, policyDomain)
    .run();
  await database
    .prepare("INSERT OR IGNORE INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
    .bind(scopeTenantId, "MTA-STS applied schema", createdAt)
    .run();
}

function requiredDatabase(): D1Database {
  if (env.DB === undefined) throw new Error("required D1 binding is missing");
  return env.DB;
}

async function insertDomain(
  database: D1Database,
  scopeTenantId: string,
  policyDomain: string,
  isActive: 0 | 1,
) {
  await database
    .prepare(
      `INSERT INTO monitored_domain
        (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
       VALUES (?, ?, ?, 'central', ?, ?)`,
    )
    .bind(scopeTenantId, policyDomain, createdAt, `${scopeTenantId}-${policyDomain}`, isActive)
    .run();
}
