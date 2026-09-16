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
  it("atomically promotes and rolls back through a repeated historical body", async () => {
    const transitionDomain = "transition.example.invalid";
    const database = requiredDatabase();
    await resetDomain(database, tenantId, transitionDomain);
    await insertDomain(database, tenantId, transitionDomain, 1);
    const repository = createD1MtaStsPolicyRepository(database);
    const mx = "mx-transition.example.invalid";
    const prepare = createMtaStsInitialPreparationService({
      repository,
      domains: createD1MonitoredDomainStore(database),
      createResolver: () => resolverFor(transitionDomain, mx),
      now: () => new Date(createdAt),
    });
    const prepared = await prepare.prepare(tenantId, transitionDomain);
    const testing = prepared.view.policy;
    if (testing === undefined) throw new Error("testing policy missing");
    const confirmTesting = createMtaStsInitialPreparationService({
      repository,
      domains: createD1MonitoredDomainStore(database),
      createResolver: () => resolverForTxt(transitionDomain, testing.id),
      now: () => new Date("2026-09-14T12:30:00.000Z"),
    });
    await confirmTesting.confirmPublished(tenantId, transitionDomain, testing.id, testing.revision);

    const promoted = await prepare.promote(
      tenantId,
      transitionDomain,
      testing.id,
      testing.revision,
    );
    const enforce = promoted.view.policy;
    if (enforce === undefined) throw new Error("enforce policy missing");
    await expect(
      serveMtaStsPolicy(
        new Request(`https://mta-sts.${transitionDomain}/.well-known/mta-sts.txt`),
        database,
      ).then((response) => response.text()),
    ).resolves.toBe(enforce.body);

    const confirmEnforce = createMtaStsInitialPreparationService({
      repository,
      domains: createD1MonitoredDomainStore(database),
      createResolver: () => resolverForTxt(transitionDomain, enforce.id),
      now: () => new Date("2026-09-14T13:30:00.000Z"),
    });
    await confirmEnforce.confirmPublished(tenantId, transitionDomain, enforce.id, enforce.revision);
    const reverted = await prepare.revert(tenantId, transitionDomain, enforce.id, enforce.revision);

    expect(reverted.view.policy).toMatchObject({
      id: testing.id,
      mode: "testing",
      body: testing.body,
      revision: expect.any(Number),
    });
    await expect(
      database
        .prepare(
          "SELECT COUNT(*) AS count FROM mta_sts_policy_version WHERE tenant_id = ? AND domain = ?",
        )
        .bind(tenantId, transitionDomain)
        .first<{ count: number }>(),
    ).resolves.toEqual({ count: 3 });
  });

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
    const oldRevision = prepared.view.policy?.revision;
    if (oldId === undefined || oldRevision === undefined)
      throw new Error("prepared policy id missing");
    const confirmation = createMtaStsInitialPreparationService({
      repository: createD1MtaStsPolicyRepository(database),
      domains: createD1MonitoredDomainStore(database),
      createResolver: () => resolverForTxt(refreshDomain, oldId),
      now: () => new Date("2026-09-14T12:30:00.000Z"),
    });
    await expect(
      confirmation.confirmPublished(tenantId, refreshDomain, oldId, oldRevision),
    ).resolves.toMatchObject({
      confirmed: true,
      view: { discovery: "published" },
    });

    const refreshed = await service.refresh(tenantId, refreshDomain, oldId, oldRevision, 86_401);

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

  it("allows one CAS winner and accepts A-to-B-to-A retained-history reactivation", async () => {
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
    const firstRevision = prepared.view.policy?.revision;
    if (firstId === undefined || firstRevision === undefined)
      throw new Error("prepared policy id missing");
    const confirmation = createMtaStsInitialPreparationService({
      repository: createD1MtaStsPolicyRepository(database),
      domains: createD1MonitoredDomainStore(database),
      createResolver: () => resolverForTxt(refreshDomain, firstId),
      now: () => new Date("2026-09-14T12:30:00.000Z"),
    });
    await confirmation.confirmPublished(tenantId, refreshDomain, firstId, firstRevision);

    const contenders = await Promise.allSettled([
      service.refresh(tenantId, refreshDomain, firstId, firstRevision, 86_401),
      service.refresh(tenantId, refreshDomain, firstId, firstRevision, 86_401),
    ]);
    expect(contenders.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(contenders.filter((result) => result.status === "rejected")).toHaveLength(1);
    const current = await service.load(tenantId, refreshDomain);
    const secondId = current.policy?.id;
    const secondRevision = current.policy?.revision;
    if (secondId === undefined || secondRevision === undefined)
      throw new Error("refreshed policy id missing");

    const secondConfirmation = createMtaStsInitialPreparationService({
      repository: createD1MtaStsPolicyRepository(database),
      domains: createD1MonitoredDomainStore(database),
      createResolver: () => resolverForTxt(refreshDomain, secondId),
      now: () => new Date("2026-09-14T13:30:00.000Z"),
    });
    await secondConfirmation.confirmPublished(tenantId, refreshDomain, secondId, secondRevision);

    await expect(
      service.refresh(tenantId, refreshDomain, secondId, secondRevision, 86_400),
    ).resolves.toMatchObject({
      refreshed: true,
      view: { policy: { id: firstId, maxAge: 86_400 } },
    });
    const repeated = await service.load(tenantId, refreshDomain);
    const repeatedRevision = repeated.policy?.revision;
    const repeatedBody = repeated.policy?.body;
    if (repeatedRevision === undefined || repeatedBody === undefined) {
      throw new Error("repeated policy revision missing");
    }
    expect(repeatedRevision).not.toBe(firstRevision);

    const get = await serveMtaStsPolicy(
      new Request(`https://mta-sts.${refreshDomain}/.well-known/mta-sts.txt`),
      database,
    );
    expect(get.status).toBe(200);
    await expect(get.text()).resolves.toBe(repeatedBody);
    const head = await serveMtaStsPolicy(
      new Request(`https://mta-sts.${refreshDomain}/.well-known/mta-sts.txt`, {
        method: "HEAD",
      }),
      database,
    );
    expect(head.status).toBe(200);
    await expect(head.text()).resolves.toBe("");

    await expect(
      confirmation.confirmPublished(tenantId, refreshDomain, firstId, firstRevision),
    ).rejects.toThrow(/conflict/u);
    await expect(service.load(tenantId, refreshDomain)).resolves.toMatchObject({
      discovery: "pending",
      policy: { id: firstId, revision: repeatedRevision, publishedAt: null },
    });
    await expect(
      database
        .prepare(
          "SELECT COUNT(*) AS count FROM mta_sts_policy_version WHERE tenant_id = ? AND domain = ?",
        )
        .bind(tenantId, refreshDomain)
        .first<{ count: number }>(),
    ).resolves.toEqual({ count: 3 });
  });

  it("rejects database work captured against an earlier same-id revision", async () => {
    const staleDomain = "stale-revision.example.invalid";
    const database = requiredDatabase();
    await resetDomain(database, tenantId, staleDomain);
    await insertDomain(database, tenantId, staleDomain, 1);
    const policyId = "aaaaaaaaaaaaaaaa";
    const body = "version: STSv1\r\nmode: testing\r\nmx: mx.example.invalid\r\nmax_age: 86400\r\n";
    const publishedAt = "2026-09-14T12:30:00.000Z";
    await database.batch([
      database
        .prepare(
          `INSERT INTO mta_sts_policy
             (tenant_id, domain, policy_id, mode, mx_patterns, max_age, published_at)
           VALUES (?, ?, ?, 'testing', '["mx.example.invalid"]', 86400, ?)`,
        )
        .bind(tenantId, staleDomain, policyId, publishedAt),
      database
        .prepare(
          `INSERT INTO mta_sts_policy_version
             (id, tenant_id, domain, policy_id, mode, mx_patterns, max_age, body,
              created_at, published_at)
           VALUES
             (910001, ?, ?, ?, 'testing', '["mx.example.invalid"]', 86400, ?, ?, ?),
             (910002, ?, ?, 'bbbbbbbbbbbbbbbb', 'testing', '["mx.example.invalid"]', 86401, ?, ?, ?),
             (910003, ?, ?, ?, 'testing', '["mx.example.invalid"]', 86400, ?, ?, ?)`,
        )
        .bind(
          tenantId,
          staleDomain,
          policyId,
          body,
          createdAt,
          publishedAt,
          tenantId,
          staleDomain,
          body.replace("86400", "86401"),
          createdAt,
          publishedAt,
          tenantId,
          staleDomain,
          policyId,
          body,
          createdAt,
          publishedAt,
        ),
    ]);
    const repository = createD1MtaStsPolicyRepository(database);
    const stale = {
      status: "present" as const,
      version: {
        revision: 910001,
        tenantId,
        document: {
          domain: staleDomain,
          policyId,
          mode: "testing" as const,
          mxPatterns: ["mx.example.invalid"],
          maxAge: 86_400,
          body,
        },
        createdAt,
        publishedAt,
      },
      discovery: "published" as const,
      publicationMarker: publishedAt,
    };
    await expect(
      repository.refreshInitial(stale, {
        tenantId,
        document: {
          ...stale.version.document,
          policyId: "cccccccccccccccc",
          maxAge: 86_402,
          body: body.replace("86400", "86402"),
        },
        createdAt,
        publishedAt: null,
      }),
    ).resolves.toBe("conflict");
    await expect(
      database
        .prepare(
          "SELECT policy_id, published_at FROM mta_sts_policy WHERE tenant_id = ? AND domain = ?",
        )
        .bind(tenantId, staleDomain)
        .first(),
    ).resolves.toEqual({ policy_id: policyId, published_at: publishedAt });

    await database
      .prepare("UPDATE mta_sts_policy SET published_at = ? WHERE tenant_id = ? AND domain = ?")
      .bind(`pending:${policyId}`, tenantId, staleDomain)
      .run();
    await database
      .prepare("UPDATE mta_sts_policy_version SET published_at = NULL WHERE id = 910003")
      .run();
    await expect(
      repository.confirmInitialPublished(
        {
          ...stale,
          discovery: "pending",
          publicationMarker: `pending:${policyId}`,
          version: { ...stale.version, publishedAt: null },
        },
        publishedAt,
      ),
    ).resolves.toBe("conflict");
    await expect(
      database
        .prepare(
          `SELECT p.published_at AS current_marker, v.published_at AS current_revision_marker
           FROM mta_sts_policy AS p
           JOIN mta_sts_policy_version AS v ON v.id = 910003
           WHERE p.tenant_id = ? AND p.domain = ?`,
        )
        .bind(tenantId, staleDomain)
        .first(),
    ).resolves.toEqual({ current_marker: `pending:${policyId}`, current_revision_marker: null });

    await expect(
      repository.markPublished(tenantId, staleDomain, policyId, 910001, publishedAt),
    ).resolves.toBe(false);
    await database.batch([
      database
        .prepare("UPDATE mta_sts_policy SET published_at = ? WHERE tenant_id = ? AND domain = ?")
        .bind(publishedAt, tenantId, staleDomain),
      database
        .prepare("UPDATE mta_sts_policy_version SET published_at = ? WHERE id = 910003")
        .bind(publishedAt),
    ]);
    await expect(repository.claimRemoval(tenantId, staleDomain, policyId, 910001)).resolves.toBe(
      false,
    );
    await database
      .prepare("UPDATE mta_sts_policy SET published_at = ? WHERE tenant_id = ? AND domain = ?")
      .bind(`removing:${policyId}`, tenantId, staleDomain)
      .run();
    await expect(repository.deleteCurrent(tenantId, staleDomain, policyId, 910001)).resolves.toBe(
      false,
    );
    await expect(
      database
        .prepare("SELECT COUNT(*) AS count FROM mta_sts_policy WHERE tenant_id = ? AND domain = ?")
        .bind(tenantId, staleDomain)
        .first(),
    ).resolves.toEqual({ count: 1 });
  });

  it("lets one migrated pending writer append history", async () => {
    const pendingDomain = "pending-writer.example.invalid";
    const database = requiredDatabase();
    await resetDomain(database, tenantId, pendingDomain);
    await insertDomain(database, tenantId, pendingDomain, 1);
    const repository = createD1MtaStsPolicyRepository(database);
    const body = "version: STSv1\r\nmode: testing\r\nmx: mx.example.invalid\r\nmax_age: 86400\r\n";
    const candidate = {
      tenantId,
      document: {
        domain: pendingDomain,
        policyId: "dddddddddddddddd",
        mode: "testing" as const,
        mxPatterns: ["mx.example.invalid"],
        maxAge: 86_400,
        body,
      },
      createdAt,
      publishedAt: null,
    };

    const outcomes = await Promise.all([
      repository.writeCandidate(candidate),
      repository.writeCandidate(candidate),
    ]);
    expect(outcomes.filter(Boolean)).toHaveLength(1);
    await expect(
      database
        .prepare(
          "SELECT COUNT(*) AS count FROM mta_sts_policy_version WHERE tenant_id = ? AND domain = ?",
        )
        .bind(tenantId, pendingDomain)
        .first(),
    ).resolves.toEqual({ count: 1 });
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
    ).rejects.toThrow(/NOT NULL|not atomic/u);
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
            {
              identityKey,
              role,
              source: "identity-role",
              bootstrapOpen: false,
            },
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
        : {
            "content-type": "application/json",
            "content-length": String(serialized.length),
          }),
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
          Answer: [
            {
              name: `${recordDomain}.`,
              type: 15,
              TTL: 300,
              data: `10 ${host}.`,
            },
          ],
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
