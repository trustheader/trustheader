import {
  abortAllDurableObjects,
  adminSecretsStore,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { channelCeilingKey } from "../../src/alerting/channels/channel-ceiling";
import { ASSESSMENT_D1_BUDGET_MS } from "../../src/coordination/assessment-failure";
import { createLeaseKindHandlerRegistry } from "../../src/coordination/handlers";
import {
  assessmentScheduleDue,
  boundedErrorMessage,
  type TenantCoordinator,
} from "../../src/coordination/tenant-coordinator";
import { createD1MonitoredDomainStore } from "../../src/data/domains";
import { handleAppRequest } from "../../src/workers/app";
import { copyMigratedDatabase } from "../support/migrated-d1";

beforeAll(async () => {
  await copyMigratedDatabase(required(env.DB));
  await adminSecretsStore(required(env.WEBHOOK_SIGNING_SECRET_STORE)).create(
    "worker-pool-test-webhook-secret",
  );
  await adminSecretsStore(required(env.ALERT_CHANNEL_APPROVED_HOSTS_STORE)).create(
    '["hooks.example.com"]',
  );
  await adminSecretsStore(required(env.BLOCKLIST_DQS_KEY_STORE)).create(
    "worker-pool-test-blocklist-key",
  );
});

beforeEach(async () => {
  const database = required(env.DB);
  await database.batch([
    database.prepare("DELETE FROM assessment_finding"),
    database.prepare("DELETE FROM assessment_run"),
    database.prepare("DELETE FROM coordinator_failure"),
  ]);
  await resetCoordinator("default");
});

describe("assessment schedule cadence", () => {
  it("runs daily at 12:00 and adds 15:17 only when twice-daily is configured", () => {
    expect(assessmentScheduleDue(undefined, "0 12 * * *")).toBe(true);
    expect(assessmentScheduleDue("daily", "17 15 * * *")).toBe(false);
    expect(assessmentScheduleDue("twice-daily", "0 12 * * *")).toBe(true);
    expect(assessmentScheduleDue("twice-daily", "17 15 * * *")).toBe(true);
    expect(assessmentScheduleDue("unexpected", "17 15 * * *")).toBe(false);
  });
});

describe("TenantCoordinator alarm failure history", () => {
  it("records a poison alarm with no dequeued subject as a coordinator failure", async () => {
    const stub = coordinator("default");
    await seedAlarm(stub, "assessment");

    await expect(
      runInDurableObject(stub, async (instance) => {
        if (instance.alarm === undefined) {
          throw new Error("TenantCoordinator alarm handler is missing.");
        }
        await instance.alarm({
          retryCount: 5,
          isRetry: true,
          scheduledTime: Date.now(),
        });
      }),
    ).resolves.toBeUndefined();

    const failures = await required(env.DB)
      .prepare(
        `SELECT tenant_id, kind, error_code, retry_count, cursor
       FROM coordinator_failure
       WHERE tenant_id = ?`,
      )
      .bind("default")
      .all();
    const assessmentRuns = await required(env.DB)
      .prepare("SELECT id FROM assessment_run WHERE tenant_id = ?")
      .bind("default")
      .all();

    expect(failures.results).toEqual([
      {
        tenant_id: "default",
        kind: "assessment",
        error_code: "poison-alarm",
        retry_count: 5,
        cursor: null,
      },
    ]);
    expect(assessmentRuns.results).toEqual([]);
  });

  it("records poison retry state and returns normally", async () => {
    const stub = coordinator("default");
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO schedule (kind, next_run_at)
         VALUES ('backfill', ?)`,
        Date.now() - 1,
      );
      state.storage.sql.exec(
        `INSERT INTO run_state
           (kind, last_started_at, last_finished_at, last_outcome,
            last_error_code, consecutive_failures, cursor)
         VALUES ('backfill', NULL, NULL, NULL, NULL, 0, 'page-2')`,
      );
      await state.storage.setAlarm(Date.now() + 60_000);
    });

    await expect(
      runInDurableObject(stub, async (instance) => {
        if (instance.alarm === undefined) throw new Error("Alarm missing.");
        await instance.alarm({
          retryCount: 5,
          isRetry: true,
          scheduledTime: Date.now(),
        });
      }),
    ).resolves.toBeUndefined();

    await expect(stub.getRunState("backfill")).resolves.toMatchObject({
      status: "idle",
      lastOutcome: "failed",
      lastErrorCode: "poison-alarm",
      cursor: "page-2",
    });
  });

  it("returns normally when poison history cannot be written", async () => {
    const stub = coordinator("tenant-without-poison-history-row");
    await seedAlarm(stub, "backfill");

    await expect(
      runInDurableObject(stub, async (instance) => {
        if (instance.alarm === undefined) throw new Error("Alarm missing.");
        await instance.alarm({
          retryCount: 5,
          isRetry: true,
          scheduledTime: Date.now(),
        });
      }),
    ).resolves.toBeUndefined();

    await expect(stub.getRunState("backfill")).resolves.toMatchObject({
      status: "idle",
      lastOutcome: "failed",
      lastErrorCode: "history-write-failed",
    });
  });
});

describe("TenantCoordinator lease invariants", () => {
  it("excludes a second live lease holder", async () => {
    const stub = coordinator("lease-exclusion");
    const first = await stub.acquireLease("assessment", 60_000);
    const second = await stub.acquireLease("assessment", 60_000);

    expect(first.acquired).toBe(true);
    expect(second).toEqual({
      acquired: false,
      leaseId: null,
      expiresAt: first.expiresAt,
    });
  });

  it("reacquires an expired lease without an explicit release", async () => {
    const stub = coordinator("lease-expiry");
    const first = await stub.acquireLease("assessment", 60_000);
    await expireLease(stub, "assessment");
    const successor = await stub.acquireLease("assessment", 60_000);

    expect(successor.acquired).toBe(true);
    expect(successor.leaseId).not.toBe(first.leaseId);
  });

  it("rejects a stale release without releasing its successor", async () => {
    const stub = coordinator("lease-stale-release");
    const first = await stub.acquireLease("assessment", 60_000);
    if (first.leaseId === null) throw new Error("First lease was not acquired.");
    await expireLease(stub, "assessment");
    const successor = await stub.acquireLease("assessment", 60_000);

    await expect(stub.releaseLease("assessment", first.leaseId)).resolves.toBe(false);
    const contender = await stub.acquireLease("assessment", 60_000);
    expect(contender.acquired).toBe(false);
    expect(contender.expiresAt).toBe(successor.expiresAt);
  });
});

describe("TenantCoordinator claim invariants", () => {
  it("suppresses a second claim inside the active window", async () => {
    const stub = coordinator("claim-suppression");
    const withinMs = 300_000;
    const first = await stub.claimEvent("rule:domain:event", 300_000);
    if (first.claimToken === null) throw new Error("Claim was not acquired.");
    const confirmedAtFloor = Date.now();
    await expect(stub.confirmEvent("rule:domain:event", first.claimToken)).resolves.toBe(true);
    const second = await stub.claimEvent("rule:domain:event", withinMs);

    expect(first.claimed).toBe(true);
    expect(second.claimed).toBe(false);
    expect(second.claimToken).toBeNull();
    expect(second.suppressedUntil).toBeGreaterThanOrEqual(confirmedAtFloor + withinMs);
    expect(second.suppressedUntil).toBeLessThanOrEqual(Date.now() + withinMs);
  });

  it("reclaims an unconfirmed claim after the grace period", async () => {
    const stub = coordinator("claim-expiry");
    const first = await stub.claimEvent("rule:domain:event", 300_000);
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE event_claim SET claimed_at = 0 WHERE event_key = ?",
        "rule:domain:event",
      );
    });

    const reclaimed = await stub.claimEvent("rule:domain:event", 300_000);
    expect(reclaimed.claimed).toBe(true);
    expect(reclaimed.claimToken).not.toBe(first.claimToken);
  });

  it("releases a claim after a simulated D1 failure", async () => {
    const stub = coordinator("claim-release");
    const first = await stub.claimEvent("rule:domain:event", 300_000);
    if (first.claimToken === null) throw new Error("Claim was not acquired.");

    await expect(stub.releaseClaim("rule:domain:event", first.claimToken)).resolves.toBe(true);
    await expect(stub.claimEvent("rule:domain:event", 300_000)).resolves.toMatchObject({
      claimed: true,
    });
  });

  it("shares a channel ceiling across concurrent claims for one tenant", async () => {
    const stub = coordinator("chat-ceiling-concurrent");
    const key = channelCeilingKey("primary");
    const claims = await Promise.all(Array.from({ length: 8 }, () => stub.claimEvent(key, 60_000)));
    const granted = claims.filter((claim) => claim.claimed);

    expect(granted).toHaveLength(1);
    const winner = granted[0];
    if (winner?.claimToken === null || winner === undefined) {
      throw new Error("Channel ceiling claim was not granted.");
    }
    await expect(stub.confirmEvent(key, winner.claimToken)).resolves.toBe(true);
    await expect(stub.claimEvent(key, 60_000)).resolves.toMatchObject({
      claimed: false,
    });
  });

  it("keeps different channels independent within one tenant", async () => {
    const stub = coordinator("chat-ceiling-channels");
    const primaryKey = channelCeilingKey("primary");
    const secondaryKey = channelCeilingKey("secondary");
    const primary = await stub.claimEvent(primaryKey, 60_000);
    if (primary.claimToken === null) throw new Error("Primary was not claimed.");
    await expect(stub.confirmEvent(primaryKey, primary.claimToken)).resolves.toBe(true);

    await expect(stub.claimEvent(secondaryKey, 60_000)).resolves.toMatchObject({
      claimed: true,
    });
    await expect(stub.claimEvent(primaryKey, 60_000)).resolves.toMatchObject({
      claimed: false,
    });
  });

  it("keeps the same channel independent across tenant coordinator objects", async () => {
    const key = channelCeilingKey("primary");
    const firstTenant = coordinator("chat-ceiling-tenant-a");
    const secondTenant = coordinator("chat-ceiling-tenant-b");
    const first = await firstTenant.claimEvent(key, 60_000);
    if (first.claimToken === null) throw new Error("First tenant was not claimed.");
    await expect(firstTenant.confirmEvent(key, first.claimToken)).resolves.toBe(true);

    await expect(secondTenant.claimEvent(key, 60_000)).resolves.toMatchObject({
      claimed: true,
    });
  });

  it("reopens a channel ceiling after its confirmed window expires", async () => {
    const stub = coordinator("chat-ceiling-expiry");
    const key = channelCeilingKey("primary");
    const first = await stub.claimEvent(key, 60_000);
    if (first.claimToken === null) throw new Error("Initial claim was not granted.");
    await expect(stub.confirmEvent(key, first.claimToken)).resolves.toBe(true);
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("UPDATE event_claim SET confirmed_at = 0 WHERE event_key = ?", key);
    });

    await expect(stub.claimEvent(key, 60_000)).resolves.toMatchObject({
      claimed: true,
    });
  });

  it("prunes old confirmed and expired unconfirmed event_claim rows to keep DO SQLite storage bounded", async () => {
    const stub = coordinator("default");
    const now = Date.now();
    const fortyDaysAgo = now - 40 * 24 * 60 * 60 * 1_000;
    const fiveMinutesAgo = now - 5 * 60 * 1_000;
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO event_claim (event_key, claim_token, claimed_at, confirmed_at)
         VALUES
           ('stale-confirmed', 'tok-1', ?, ?),
           ('stale-unconfirmed', 'tok-2', ?, NULL),
           ('recent-confirmed', 'tok-3', ?, ?)`,
        fortyDaysAgo,
        fortyDaysAgo,
        fiveMinutesAgo,
        now - 1_000,
        now - 1_000,
      );
    });

    await stub.claimEvent("trigger-prune", 60_000);

    const remainingKeys = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql
        .exec<{ event_key: string }>("SELECT event_key FROM event_claim ORDER BY event_key")
        .toArray()
        .map((row) => row.event_key),
    );
    expect(remainingKeys).toEqual(["recent-confirmed", "trigger-prune"]);
  });
});

describe("TenantCoordinator dispatch invariants", () => {
  it("runs eligible alert evaluation through the coordinator alarm with tenant cadence", async () => {
    const database = required(env.DB);
    const tenantId = `alert-cadence-${crypto.randomUUID()}`;
    const policyDomain = "alert-cadence.invalid";
    const createdAt = "2026-08-19T00:00:00.000Z";
    const tenantConfig = JSON.stringify({
      configVersion: 1,
      delivery: "immediate",
      scope: "all",
      channelIds: [],
      threshold: 1,
      evaluationIntervalSeconds: 3_600,
      dedupeWindowSeconds: 86_400,
      baselineWindowDays: null,
      comparisonWindowDays: null,
      suppressions: [],
      parameters: { severity: "critical" },
    });
    const domainConfig = JSON.stringify({
      configVersion: 1,
      delivery: "digest",
      scope: [policyDomain],
      channelIds: [],
      threshold: 1,
      evaluationIntervalSeconds: 3_600,
      dedupeWindowSeconds: 86_400,
      baselineWindowDays: null,
      comparisonWindowDays: null,
      suppressions: [],
      parameters: { severity: "warn", expectedReportIntervalSeconds: 86_400 },
    });
    await database.batch([
      database
        .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
        .bind(tenantId, "Alert cadence test", createdAt),
      database
        .prepare(
          `INSERT INTO monitored_domain
             (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
           VALUES (?, ?, ?, 'central', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 1)`,
        )
        .bind(tenantId, policyDomain, createdAt),
      database
        .prepare(
          `INSERT INTO alert_rule
             (tenant_id, rule_type, subject_domain, config_json, is_enabled, created_at, updated_at)
           VALUES (?, 'ingest-pipeline-quiet', NULL, ?, 1, ?, ?)`,
        )
        .bind(tenantId, tenantConfig, createdAt, createdAt),
      database
        .prepare(
          `INSERT INTO alert_rule
             (tenant_id, rule_type, subject_domain, config_json, is_enabled, created_at, updated_at)
           VALUES (?, 'no-report', ?, ?, 1, ?, ?)`,
        )
        .bind(tenantId, policyDomain, domainConfig, createdAt, createdAt),
    ]);
    const stub = coordinator(tenantId);

    try {
      // This test owns dispatch; an automatically fired alarm would race the awaited handler.
      await seedAlarm(stub, "alert-evaluation");
      await runInDurableObject(stub, async (instance) => {
        if (instance.alarm === undefined) throw new Error("Alarm missing.");
        await instance.alarm({
          retryCount: 0,
          isRetry: false,
          scheduledTime: Date.now(),
        });
      });

      const evaluations = await database
        .prepare(
          `SELECT scope_kind, domain FROM alert_rule_evaluation
           WHERE tenant_id = ?
           ORDER BY scope_kind, domain`,
        )
        .bind(tenantId)
        .all<{ scope_kind: string; domain: string | null }>();
      expect(evaluations.results).toContainEqual({
        scope_kind: "tenant",
        domain: null,
      });
      expect(evaluations.results).toContainEqual({
        scope_kind: "domain",
        domain: policyDomain,
      });
    } finally {
      await resetCoordinator(tenantId);
      await database.batch([
        database.prepare("DELETE FROM alert_event_channel WHERE tenant_id = ?").bind(tenantId),
        database.prepare("DELETE FROM alert_rule_evaluation WHERE tenant_id = ?").bind(tenantId),
        database.prepare("DELETE FROM alert_event WHERE tenant_id = ?").bind(tenantId),
        database.prepare("DELETE FROM alert_rule WHERE tenant_id = ?").bind(tenantId),
        database.prepare("DELETE FROM monitored_domain WHERE tenant_id = ?").bind(tenantId),
        database.prepare("DELETE FROM tenant WHERE tenant_id = ?").bind(tenantId),
      ]);
    }
  });

  it("rejects an assessment chunk at its deadline and aborts active I/O", async () => {
    let abortedRequests = 0;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((_input, init) => {
      const signal = init?.signal;
      return new Promise<Response>((resolve, reject) => {
        const onAbort = (): void => {
          abortedRequests += 1;
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          reject(new Error("Request aborted by coordinator deadline."));
        };
        const timer = setTimeout(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve(
            new Response(JSON.stringify({ Status: 0, Answer: [] }), {
              headers: { "content-type": "application/dns-json" },
            }),
          );
        }, 200);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    });
    const expectedStoppedBy = Date.now() + 1_500;
    const deadlineAt = expectedStoppedBy + ASSESSMENT_D1_BUDGET_MS - 1_000;
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);

    try {
      const handler = createLeaseKindHandlerRegistry({
        DB: required(env.DB),
        CACHE: required(env.CACHE),
        REFERENCE_DATA: required(env.REFERENCE_DATA),
        DNS_RESOLVER_PRIMARY: required(env.DNS_RESOLVER_PRIMARY),
        DNS_RESOLVER_SECONDARY: required(env.DNS_RESOLVER_SECONDARY),
        REPORTING_DOMAIN: required(env.REPORTING_DOMAIN),
        APPLICATION_BASE_URL: "https://app.example.invalid",
        EMAIL: required(env.EMAIL),
        TENANT_COORDINATOR: required(env.TENANT_COORDINATOR),
      }).assessment;

      await expect(
        handler.runChunk({
          tenantId: "default",
          leaseId: crypto.randomUUID(),
          cursor: "deadline.invalid",
          deadlineAt,
        }),
      ).rejects.toMatchObject({
        name: "AssessmentDeadlineError",
        message: "Assessment execution was aborted.",
      });

      expect(Date.now()).toBeLessThan(expectedStoppedBy);
      expect(abortedRequests).toBeGreaterThan(0);
      const runs = await required(env.DB)
        .prepare("SELECT id FROM assessment_run WHERE tenant_id = ? AND domain = ?")
        .bind("default", "deadline.invalid")
        .all();
      expect(runs.results).toEqual([]);

      const timings = infoSpy.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.includes('"event":"assessment-chunk-timing"'));
      expect(timings).toHaveLength(1);
      expect(JSON.parse(timings[0] ?? "{}")).toMatchObject({
        worker: "processor",
        completed: false,
        lastStep: expect.stringMatching(/^dkim-/),
        steps: expect.stringMatching(/^inputs=\d+,check-setup=\d+,dkim-[a-z-]+=\d+/),
        fetches: expect.any(Number),
      });
      expect(timings[0]).not.toContain("deadline.invalid");
    } finally {
      infoSpy.mockRestore();
      fetchSpy.mockRestore();
    }
  }, 15_000);

  it.each([
    ["storage timeout", "AssessmentD1TimeoutError"],
    ["no such table", "Error"],
  ])(
    "classifies a D1 batch rejection caused by %s",
    async (cause, expectedName) => {
      const database = required(env.DB);
      const original = new Error("D1_ERROR: " + cause, { cause: new Error(cause) });
      const batch = vi.fn<D1Database["batch"]>(async () => {
        throw original;
      });
      const fetchSpy = mockEmptyDnsResponses();
      try {
        await expect(
          createLeaseKindHandlerRegistry({
            DB: new Proxy(database, {
              get(target, property) {
                if (property === "batch") return batch;
                const value: unknown = Reflect.get(target, property);
                return typeof value === "function" ? value.bind(target) : value;
              },
            }),
            CACHE: required(env.CACHE),
            REFERENCE_DATA: required(env.REFERENCE_DATA),
            DNS_RESOLVER_PRIMARY: required(env.DNS_RESOLVER_PRIMARY),
            DNS_RESOLVER_SECONDARY: required(env.DNS_RESOLVER_SECONDARY),
            REPORTING_DOMAIN: required(env.REPORTING_DOMAIN),
            APPLICATION_BASE_URL: "https://app.example.invalid",
            EMAIL: required(env.EMAIL),
            TENANT_COORDINATOR: required(env.TENANT_COORDINATOR),
          }).assessment.runChunk({
            tenantId: "default",
            leaseId: crypto.randomUUID(),
            cursor: "persistence.invalid",
            deadlineAt: Date.now() + ASSESSMENT_D1_BUDGET_MS + 4_000,
          }),
        ).rejects.toMatchObject({ name: expectedName });
        expect(batch).toHaveBeenCalledOnce();
      } finally {
        fetchSpy.mockRestore();
      }
    },
    15_000,
  );

  it("assesses stored selector evidence and only included source addresses", async () => {
    const database = required(env.DB);
    await database.batch([
      database.prepare(
        `INSERT INTO report
           (id, tenant_id, report_type, reporter_org, reporter_email,
            external_report_id, policy_domain, period_start, period_end,
            r2_key, schema_generation, received_at, record_count)
         VALUES (900001, 'default', 'dmarc-aggregate', NULL,
                 'reporter@example.invalid', 'stored-context',
                 'stored.invalid', unixepoch() - 86400, unixepoch(), 'raw/test/stored-context.xml',
                 'rfc9990', '2026-08-18T00:00:00.000Z', 1)`,
      ),
      database.prepare(
        `INSERT INTO dmarc_row
           (id, tenant_id, report_id, source_ip, count, disposition,
            dkim_evaluated, spf_evaluated, header_from,
            envelope_from, envelope_to)
         VALUES (900001, 'default', 900001, '192.0.2.10', 7, 'none',
                 'pass', 'pass', 'stored.invalid', NULL, NULL)`,
      ),
      database.prepare(
        `INSERT INTO dmarc_auth_dkim
           (tenant_id, dmarc_row_id, domain, selector, result, human_result)
         VALUES ('default', 900001, 'stored.invalid', 'selector-a',
                 'pass', NULL)`,
      ),
      database.prepare(
        `INSERT INTO report
           (id, tenant_id, report_type, reporter_org, reporter_email,
            external_report_id, policy_domain, period_start, period_end,
            r2_key, schema_generation, received_at, record_count,
            authenticity_confidence_score, authenticity_flagged,
            authenticity_excluded_by_default,
            authenticity_effective_disposition)
         VALUES (900002, 'default', 'dmarc-aggregate', NULL,
                 'reporter@example.invalid', 'excluded-context',
                 'stored.invalid', 100, 200, 'raw/test/excluded-context.xml',
                 'rfc9990', '2026-08-18T00:00:00.000Z', 1,
                 0, 1, 1, 'exclude')`,
      ),
      database.prepare(
        `INSERT INTO dmarc_row
           (id, tenant_id, report_id, source_ip, count, disposition,
            dkim_evaluated, spf_evaluated, header_from,
            envelope_from, envelope_to)
         VALUES (900002, 'default', 900002, '192.0.2.11', 3, 'none',
                 'pass', 'pass', 'stored.invalid', NULL, NULL)`,
      ),
    ]);
    const fetchSpy = mockEmptyDnsResponses();

    try {
      await createLeaseKindHandlerRegistry({
        DB: database,
        CACHE: required(env.CACHE),
        REFERENCE_DATA: required(env.REFERENCE_DATA),
        DNS_RESOLVER_PRIMARY: required(env.DNS_RESOLVER_PRIMARY),
        DNS_RESOLVER_SECONDARY: required(env.DNS_RESOLVER_SECONDARY),
        REPORTING_DOMAIN: required(env.REPORTING_DOMAIN),
        BLOCKLIST_ENABLED: "true",
        BLOCKLIST_DQS_KEY: "test-key",
        APPLICATION_BASE_URL: "https://app.example.invalid",
        EMAIL: required(env.EMAIL),
        TENANT_COORDINATOR: required(env.TENANT_COORDINATOR),
      }).assessment.runChunk({
        tenantId: "default",
        leaseId: crypto.randomUUID(),
        cursor: "stored.invalid",
        deadlineAt: Date.now() + ASSESSMENT_D1_BUDGET_MS + 4_000,
      });

      const findings = await database
        .prepare(
          `SELECT finding.check_id, finding.status, finding.observed, finding.detail
           FROM assessment_finding AS finding
           INNER JOIN assessment_run AS run
             ON run.tenant_id = finding.tenant_id
            AND run.id = finding.assessment_run_id
           WHERE finding.tenant_id = ? AND run.domain = ?
             AND finding.check_id IN ('dkim-observed-selector-records', 'hygiene-blocklist')
           ORDER BY finding.check_id`,
        )
        .bind("default", "stored.invalid")
        .all<{
          check_id: string;
          status: string;
          observed: string | null;
          detail: string | null;
        }>();
      expect(findings.results).toHaveLength(2);
      expect(findings.results[0]).toMatchObject({
        check_id: "dkim-observed-selector-records",
      });
      expect(findings.results[0]?.observed).toContain("selector-a");
      expect(findings.results[1]).toMatchObject({
        check_id: "hygiene-blocklist",
        status: "pass",
        observed: "No observed sender address was listed.",
      });
      const queriedUrls = fetchSpy.mock.calls.map(([input]) =>
        input instanceof Request ? input.url : String(input),
      );
      expect(
        queriedUrls.some((url) => url.includes("10.2.0.192.test-key.zen.dq.spamhaus.net")),
      ).toBe(true);
      expect(
        queriedUrls.some((url) => url.includes("11.2.0.192.test-key.zen.dq.spamhaus.net")),
      ).toBe(false);
    } finally {
      fetchSpy.mockRestore();
      await database.batch([
        database.prepare(
          `DELETE FROM dmarc_auth_dkim
           WHERE tenant_id = 'default' AND dmarc_row_id = 900001`,
        ),
        database.prepare(
          `DELETE FROM dmarc_row
           WHERE tenant_id = 'default' AND id IN (900001, 900002)`,
        ),
        database.prepare(
          `DELETE FROM report
           WHERE tenant_id = 'default' AND id IN (900001, 900002)`,
        ),
      ]);
    }
  });

  it("materialises the configured blocklist source-bound finding", async () => {
    const database = required(env.DB);
    await database.batch([
      database.prepare(
        `INSERT INTO report
           (id, tenant_id, report_type, reporter_org, reporter_email,
            external_report_id, policy_domain, period_start, period_end,
            r2_key, schema_generation, received_at, record_count)
         VALUES (910000, 'default', 'dmarc-aggregate', NULL,
                 'reporter@example.invalid', 'bounded-context',
                 'bounded.invalid', 100, 200, 'raw/test/bounded-context.xml',
                 'rfc9990', '2026-08-18T00:00:00.000Z', 1001)`,
      ),
      database.prepare(
        `WITH RECURSIVE sequence(value) AS (
           SELECT 0
           UNION ALL
           SELECT value + 1 FROM sequence WHERE value < 1000
         )
         INSERT INTO dmarc_row
           (id, tenant_id, report_id, source_ip, count, disposition,
            dkim_evaluated, spf_evaluated, header_from,
            envelope_from, envelope_to)
         SELECT 910000 + value, 'default', 910000,
                '198.18.' || CAST(value / 256 AS INTEGER) || '.' || (value % 256),
                1, 'none', 'pass', 'pass', 'bounded.invalid', NULL, NULL
         FROM sequence`,
      ),
    ]);
    const fetchSpy = mockEmptyDnsResponses();

    try {
      await createLeaseKindHandlerRegistry({
        DB: database,
        CACHE: required(env.CACHE),
        REFERENCE_DATA: required(env.REFERENCE_DATA),
        DNS_RESOLVER_PRIMARY: required(env.DNS_RESOLVER_PRIMARY),
        DNS_RESOLVER_SECONDARY: required(env.DNS_RESOLVER_SECONDARY),
        REPORTING_DOMAIN: required(env.REPORTING_DOMAIN),
        BLOCKLIST_ENABLED: "true",
        BLOCKLIST_DQS_KEY: "test-key",
        APPLICATION_BASE_URL: "https://app.example.invalid",
        EMAIL: required(env.EMAIL),
        TENANT_COORDINATOR: required(env.TENANT_COORDINATOR),
      }).assessment.runChunk({
        tenantId: "default",
        leaseId: crypto.randomUUID(),
        cursor: "bounded.invalid",
        deadlineAt: Date.now() + ASSESSMENT_D1_BUDGET_MS + 9_000,
      });

      const finding = await database
        .prepare(
          `SELECT finding.status, finding.observed, finding.detail
           FROM assessment_finding AS finding
           INNER JOIN assessment_run AS run
             ON run.tenant_id = finding.tenant_id
            AND run.id = finding.assessment_run_id
           WHERE finding.tenant_id = 'default'
             AND run.domain = 'bounded.invalid'
             AND finding.check_id = 'hygiene-blocklist'`,
        )
        .first<{ status: string; observed: string; detail: string }>();
      expect(finding).toMatchObject({
        status: "skipped",
        observed: "The observed sender-address set exceeded the bounded assessment window.",
      });
      expect(finding?.detail).toContain("truncated address set");
      expect(fetchSpy.mock.calls.some(([input]) => String(input).includes("zen.dq"))).toBe(false);
    } finally {
      fetchSpy.mockRestore();
      await database.batch([
        database.prepare(
          `DELETE FROM assessment_finding
           WHERE tenant_id = 'default'
             AND assessment_run_id IN (
               SELECT id FROM assessment_run
               WHERE tenant_id = 'default' AND domain = 'bounded.invalid'
             )`,
        ),
        database.prepare(
          "DELETE FROM assessment_run WHERE tenant_id = 'default' AND domain = 'bounded.invalid'",
        ),
        database.prepare(
          "DELETE FROM dmarc_row WHERE tenant_id = 'default' AND report_id = 910000",
        ),
        database.prepare("DELETE FROM report WHERE tenant_id = 'default' AND id = 910000"),
      ]);
    }
  }, 20_000);

  it("persists a scheduled snapshot before writing assessment history", async () => {
    const database = required(env.DB);
    await database
      .prepare(
        `INSERT INTO monitored_domain
           (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
         VALUES ('default', 'scheduled.invalid', '2026-08-19T00:00:00.000Z',
                 'central', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 1)`,
      )
      .run();
    await database
      .prepare(
        `INSERT INTO dkim_selector_provenance
           (tenant_id, policy_domain, selector, discovered_by, first_recorded_at)
         VALUES (?, ?, ?, 'operator', ?)`,
      )
      .bind("default", "scheduled.invalid", "operator.next", "2026-08-19T00:00:00.000Z")
      .run();
    const fetchSpy = mockEmptyDnsResponses();
    const detect = vi.fn(async (tenantId: string, domain: string) => {
      return database
        .prepare("SELECT COUNT(*) AS n FROM assessment_run WHERE tenant_id=? AND domain=?")
        .bind(tenantId, domain)
        .first("n");
    });
    try {
      await createLeaseKindHandlerRegistry({
        DB: database,
        PENDING_CHANGE_DETECTOR: { detect },
        CACHE: required(env.CACHE),
        REFERENCE_DATA: required(env.REFERENCE_DATA),
        DNS_RESOLVER_PRIMARY: required(env.DNS_RESOLVER_PRIMARY),
        DNS_RESOLVER_SECONDARY: required(env.DNS_RESOLVER_SECONDARY),
        REPORTING_DOMAIN: required(env.REPORTING_DOMAIN),
        APPLICATION_BASE_URL: "https://app.example.invalid",
        EMAIL: required(env.EMAIL),
        TENANT_COORDINATOR: required(env.TENANT_COORDINATOR),
      }).assessment.runChunk({
        tenantId: "default",
        leaseId: crypto.randomUUID(),
        cursor: "scheduled.invalid",
        deadlineAt: Date.now() + ASSESSMENT_D1_BUDGET_MS + 9_000,
      });

      const snapshots = await database
        .prepare(
          `SELECT trigger, observed_at FROM domain_dns_snapshot
           WHERE tenant_id = ? AND domain = ?`,
        )
        .bind("default", "scheduled.invalid")
        .all();
      const runs = await database
        .prepare(
          `SELECT started_at FROM assessment_run
           WHERE tenant_id = ? AND domain = ?`,
        )
        .bind("default", "scheduled.invalid")
        .all();

      expect(snapshots.results).toHaveLength(1);
      expect(snapshots.results[0]).toMatchObject({ trigger: "scheduled" });
      const selectorRecords = await database
        .prepare(
          `SELECT record_type, state FROM domain_dns_snapshot_record
           WHERE tenant_id = ? AND lookup_name = ? AND selector_key = ? ORDER BY record_type`,
        )
        .bind("default", "operator.next._domainkey.scheduled.invalid", "operator.next")
        .all();
      expect(selectorRecords.results).toEqual([
        { record_type: "CNAME", state: "absent" },
        { record_type: "TXT", state: "absent" },
      ]);
      expect(detect).toHaveBeenCalledExactlyOnceWith("default", "scheduled.invalid");
      await expect(detect.mock.results[0]?.value).resolves.toBe(1);
      expect(runs.results).toHaveLength(1);
    } finally {
      fetchSpy.mockRestore();
      await database.batch([
        database
          .prepare("DELETE FROM dkim_selector_provenance WHERE tenant_id = ? AND policy_domain = ?")
          .bind("default", "scheduled.invalid"),
        database
          .prepare("DELETE FROM monitored_domain WHERE tenant_id = ? AND domain = ?")
          .bind("default", "scheduled.invalid"),
      ]);
    }
  }, 15_000);

  it("supplies reportVolume and intentionallyNonSending so mx-null evaluates instead of skipping", async () => {
    const database = required(env.DB);
    const nowIso = new Date().toISOString();
    const nowEpoch = Math.floor(Date.now() / 1_000);
    await database.batch([
      database
        .prepare(
          `INSERT INTO monitored_domain
           (tenant_id, domain, added_at, ingest_mode, report_token, is_active, intentionally_non_sending)
         VALUES ('default', 'parked-check.invalid', ?, 'central', 'tok-parked', 1, 1)`,
        )
        .bind(nowIso),
      database
        .prepare(
          `INSERT INTO report
           (id, tenant_id, report_type, reporter_org, reporter_email,
            external_report_id, policy_domain, period_start, period_end,
            r2_key, schema_generation, received_at, record_count)
         VALUES (920001, 'default', 'dmarc-aggregate', NULL,
                 'reporter@example.invalid', 'parked-volume',
                 'parked-check.invalid', ?, ?, 'raw/test/parked-volume.xml',
                 'rfc9990', ?, 1)`,
        )
        .bind(nowEpoch - 3600, nowEpoch, nowIso),
      database.prepare(
        `INSERT INTO dmarc_row
           (id, tenant_id, report_id, source_ip, count, disposition,
            dkim_evaluated, spf_evaluated, header_from,
            envelope_from, envelope_to)
         VALUES (920001, 'default', 920001, '192.0.2.50', 5, 'none',
                 'pass', 'pass', 'parked-check.invalid', NULL, NULL)`,
      ),
    ]);
    const fetchSpy = mockEmptyDnsResponses();

    try {
      await createLeaseKindHandlerRegistry({
        DB: database,
        CACHE: required(env.CACHE),
        REFERENCE_DATA: required(env.REFERENCE_DATA),
        DNS_RESOLVER_PRIMARY: required(env.DNS_RESOLVER_PRIMARY),
        DNS_RESOLVER_SECONDARY: required(env.DNS_RESOLVER_SECONDARY),
        REPORTING_DOMAIN: required(env.REPORTING_DOMAIN),
        APPLICATION_BASE_URL: "https://app.example.invalid",
        EMAIL: required(env.EMAIL),
        TENANT_COORDINATOR: required(env.TENANT_COORDINATOR),
      }).assessment.runChunk({
        tenantId: "default",
        leaseId: crypto.randomUUID(),
        cursor: "parked-check.invalid",
        deadlineAt: Date.now() + ASSESSMENT_D1_BUDGET_MS + 9_000,
      });

      const mxNull = await database
        .prepare(
          `SELECT finding.status, finding.detail
           FROM assessment_finding AS finding
           INNER JOIN assessment_run AS run
             ON run.tenant_id = finding.tenant_id
            AND run.id = finding.assessment_run_id
           WHERE finding.tenant_id = 'default'
             AND run.domain = 'parked-check.invalid'
             AND finding.check_id = 'mx-null'
           ORDER BY run.id DESC
           LIMIT 1`,
        )
        .first<{ status: string; detail: string | null }>();
      expect(mxNull).toMatchObject({ status: "fail" });
      expect(mxNull?.detail).toContain("marked non-sending has observed report volume");
    } finally {
      fetchSpy.mockRestore();
      await database.batch([
        database.prepare("DELETE FROM dmarc_row WHERE tenant_id = 'default' AND id = 920001"),
        database.prepare("DELETE FROM report WHERE tenant_id = 'default' AND id = 920001"),
        database.prepare(
          "DELETE FROM monitored_domain WHERE tenant_id = 'default' AND domain = 'parked-check.invalid'",
        ),
      ]);
    }
  }, 15_000);

  it("schedules an immediate continuation while pending work remains", async () => {
    const stub = coordinator("default");
    await seedAlarm(stub, "assessment", ["broken domain", "later.invalid"]);

    await runInDurableObject(stub, async (instance, durableState) => {
      const coordinatorInstance = instance as TenantCoordinator;
      await coordinatorInstance.alarm();
      const state = await coordinatorInstance.getRunState("assessment");
      expect(state.status).toBe("scheduled");
      // The failed subject went behind the later one, which is now the head of the queue.
      expect(state.cursor).toBe("later.invalid");
      await expect(durableState.storage.getAlarm()).resolves.not.toBeNull();
      durableState.storage.sql.exec("DELETE FROM schedule");
      durableState.storage.sql.exec("DELETE FROM pending_subject");
      await durableState.storage.deleteAlarm();
    });
  });

  it("gives an assessment long enough for a cold DNS cache and leaves other kinds short", async () => {
    const stub = coordinator("default");
    await runInDurableObject(stub, async (instance, state) => {
      const coordinatorInstance = instance as TenantCoordinator;
      const acquire = vi.spyOn(coordinatorInstance, "acquireLease");
      const dueAt = Date.now() - 1;
      state.storage.sql.exec(
        `INSERT INTO pending_subject (kind, subject, enqueued_at)
         VALUES ('assessment', 'not a domain', ?)`,
        dueAt,
      );
      state.storage.sql.exec(
        `INSERT INTO schedule (kind, next_run_at)
         VALUES ('assessment', ?), ('alert-evaluation', ?)`,
        dueAt,
        dueAt,
      );
      try {
        await coordinatorInstance.alarm();
        expect(acquire.mock.calls).toEqual([
          ["assessment", 120_000],
          ["alert-evaluation", 30_000],
        ]);
      } finally {
        acquire.mockRestore();
        state.storage.sql.exec("DELETE FROM schedule");
        state.storage.sql.exec("DELETE FROM pending_subject");
        await state.storage.deleteAlarm();
      }
    });
  });

  it("persists an expired assessment budget as a failed attempt with a distinct code", async () => {
    const stub = coordinator("default");
    await seedAlarm(stub, "assessment", ["budget.invalid"]);
    await runInDurableObject(stub, async (instance, state) => {
      const coordinatorInstance = instance as TenantCoordinator;
      const acquireLease = coordinatorInstance.acquireLease.bind(coordinatorInstance);
      const acquire = vi
        .spyOn(coordinatorInstance, "acquireLease")
        .mockImplementation(async (...args) => ({
          ...(await acquireLease(...args)),
          expiresAt: Date.now() + 500,
        }));
      try {
        await coordinatorInstance.alarm();
        await expect(coordinatorInstance.getRunState("assessment")).resolves.toMatchObject({
          leaseHolder: null,
          lastOutcome: "failed",
          lastErrorCode: "deadline-exceeded",
        });
      } finally {
        acquire.mockRestore();
        state.storage.sql.exec("DELETE FROM schedule");
        state.storage.sql.exec("DELETE FROM pending_subject");
        await state.storage.deleteAlarm();
      }
    });
    const failed = await required(env.DB)
      .prepare(
        `SELECT outcome, error_code, score FROM assessment_run WHERE tenant_id = ? AND domain = ?`,
      )
      .bind("default", "budget.invalid")
      .first();
    expect(failed).toEqual({ outcome: "failed", error_code: "deadline-exceeded", score: null });
  });

  it("records a post-dequeue throw as a failed run and continues remaining kinds", async () => {
    const stub = coordinator("default");
    await runInDurableObject(stub, async (_instance, state) => {
      const dueAt = Date.now() - 1;
      state.storage.sql.exec(
        `INSERT INTO pending_subject (kind, subject, enqueued_at)
         VALUES ('assessment', 'not a domain', ?)`,
        dueAt,
      );
      state.storage.sql.exec(
        `INSERT INTO schedule (kind, next_run_at)
         VALUES ('assessment', ?), ('alert-evaluation', ?)`,
        dueAt,
        dueAt,
      );
      await state.storage.setAlarm(Date.now() + 60_000);
    });

    await expect(
      runInDurableObject(stub, async (instance, state) => {
        await (instance as TenantCoordinator).alarm();
        state.storage.sql.exec("DELETE FROM schedule");
        state.storage.sql.exec("DELETE FROM pending_subject");
        await state.storage.deleteAlarm();
      }),
    ).resolves.toBeUndefined();

    const failed = await required(env.DB)
      .prepare(
        `SELECT domain, started_at, outcome, error_code
         FROM assessment_run
         WHERE tenant_id = ?`,
      )
      .bind("default")
      .all();
    const findings = await required(env.DB)
      .prepare(
        `SELECT assessment_run_id FROM assessment_finding
         WHERE tenant_id = ?`,
      )
      .bind("default")
      .all();
    expect(failed.results).toHaveLength(1);
    expect(failed.results[0]).toMatchObject({
      domain: "not a domain",
      outcome: "failed",
      error_code: "handler-threw",
    });
    expect(isRecord(failed.results[0]) && typeof failed.results[0].started_at === "string").toBe(
      true,
    );
    expect(findings.results).toEqual([]);
    const alertState = await stub.getRunState("alert-evaluation");
    expect(alertState).toMatchObject({
      lastOutcome: "complete",
      status: "idle",
    });
    expect(typeof alertState.lastStartedAt).toBe("number");
    await expect(stub.getRunState("assessment")).resolves.toMatchObject({
      leaseHolder: null,
      lastOutcome: "failed",
    });
  });

  it("completes a subjectless alert evaluation through the coordinator", async () => {
    const stub = coordinator("default");
    // Keep the runtime alarm in the future while this test owns the explicit dispatch below.
    await seedAlarm(stub, "alert-evaluation");

    await runInDurableObject(stub, async (instance, state) => {
      await (instance as TenantCoordinator).alarm();
      await expect(
        (instance as TenantCoordinator).getRunState("alert-evaluation"),
      ).resolves.toMatchObject({
        status: "idle",
        lastOutcome: "complete",
        lastErrorCode: null,
      });
      state.storage.sql.exec("DELETE FROM schedule");
      await state.storage.deleteAlarm();
    });
  });

  it("reschedules dequeued work when failed-run history cannot be written", async () => {
    const stub = coordinator("tenant-without-history-row");
    await seedAlarm(stub, "assessment", ["broken domain", "later.invalid"]);

    await expect(
      runInDurableObject(stub, async (instance, state) => {
        await (instance as TenantCoordinator).alarm();
        await expect(
          (instance as TenantCoordinator).getRunState("assessment"),
        ).resolves.toMatchObject({
          status: "scheduled",
          lastOutcome: "failed",
          cursor: "later.invalid",
        });
        expect(
          state.storage.sql
            .exec<{ subject: string }>(
              `SELECT subject FROM pending_subject
               WHERE kind = 'assessment'
               ORDER BY enqueued_at, subject`,
            )
            .toArray()
            .map(({ subject }) => subject),
        ).toEqual(["later.invalid", "broken domain"]);
        await expect(state.storage.getAlarm()).resolves.not.toBeNull();
        state.storage.sql.exec("DELETE FROM schedule");
        state.storage.sql.exec("DELETE FROM pending_subject");
        await state.storage.deleteAlarm();
      }),
    ).resolves.toBeUndefined();
  });

  it("refreshes assessment and posture rules from their own evidence inside the daily interval", async () => {
    const db = required(env.DB);
    const tenantId = "combined-rules";
    const domain = "combined.invalid";
    const previous = new Date(Date.now() - 60_000).toISOString();
    await db
      .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, 'Combined', ?)")
      .bind(tenantId, previous)
      .run();
    await createD1MonitoredDomainStore(db).insert(
      tenantId,
      domain,
      "central",
      "f".repeat(48),
      previous,
    );
    await db.batch([
      db
        .prepare(`INSERT INTO alert_channel (tenant_id, channel_id, kind, enabled, target, created_at)
        VALUES (?, 'combined', 'email', 1, 'alerts@example.invalid', ?)`)
        .bind(tenantId, previous),
      db
        .prepare(`UPDATE alert_rule SET is_enabled=1, config_json=json_set(config_json,'$.channelIds',json_array('combined'))
        WHERE tenant_id=? AND rule_type IN ('dkim-selector-health','mx-tls-expiry','spf-budget-exhausted','bimi-expiry','lookalike')`)
        .bind(tenantId),
      db
        .prepare(`INSERT INTO alert_rule_evaluation (tenant_id,alert_rule_id,scope_kind,domain,last_evaluated_at)
        SELECT tenant_id,id,'domain',subject_domain,? FROM alert_rule WHERE tenant_id=? AND is_enabled=1`)
        .bind(previous, tenantId),
    ]);
    const refreshed = async () =>
      (
        await db
          .prepare(`SELECT rule_type FROM alert_rule r JOIN alert_rule_evaluation e
      ON r.tenant_id=e.tenant_id AND r.id=e.alert_rule_id
      WHERE r.tenant_id=? AND e.last_evaluated_at>? ORDER BY rule_type`)
          .bind(tenantId, previous)
          .all<{ rule_type: string }>()
      ).results.map((row) => row.rule_type);
    await runInDurableObject(coordinator(tenantId), async (instance, state) => {
      const worker = instance as TenantCoordinator;
      const setAlarm = holdPlatformAlarm(state);
      await worker.scheduleNextRun("alert-evaluation", Date.now(), "assessment");
      await worker.alarm();
      const assessmentRules = [
        "bimi-expiry",
        "dkim-selector-health",
        "mx-tls-expiry",
        "spf-budget-exhausted",
      ];
      expect(await refreshed()).toEqual(assessmentRules);
      await worker.scheduleNextRun("alert-evaluation", Date.now(), "lookalike");
      await worker.alarm();
      expect(await refreshed()).toEqual([...assessmentRules, "lookalike"].sort());
      setAlarm.mockRestore();
      await state.storage.deleteAlarm();
    });
  });

  it("wakes alerts only after the last scheduled assessment finishes", async () => {
    const stub = coordinator("default");
    const fetchSpy = mockEmptyDnsResponses();
    try {
      await runInDurableObject(stub, async (instance, state) => {
        const worker = instance as TenantCoordinator;
        const setAlarm = holdPlatformAlarm(state);
        await worker.enqueueSubject("assessment", "first.invalid", "scheduled");
        await worker.enqueueSubject("assessment", "second.invalid", "scheduled");
        expect(
          state.storage.sql.exec("SELECT * FROM alert_trigger WHERE source='assessment'").toArray(),
        ).toEqual([]);
        await worker.scheduleNextRun("alert-evaluation", Date.now(), "assessment");
        expect((await worker.getRunState("alert-evaluation")).status).toBe("idle");
        await worker.alarm();
        expect((await worker.getRunState("alert-evaluation")).status).toBe("idle");
        await worker.alarm();
        expect((await worker.getRunState("alert-evaluation")).status).toBe("scheduled");
        setAlarm.mockRestore();
        state.storage.sql.exec("DELETE FROM schedule");
        await state.storage.deleteAlarm();
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });
  it("moves a failing subject behind later work and stops it after a bounded number of attempts", async () => {
    const stub = coordinator("default");
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const fetchSpy = mockEmptyDnsResponses();
    let setAlarm: ReturnType<typeof holdPlatformAlarm> | undefined;
    try {
      await runInDurableObject(stub, (_instance, state) => {
        const now = Date.now();
        // The failing subject was accepted long before the healthy one, as in a tenant whose
        // queue head has failed on every retry since it was first enqueued.
        state.storage.sql.exec(
          `INSERT INTO pending_subject (kind, subject, enqueued_at)
           VALUES ('assessment', 'not a domain', ?), ('assessment', 'later.invalid', ?)`,
          now - 86_400_000,
          now,
        );
        state.storage.sql.exec(
          "INSERT INTO schedule (kind, next_run_at) VALUES ('assessment', ?)",
          now - 1,
        );
        // A healthy run asks for an immediate continuation, which the passes below stand in for.
        setAlarm = holdPlatformAlarm(state);
      });

      for (let pass = 0; pass < 8; pass += 1) {
        const idle = await runInDurableObject(stub, async (instance, state) => {
          const pending = state.storage.sql
            .exec<{ count: number }>("SELECT COUNT(*) AS count FROM pending_subject")
            .one().count;
          const scheduled = state.storage.sql
            .exec<{ count: number }>("SELECT COUNT(*) AS count FROM schedule")
            .one().count;
          if (pending === 0 && scheduled === 0) return true;
          // Each pass stands in for the retry alarm firing once its backoff has elapsed.
          state.storage.sql.exec("UPDATE schedule SET next_run_at = ?", Date.now() - 1);
          await (instance as TenantCoordinator).alarm();
          return false;
        });
        if (idle) break;
      }

      const runs = await required(env.DB)
        .prepare(
          `SELECT domain, outcome, error_code FROM assessment_run
           WHERE tenant_id = ? ORDER BY id`,
        )
        .bind("default")
        .all<{ domain: string; outcome: string; error_code: string | null }>();
      const healthy = runs.results.filter((run) => run.domain === "later.invalid");
      const failing = runs.results.filter((run) => run.domain === "not a domain");
      expect(healthy).toHaveLength(1);
      expect(["complete", "partial"]).toContain(healthy[0]?.outcome);
      expect(failing).toHaveLength(3);
      expect(failing.every((run) => run.outcome === "failed")).toBe(true);
      // The healthy subject ran straight after the first failure, not after the retry budget.
      expect(runs.results.map((run) => run.domain).slice(0, 2)).toEqual([
        "not a domain",
        "later.invalid",
      ]);

      await runInDurableObject(stub, (_instance, state) => {
        expect(state.storage.sql.exec("SELECT subject FROM pending_subject").toArray()).toEqual([]);
        expect(state.storage.sql.exec("SELECT kind FROM schedule").toArray()).toEqual([]);
      });

      const logged = errorLog.mock.calls
        .map(([line]) => (typeof line === "string" ? line : ""))
        .filter((line) => line.startsWith("{"))
        .map((line): unknown => JSON.parse(line))
        .filter(isRecord);
      const failures = logged.filter((line) => line.event === "coordinator-handler-failed");
      expect(failures).toHaveLength(3);
      for (const failure of failures) {
        expect(failure).toMatchObject({
          level: "error",
          worker: "processor",
          kind: "assessment",
          tenantId: "default",
        });
        expect(typeof failure.errorName).toBe("string");
        expect(typeof failure.errorMessage).toBe("string");
        expect(String(failure.errorMessage).length).toBeGreaterThan(0);
        expect(String(failure.errorMessage).length).toBeLessThanOrEqual(240);
        expect(typeof failure.elapsedMs).toBe("number");
      }
      expect(logged.filter((line) => line.event === "coordinator-subject-discarded")).toEqual([
        expect.objectContaining({ kind: "assessment", tenantId: "default", attempts: 3 }),
      ]);
    } finally {
      fetchSpy.mockRestore();
      errorLog.mockRestore();
      await runInDurableObject(stub, async (_instance, state) => {
        setAlarm?.mockRestore();
        state.storage.sql.exec("DELETE FROM schedule");
        state.storage.sql.exec("DELETE FROM pending_subject");
        await state.storage.deleteAlarm();
      });
    }
  }, 20_000);

  it("runs a queued subject once the lease of an interrupted run has expired", async () => {
    const stub = coordinator("default");
    const fetchSpy = mockEmptyDnsResponses();
    try {
      await runInDurableObject(stub, async (instance, state) => {
        const worker = instance as TenantCoordinator;
        const setAlarm = holdPlatformAlarm(state);
        try {
          // A restart in the middle of a run leaves its lease behind with nobody to release it.
          const abandoned = await worker.acquireLease("assessment", 60_000);
          await worker.enqueueSubject("assessment", "waiting.invalid");
          await worker.alarm();
          await expect(worker.getRunState("assessment")).resolves.toMatchObject({
            nextRunAt: abandoned.expiresAt,
          });
          expect(setAlarm).toHaveBeenLastCalledWith(abandoned.expiresAt);

          const past = Date.now() - 1;
          state.storage.sql.exec("UPDATE lease SET expires_at = ?", past);
          state.storage.sql.exec("UPDATE schedule SET next_run_at = ?", past);
          await worker.alarm();
        } finally {
          setAlarm.mockRestore();
          await state.storage.deleteAlarm();
        }
      });
      const runs = await required(env.DB)
        .prepare("SELECT domain FROM assessment_run WHERE tenant_id = ?")
        .bind("default")
        .all<{ domain: string }>();
      expect(runs.results).toEqual([{ domain: "waiting.invalid" }]);
    } finally {
      fetchSpy.mockRestore();
      await resetCoordinator("default");
    }
  });

  it("runs an interrupted subject again after a restart, without a new enqueue", async () => {
    try {
      await enqueueWithAlarmHeld("interrupted.invalid");
      expect(await restartDuringRun()).toBe(true);

      // The restart left a live lease behind, so the subject waits until that expires.
      await runInDurableObject(coordinator("default"), async (instance, state) => {
        const setAlarm = holdPlatformAlarm(state);
        const worker = instance as TenantCoordinator;
        const { leaseExpiresAt } = await worker.getRunState("assessment");
        expect(leaseExpiresAt).toBeGreaterThan(Date.now());
        await worker.alarm();
        expect(setAlarm).toHaveBeenLastCalledWith(leaseExpiresAt);
        setAlarm.mockRestore();
      });
      expect(await assessmentRuns()).toEqual([]);

      await expireLease(coordinator("default"), "assessment");
      await runDueWork();
      const runs = await assessmentRuns();
      expect(runs.map((run) => run.domain)).toEqual(["interrupted.invalid", "interrupted.invalid"]);
      expect(runs[0]).toMatchObject({ outcome: "failed", error_code: "run-interrupted" });
      expect(["complete", "partial"]).toContain(runs[1]?.outcome);

      await expireLease(coordinator("default"), "assessment");
      await runDueWork();
      expect(await assessmentRuns()).toHaveLength(2);
    } finally {
      await resetCoordinator("default");
    }
  }, 20_000);

  it("stops a subject whose every run is cut short by a restart", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await enqueueWithAlarmHeld("crashing.invalid");
      let starts = 0;
      for (let pass = 0; pass < 6; pass += 1) {
        if (await restartDuringRun()) starts += 1;
        await expireLease(coordinator("default"), "assessment");
      }
      expect(starts).toBe(3);
      expect(await assessmentRuns()).toEqual(
        Array.from({ length: 3 }, () => ({
          domain: "crashing.invalid",
          outcome: "failed",
          error_code: "run-interrupted",
        })),
      );
      await runInDurableObject(coordinator("default"), async (instance) => {
        await expect(
          (instance as TenantCoordinator).getRunState("assessment"),
        ).resolves.toMatchObject({ status: "idle", nextRunAt: null, cursor: null });
      });
    } finally {
      errorLog.mockRestore();
      await resetCoordinator("default");
    }
  }, 30_000);

  it("puts an interrupted subject back in the queue when the alarm is poisoned", async () => {
    try {
      await enqueueWithAlarmHeld("poisoned.invalid");
      await restartDuringRun();
      await expireLease(coordinator("default"), "assessment");
      await runInDurableObject(coordinator("default"), async (instance, state) => {
        await (instance as TenantCoordinator).alarm({
          retryCount: 5,
          isRetry: true,
          scheduledTime: Date.now(),
        });
        // Nothing wakes a poisoned kind before the next enqueue.
        await expect(state.storage.getAlarm()).resolves.toBeNull();
      });
      await expect(
        coordinator("default").enqueueSubject("assessment", "poisoned.invalid"),
      ).resolves.toMatchObject({ enqueued: false, state: "already-queued" });
    } finally {
      await resetCoordinator("default");
    }
  }, 20_000);

  it("does not repeat a run that a restart cut short after its result was saved", async () => {
    try {
      await enqueueWithAlarmHeld("saved.invalid");
      await restartDuringRun(async () => {
        const now = new Date().toISOString();
        await required(env.DB)
          .prepare(
            `INSERT INTO assessment_run
               (tenant_id, domain, started_at, finished_at, kind, outcome)
             VALUES ('default', 'saved.invalid', ?, ?, 'assessment', 'complete')`,
          )
          .bind(now, now)
          .run();
      });
      await expireLease(coordinator("default"), "assessment");
      await runDueWork();
      expect(await assessmentRuns()).toEqual([
        { domain: "saved.invalid", outcome: "complete", error_code: null },
      ]);
      await expect(coordinator("default").getRunState("assessment")).resolves.toMatchObject({
        status: "idle",
        lastOutcome: "complete",
        cursor: null,
      });
    } finally {
      await resetCoordinator("default");
    }
  }, 20_000);

  it("resumes an interrupted alert evaluation after its lease expires without a new wake", async () => {
    const tenantId = `alert-resume-${crypto.randomUUID()}`;
    await seedAlertEvaluationFixture(tenantId, [
      { ruleType: "spf-budget-exhausted", channelIds: ["ch-1"] },
    ]);
    try {
      await scheduleAlertEvaluationWithAlarmHeld(tenantId);
      const started = await restartDuringAlertEvaluation(tenantId, () => {
        return new Promise<Response>(() => undefined);
      });
      expect(started).toBe(true);

      // The restart left a live lease behind, so the evaluation waits until that expires.
      await runInDurableObject(coordinator(tenantId), async (instance, state) => {
        const setAlarm = holdPlatformAlarm(state);
        const worker = instance as TenantCoordinator;
        const { leaseExpiresAt } = await worker.getRunState("alert-evaluation");
        expect(leaseExpiresAt).toBeGreaterThan(Date.now());
        await worker.alarm();
        expect(setAlarm).toHaveBeenLastCalledWith(leaseExpiresAt);
        setAlarm.mockRestore();
      });
      expect(await alertEvents(tenantId)).toEqual([
        { event_type: "spf-budget-exhausted", delivery_state: "pending" },
      ]);

      await expireLease(coordinator(tenantId), "alert-evaluation");
      const deliveredUrls = await runAlertEvaluationAlarm(tenantId);
      expect(deliveredUrls).toEqual(["https://hooks.example.com/ch-1"]);
      expect(await alertEvents(tenantId)).toEqual([
        { event_type: "spf-budget-exhausted", delivery_state: "delivered" },
      ]);
      expect(await coordinatorFailures(tenantId, "alert-evaluation")).toEqual([
        { error_code: "run-interrupted" },
      ]);
      await expect(coordinator(tenantId).getRunState("alert-evaluation")).resolves.toMatchObject({
        status: "idle",
        lastOutcome: "complete",
        lastErrorCode: null,
        nextRunAt: null,
      });

      // A further alarm after completion does nothing.
      await expireLease(coordinator(tenantId), "alert-evaluation");
      expect(await runAlertEvaluationAlarm(tenantId)).toEqual([]);
    } finally {
      await resetCoordinator(tenantId);
    }
  }, 20_000);

  it("does not resend a rule notification already sent before a restart", async () => {
    const tenantId = `alert-dedupe-rule-${crypto.randomUUID()}`;
    await seedAlertEvaluationFixture(tenantId, [
      {
        ruleType: "spf-budget-exhausted",
        channelIds: ["ch-1"],
        dedupeWindowSeconds: 0,
        evaluationIntervalSeconds: 0,
      },
      {
        ruleType: "mx-tls-expiry",
        channelIds: ["ch-2"],
        dedupeWindowSeconds: 0,
        evaluationIntervalSeconds: 0,
      },
    ]);
    const deliveredBeforeRestart: string[] = [];
    let secondUrl: string | undefined;
    try {
      await scheduleAlertEvaluationWithAlarmHeld(tenantId);
      const started = await restartDuringAlertEvaluation(
        tenantId,
        (url) => {
          if (deliveredBeforeRestart.length === 0) {
            deliveredBeforeRestart.push(url);
            return Promise.resolve(new Response(null, { status: 204 }));
          }
          secondUrl = url;
          return new Promise<Response>(() => undefined);
        },
        () => secondUrl !== undefined,
      );
      expect(started).toBe(true);
      expect(deliveredBeforeRestart).toHaveLength(1);
      expect(secondUrl).toBeDefined();

      await expireLease(coordinator(tenantId), "alert-evaluation");
      const deliveredAfterRestart = await runAlertEvaluationAlarm(tenantId);
      expect(deliveredAfterRestart).toEqual([secondUrl]);
      const events = await alertEvents(tenantId);
      expect(events).toHaveLength(2);
      expect(events).toEqual(
        expect.arrayContaining([
          { event_type: "spf-budget-exhausted", delivery_state: "delivered" },
          { event_type: "mx-tls-expiry", delivery_state: "delivered" },
        ]),
      );
    } finally {
      await resetCoordinator(tenantId);
    }
  }, 20_000);

  it("does not resend a delivered channel when a restart interrupts a later channel", async () => {
    const tenantId = `alert-dedupe-channel-${crypto.randomUUID()}`;
    await seedAlertEvaluationFixture(tenantId, [
      {
        ruleType: "spf-budget-exhausted",
        channelIds: ["ch-1", "ch-2"],
        dedupeWindowSeconds: 0,
        evaluationIntervalSeconds: 0,
      },
    ]);
    const deliveredBeforeRestart: string[] = [];
    let hung = false;
    try {
      await scheduleAlertEvaluationWithAlarmHeld(tenantId);
      const started = await restartDuringAlertEvaluation(
        tenantId,
        (url) => {
          if (url.endsWith("/ch-1")) {
            deliveredBeforeRestart.push(url);
            return Promise.resolve(new Response(null, { status: 204 }));
          }
          hung = true;
          return new Promise<Response>(() => undefined);
        },
        () => hung,
      );
      expect(started).toBe(true);
      expect(deliveredBeforeRestart).toEqual(["https://hooks.example.com/ch-1"]);

      await expireLease(coordinator(tenantId), "alert-evaluation");
      const deliveredAfterRestart = await runAlertEvaluationAlarm(tenantId);
      expect(deliveredAfterRestart).toEqual(["https://hooks.example.com/ch-2"]);
      expect(await alertEvents(tenantId)).toEqual([
        { event_type: "spf-budget-exhausted", delivery_state: "delivered" },
      ]);
    } finally {
      await resetCoordinator(tenantId);
    }
  }, 20_000);

  it("does not resend a notification delivered before a restart interrupted attempt persistence", async () => {
    const tenantId = `alert-dedupe-receipt-${crypto.randomUUID()}`;
    await seedAlertEvaluationFixture(tenantId, [
      {
        ruleType: "spf-budget-exhausted",
        channelIds: ["ch-1"],
        dedupeWindowSeconds: 0,
        evaluationIntervalSeconds: 0,
      },
    ]);
    const database = required(env.DB);
    const attemptStatements = new WeakSet<object>();
    const wrappedDb = new Proxy(database, {
      get(target, prop) {
        if (prop === "prepare") {
          return (sql: string) => {
            const stmt = target.prepare(sql);
            if (!sql.includes("INSERT INTO alert_delivery_attempt")) return stmt;
            return new Proxy(stmt, {
              get(stmtTarget, stmtProp) {
                if (stmtProp === "bind") {
                  return (...params: unknown[]) => {
                    const bound = stmtTarget.bind(...params);
                    attemptStatements.add(bound);
                    return bound;
                  };
                }
                const val = Reflect.get(stmtTarget, stmtProp);
                return typeof val === "function" ? val.bind(stmtTarget) : val;
              },
            });
          };
        }
        if (prop === "batch") {
          return (statements: D1PreparedStatement[]) => {
            if (statements.some((stmt) => attemptStatements.has(stmt))) {
              return Promise.reject(new Error("simulated interruption before attempt persisted"));
            }
            return target.batch(statements);
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const deliveredUrls: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      deliveredUrls.push(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      return Promise.resolve(new Response(null, { status: 204 }));
    });
    try {
      await runInDurableObject(coordinator(tenantId), async (_instance, state) => {
        const handlerEnv = {
          DB: wrappedDb,
          CACHE: required(env.CACHE),
          REFERENCE_DATA: required(env.REFERENCE_DATA),
          DNS_RESOLVER_PRIMARY: required(env.DNS_RESOLVER_PRIMARY),
          DNS_RESOLVER_SECONDARY: required(env.DNS_RESOLVER_SECONDARY),
          REPORTING_DOMAIN: required(env.REPORTING_DOMAIN),
          EMAIL: required(env.EMAIL),
          TENANT_COORDINATOR: required(
            env.TENANT_COORDINATOR,
          ) as DurableObjectNamespace<TenantCoordinator>,
          APPLICATION_BASE_URL: "https://app.example.invalid",
          ALERT_CHANNEL_APPROVED_HOSTS_STORE: required(env.ALERT_CHANNEL_APPROVED_HOSTS_STORE),
          WEBHOOK_SIGNING_SECRET_STORE: required(env.WEBHOOK_SIGNING_SECRET_STORE),
        };
        const firstRegistry = createLeaseKindHandlerRegistry(handlerEnv, state.storage);
        await expect(
          firstRegistry["alert-evaluation"].runChunk({
            tenantId,
            leaseId: "lease-1",
            cursor: null,
            deadlineAt: Date.now() + 15_000,
          }),
        ).rejects.toThrow("simulated interruption before attempt persisted");

        expect(deliveredUrls).toEqual(["https://hooks.example.com/ch-1"]);

        const retryRegistry = createLeaseKindHandlerRegistry(
          { ...handlerEnv, DB: database },
          state.storage,
        );
        const outcome = await retryRegistry["alert-evaluation"].runChunk({
          tenantId,
          leaseId: "lease-2",
          cursor: null,
          deadlineAt: Date.now() + 15_000,
        });
        expect(outcome.outcome).toBe("complete");
        // Delivery must not repeat on retry.
        expect(deliveredUrls).toEqual(["https://hooks.example.com/ch-1"]);
      });
      expect(await alertEvents(tenantId)).toEqual([
        { event_type: "spf-budget-exhausted", delivery_state: "delivered" },
      ]);
    } finally {
      fetchSpy.mockRestore();
      await resetCoordinator(tenantId);
    }
  }, 20_000);

  it("stops an alert evaluation whose every run is cut short by a restart", async () => {
    const tenantId = `alert-limit-${crypto.randomUUID()}`;
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await seedAlertEvaluationFixture(tenantId, [
      { ruleType: "spf-budget-exhausted", channelIds: ["ch-1"] },
    ]);
    try {
      await scheduleAlertEvaluationWithAlarmHeld(tenantId);
      let starts = 0;
      for (let pass = 0; pass < 6; pass += 1) {
        if (
          await restartDuringAlertEvaluation(tenantId, () => new Promise<Response>(() => undefined))
        ) {
          starts += 1;
        }
        await expireLease(coordinator(tenantId), "alert-evaluation");
      }
      expect(starts).toBe(3);
      expect(await coordinatorFailures(tenantId, "alert-evaluation")).toEqual(
        Array.from({ length: 3 }, () => ({ error_code: "run-interrupted" })),
      );
      await runInDurableObject(coordinator(tenantId), async (instance, state) => {
        await expect(
          (instance as TenantCoordinator).getRunState("alert-evaluation"),
        ).resolves.toMatchObject({
          status: "idle",
          nextRunAt: null,
          lastOutcome: "failed",
          lastErrorCode: "run-interrupted",
          cursor: null,
        });
        await expect(state.storage.getAlarm()).resolves.toBeNull();
      });

      // A later wake starts a fresh budget and completes.
      await scheduleAlertEvaluationWithAlarmHeld(tenantId);
      expect(await runAlertEvaluationAlarm(tenantId)).toEqual(["https://hooks.example.com/ch-1"]);
    } finally {
      errorLog.mockRestore();
      await resetCoordinator(tenantId);
    }
  }, 30_000);

  it("clears an interrupted alert evaluation when the alarm is poisoned", async () => {
    const tenantId = `alert-poison-${crypto.randomUUID()}`;
    await seedAlertEvaluationFixture(tenantId, [
      { ruleType: "spf-budget-exhausted", channelIds: ["ch-1"] },
    ]);
    try {
      await scheduleAlertEvaluationWithAlarmHeld(tenantId);
      expect(
        await restartDuringAlertEvaluation(tenantId, () => new Promise<Response>(() => undefined)),
      ).toBe(true);
      await expireLease(coordinator(tenantId), "alert-evaluation");
      await runInDurableObject(coordinator(tenantId), async (instance, state) => {
        await (instance as TenantCoordinator).alarm({
          retryCount: 5,
          isRetry: true,
          scheduledTime: Date.now(),
        });
        await expect(state.storage.getAlarm()).resolves.toBeNull();
        await expect(
          (instance as TenantCoordinator).getRunState("alert-evaluation"),
        ).resolves.toMatchObject({
          status: "idle",
          lastOutcome: "failed",
          lastErrorCode: "poison-alarm",
        });
      });
    } finally {
      await resetCoordinator(tenantId);
    }
  }, 20_000);

  it("bounds a logged handler error message and redacts mailbox addresses", () => {
    const message = boundedErrorMessage(
      new Error(`lookup failed for mailto:someone@example.invalid ${"x".repeat(400)}`),
    );
    expect(message).not.toContain("someone@example.invalid");
    expect(message).toContain("[address]");
    expect(message.length).toBeLessThanOrEqual(240);
    expect(boundedErrorMessage("not an error")).toBe("non-error value thrown");
  });

  it("enqueues each pending subject idempotently", async () => {
    const stub = coordinator("enqueue-idempotence");
    await runInDurableObject(stub, async (instance, state) => {
      const coordinatorInstance = instance as TenantCoordinator;
      const firstResult = await coordinatorInstance.enqueueSubject("assessment", "example.invalid");
      const duplicateResult = await coordinatorInstance.enqueueSubject(
        "assessment",
        "example.invalid",
      );
      expect(firstResult).toMatchObject({ enqueued: true, state: "queued" });
      expect(duplicateResult).toEqual({
        enqueued: false,
        state: "already-queued",
        scheduledFor: firstResult.scheduledFor,
      });
      const count = state.storage.sql
        .exec<{ count: number }>(
          `SELECT COUNT(*) AS count FROM pending_subject
             WHERE kind = 'assessment' AND subject = 'example.invalid'`,
        )
        .one().count;
      expect(count).toBe(1);
      state.storage.sql.exec("DELETE FROM schedule");
      state.storage.sql.exec("DELETE FROM pending_subject");
      await state.storage.deleteAlarm();
    });
  });
});

describe("assessment API coordination round trip", () => {
  it("returns 202 without assessing inline and later lists the alarm-produced run", async () => {
    const issuer = "https://example-team.cloudflareaccess.com";
    const audience = "a".repeat(32);
    const verifyToken = vi.fn(() =>
      Promise.resolve({
        aud: audience,
        iss: issuer,
        exp: Math.floor(Date.now() / 1_000) + 60,
        sub: "user-1",
        email: "user@example.invalid",
      }),
    );
    const namespace = required(env.TENANT_COORDINATOR) as DurableObjectNamespace<TenantCoordinator>;
    const appEnv = {
      ACCESS_TEAM_DOMAIN: issuer,
      ACCESS_POLICY_AUD: audience,
      DEFAULT_TENANT_ID: "default",
      DB: required(env.DB),
      TENANT_COORDINATOR: namespace,
      AUTHENTICATED_API_RATE_LIMITER: {
        getByName: () => ({
          admit: () => Promise.resolve({ admitted: true, retryAfterSeconds: 0 }),
        }),
      },
    };

    const fetchSpy = mockEmptyDnsResponses();
    try {
      await runInDurableObject(namespace.getByName("default"), (_instance, state) => {
        state.storage.sql.exec("INSERT INTO alert_trigger VALUES ('assessment', 1)");
      });
      const post = await handleAppRequest(
        new Request("https://dashboard.example.invalid/api/v1/assessments", {
          method: "POST",
          headers: {
            "cf-access-jwt-assertion": "verified-by-test-double",
            "content-type": "application/json",
          },
          body: JSON.stringify({ policyDomain: "example.invalid" }),
        }),
        appEnv,
        { verifyToken },
      );

      expect(post.status).toBe(202);
      await expect(post.json()).resolves.toEqual({
        apiVersion: "v1",
        status: "ok",
        data: { policyDomain: "example.invalid", status: "queued" },
      });

      const stub = namespace.getByName("default");
      // The due alarm may already have consumed the queue by the time 202 is observed.
      // Run it first when still scheduled, then observe its durable result in either case.
      await runDurableObjectAlarm(stub);
      await vi.waitFor(
        async () => {
          const completed = await required(env.DB)
            .prepare(
              "SELECT COUNT(*) AS count FROM assessment_run WHERE tenant_id = ? AND domain = ?",
            )
            .bind("default", "example.invalid")
            .first<{ count: number }>();
          expect(completed?.count).toBe(1);
          const triggeredAt = await runInDurableObject(
            stub,
            (_instance, state) =>
              state.storage.sql
                .exec<{ triggered_at: number | null }>(
                  "SELECT triggered_at FROM alert_trigger WHERE source='assessment'",
                )
                .one().triggered_at,
          );
          expect(triggeredAt).toBeGreaterThan(1);
        },
        { timeout: 5_000, interval: 20 },
      );
    } finally {
      fetchSpy.mockRestore();
    }

    const get = await handleAppRequest(
      new Request(
        "https://dashboard.example.invalid/api/v1/assessments?policyDomain=example.invalid",
        { headers: { "cf-access-jwt-assertion": "verified-by-test-double" } },
      ),
      appEnv,
      { verifyToken },
    );
    expect(get.status).toBe(200);
    const body: unknown = await get.json();
    expect(body).toMatchObject({
      apiVersion: "v1",
      status: "ok",
      data: {
        assessments: [
          {
            policyDomain: "example.invalid",
          },
        ],
      },
    });
    if (
      !isRecord(body) ||
      !isRecord(body.data) ||
      !Array.isArray(body.data.assessments) ||
      !isRecord(body.data.assessments[0])
    ) {
      throw new Error("Assessment list response has an invalid shape.");
    }
    expect(["complete", "partial"]).toContain(body.data.assessments[0].outcome);
    expect(verifyToken).toHaveBeenCalledTimes(2);
  }, 20_000);

  it("wires the D1-backed lockdown drift evaluator and refreshes eligible lockdown domains during alerting", async () => {
    const database = required(env.DB);
    const tenantId = `lockdown-test-${crypto.randomUUID()}`;
    const nowIso = new Date().toISOString();
    await resetCoordinator(tenantId);
    await database.batch([
      database
        .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
        .bind(tenantId, "Lockdown drift test", nowIso),
      database
        .prepare(
          `INSERT INTO alert_channel (tenant_id, channel_id, kind, enabled, target, created_at)
           VALUES (?, 'ch-lockdown-1', 'email', 1, 'alerts@example.invalid', ?)`,
        )
        .bind(tenantId, nowIso),
      database
        .prepare(
          `INSERT INTO monitored_domain
             (tenant_id, domain, added_at, ingest_mode, report_token, is_active, intentionally_non_sending)
           VALUES (?, 'parked.invalid', ?, 'central', 'cccccccccccccccccccccccccccccccccccccccccccccccc', 1, 1)`,
        )
        .bind(tenantId, nowIso),
      database
        .prepare(
          `INSERT INTO alert_rule
             (tenant_id, rule_type, subject_domain, config_json, is_enabled, created_at, updated_at)
           VALUES (?, 'lockdown-drift', 'parked.invalid', ?, 1, ?, ?)`,
        )
        .bind(
          tenantId,
          JSON.stringify({
            configVersion: 1,
            delivery: "digest",
            scope: ["parked.invalid"],
            channelIds: ["ch-lockdown-1"],
            threshold: 1,
            evaluationIntervalSeconds: 3_600,
            dedupeWindowSeconds: 86_400,
            baselineWindowDays: null,
            comparisonWindowDays: null,
            suppressions: [],
            parameters: { severity: "warn" },
          }),
          nowIso,
          nowIso,
        ),
    ]);

    const dns = mockEmptyDnsResponses();
    try {
      const registry = createLeaseKindHandlerRegistry({
        DB: database,
        CACHE: required(env.CACHE),
        REFERENCE_DATA: required(env.REFERENCE_DATA),
        DNS_RESOLVER_PRIMARY: required(env.DNS_RESOLVER_PRIMARY),
        DNS_RESOLVER_SECONDARY: required(env.DNS_RESOLVER_SECONDARY),
        REPORTING_DOMAIN: required(env.REPORTING_DOMAIN),
        EMAIL: required(env.EMAIL),
        TENANT_COORDINATOR: required(
          env.TENANT_COORDINATOR,
        ) as DurableObjectNamespace<TenantCoordinator>,
        APPLICATION_BASE_URL: "https://app.example.invalid",
        ALERT_CHANNEL_APPROVED_HOSTS_STORE: required(env.ALERT_CHANNEL_APPROVED_HOSTS_STORE),
        WEBHOOK_SIGNING_SECRET_STORE: required(env.WEBHOOK_SIGNING_SECRET_STORE),
      });

      const outcome = await registry["alert-evaluation"].runChunk({
        tenantId,
        leaseId: "lease-lockdown-1",
        cursor: null,
        deadlineAt: Date.now() + 15_000,
      });
      const state = await database
        .prepare(
          "SELECT status FROM lockdown_state WHERE tenant_id = ? AND policy_domain = 'parked.invalid'",
        )
        .bind(tenantId)
        .first<{ status: string }>();
      expect(state?.status).toBe("record-drift");

      const events = await database
        .prepare("SELECT event_type FROM alert_event WHERE tenant_id = ?")
        .bind(tenantId)
        .all<{ event_type: string }>();
      expect(events.results.map((row) => row.event_type)).toContain("lockdown-record-drift");
      expect(outcome.outcome).toBe("complete");
    } finally {
      dns.mockRestore();
      await resetCoordinator(tenantId);
    }
  });
});

function coordinator(name: string) {
  const namespace = required(env.TENANT_COORDINATOR) as DurableObjectNamespace<TenantCoordinator>;
  return namespace.getByName(name);
}

async function resetCoordinator(name: string): Promise<void> {
  await runInDurableObject(coordinator(name), async (_instance, state) => {
    const tables = state.storage.sql
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB '_cf_*'",
      )
      .toArray();
    for (const { name } of tables) state.storage.sql.exec(`DELETE FROM "${name}"`);
    await state.storage.deleteAlarm();
  });
}

/**
 * Stops the runtime from firing the object's alarm, so the test's own alarm() calls are the only
 * ones. The runtime never overlaps two alarm() runs of one object, but it does not count a call
 * made by hand: an alarm that is due would run beside it and take work from the queue.
 */
function holdPlatformAlarm(state: DurableObjectState) {
  return vi.spyOn(state.storage, "setAlarm").mockResolvedValue(undefined);
}

/** Queues a subject as the daily schedule does, and leaves it for the test's own alarm() call. */
async function enqueueWithAlarmHeld(subject: string): Promise<void> {
  await runInDurableObject(coordinator("default"), async (instance, state) => {
    const setAlarm = holdPlatformAlarm(state);
    await (instance as TenantCoordinator).enqueueSubject("assessment", subject, "scheduled");
    setAlarm.mockRestore();
  });
}

/**
 * Restarts the object while an alarm run waits for DNS, so the next instance finds exactly what a
 * real restart leaves in storage. Resolves to false when the alarm had nothing to run.
 */
async function restartDuringRun(beforeRestart?: () => Promise<void>): Promise<boolean> {
  let started = false;
  let settled = false;
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
    started = true;
    return new Promise<Response>(() => undefined);
  });
  try {
    const run = runInDurableObject(coordinator("default"), async (instance, state) => {
      holdPlatformAlarm(state);
      await (instance as TenantCoordinator).alarm();
    }).then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await vi.waitFor(() => expect(started || settled).toBe(true), { timeout: 10_000 });
    await beforeRestart?.();
    await abortAllDurableObjects();
    await run;
    return started;
  } finally {
    fetchSpy.mockRestore();
  }
}

/** Runs one alarm with DNS answering. */
async function runDueWork(): Promise<void> {
  const fetchSpy = mockEmptyDnsResponses();
  try {
    await runInDurableObject(coordinator("default"), async (instance, state) => {
      const setAlarm = holdPlatformAlarm(state);
      await (instance as TenantCoordinator).alarm();
      setAlarm.mockRestore();
    });
  } finally {
    fetchSpy.mockRestore();
  }
}

async function assessmentRuns() {
  const runs = await required(env.DB)
    .prepare(
      "SELECT domain, outcome, error_code FROM assessment_run WHERE tenant_id = ? ORDER BY id",
    )
    .bind("default")
    .all<{ domain: string; outcome: string; error_code: string | null }>();
  return runs.results;
}

async function seedAlertEvaluationFixture(
  tenantId: string,
  rules: readonly {
    readonly ruleType: "spf-budget-exhausted" | "mx-tls-expiry";
    readonly channelIds: readonly string[];
    readonly dedupeWindowSeconds?: number;
    readonly evaluationIntervalSeconds?: number;
  }[],
): Promise<void> {
  const database = required(env.DB);
  const nowIso = new Date().toISOString();
  const soonIso = new Date(Date.now() + 3 * 86_400_000).toISOString();
  await resetCoordinator(tenantId);
  await database
    .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
    .bind(tenantId, "Alert restart test", nowIso)
    .run();
  const reportToken = `${crypto.randomUUID().replaceAll("-", "")}${"0".repeat(16)}`.slice(0, 48);
  await createD1MonitoredDomainStore(database).insert(
    tenantId,
    "alert.invalid",
    "central",
    reportToken,
    nowIso,
  );
  const uniqueChannels = [...new Set(rules.flatMap((rule) => rule.channelIds))];
  const statements: D1PreparedStatement[] = uniqueChannels.map((channelId) =>
    database
      .prepare(
        `INSERT INTO alert_channel (tenant_id, channel_id, kind, enabled, target, created_at)
         VALUES (?, ?, 'webhook', 1, ?, ?)`,
      )
      .bind(tenantId, channelId, `https://hooks.example.com/${channelId}`, nowIso),
  );
  statements.push(
    database
      .prepare(
        `INSERT INTO assessment_run
           (tenant_id, domain, started_at, finished_at, score, grade, kind, outcome, mx_expiries)
         VALUES (?, 'alert.invalid', ?, ?, 70, 'C', 'assessment', 'complete', ?)`,
      )
      .bind(tenantId, nowIso, nowIso, JSON.stringify({ "mx.alert.invalid": soonIso })),
    database
      .prepare(
        `INSERT INTO assessment_finding
           (tenant_id, assessment_run_id, check_id, status, severity, observed, expected, detail)
         SELECT ?, id, 'spf-lookup-count', 'fail', 'high', '11 lookup terms', '<= 10', 'Too many SPF lookups'
         FROM assessment_run WHERE tenant_id = ? ORDER BY id DESC LIMIT 1`,
      )
      .bind(tenantId, tenantId),
  );
  for (const rule of rules) {
    statements.push(
      database
        .prepare(
          `UPDATE alert_rule
           SET is_enabled = 1,
               config_json = json_set(
                 json_set(
                   json_set(config_json, '$.channelIds', json(?)),
                   '$.dedupeWindowSeconds', ?
                 ),
                 '$.evaluationIntervalSeconds', ?
               )
           WHERE tenant_id = ? AND rule_type = ?`,
        )
        .bind(
          JSON.stringify(rule.channelIds),
          rule.dedupeWindowSeconds ?? 300,
          rule.evaluationIntervalSeconds ?? 3_600,
          tenantId,
          rule.ruleType,
        ),
    );
  }
  await database.batch(statements);
}

async function scheduleAlertEvaluationWithAlarmHeld(tenantId: string): Promise<void> {
  await runInDurableObject(coordinator(tenantId), async (instance, state) => {
    const setAlarm = holdPlatformAlarm(state);
    await (instance as TenantCoordinator).scheduleNextRun("alert-evaluation", Date.now());
    setAlarm.mockRestore();
  });
}

async function restartDuringAlertEvaluation(
  tenantId: string,
  onWebhookFetch: (url: string) => Promise<Response>,
  ready: () => boolean = () => true,
): Promise<boolean> {
  let started = false;
  let settled = false;
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const response = onWebhookFetch(url);
    if (ready()) started = true;
    return response;
  });
  try {
    const run = runInDurableObject(coordinator(tenantId), async (instance, state) => {
      holdPlatformAlarm(state);
      await (instance as TenantCoordinator).alarm();
    }).then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await vi.waitFor(() => expect(started || settled).toBe(true), { timeout: 10_000 });
    await abortAllDurableObjects();
    await run;
    return started;
  } finally {
    fetchSpy.mockRestore();
  }
}

async function runAlertEvaluationAlarm(tenantId: string): Promise<string[]> {
  const deliveredUrls: string[] = [];
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    deliveredUrls.push(url);
    return Promise.resolve(new Response(null, { status: 204 }));
  });
  try {
    await runInDurableObject(coordinator(tenantId), async (instance, state) => {
      const setAlarm = holdPlatformAlarm(state);
      await (instance as TenantCoordinator).alarm();
      setAlarm.mockRestore();
    });
  } finally {
    fetchSpy.mockRestore();
  }
  return deliveredUrls;
}

async function alertEvents(tenantId: string) {
  const rows = await required(env.DB)
    .prepare(
      `SELECT event_type, delivery_state FROM alert_event
       WHERE tenant_id = ? ORDER BY id`,
    )
    .bind(tenantId)
    .all<{ event_type: string; delivery_state: string | null }>();
  return rows.results;
}

async function coordinatorFailures(tenantId: string, kind: string) {
  const rows = await required(env.DB)
    .prepare(
      `SELECT error_code FROM coordinator_failure
       WHERE tenant_id = ? AND kind = ? ORDER BY id`,
    )
    .bind(tenantId, kind)
    .all<{ error_code: string }>();
  return rows.results;
}

async function expireLease(stub: ReturnType<typeof coordinator>, kind: string): Promise<void> {
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.sql.exec("UPDATE lease SET expires_at = 0 WHERE kind = ?", kind);
  });
}

async function seedAlarm(
  stub: ReturnType<typeof coordinator>,
  kind: string,
  subjects: readonly string[] = [],
): Promise<void> {
  await runInDurableObject(stub, async (_instance, state) => {
    const dueAt = Date.now() - 1;
    state.storage.sql.exec("INSERT INTO schedule (kind, next_run_at) VALUES (?, ?)", kind, dueAt);
    for (const subject of subjects) {
      state.storage.sql.exec(
        `INSERT INTO pending_subject (kind, subject, enqueued_at)
         VALUES (?, ?, ?)`,
        kind,
        subject,
        dueAt,
      );
    }
    await state.storage.setAlarm(Date.now() + 60_000);
  });
}

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Required test binding is missing.");
  return value;
}

function mockEmptyDnsResponses() {
  return vi.spyOn(globalThis, "fetch").mockImplementation(() =>
    Promise.resolve(
      new Response(JSON.stringify({ Status: 0, Answer: [] }), {
        headers: { "content-type": "application/dns-json" },
      }),
    ),
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

it.each([
  {
    key: "chat-deferred",
    outcome: "deferred" as const,
    statusCode: null,
    detail: "Slack notifications are rate limited; retry will be coordinated.",
  },
  {
    key: "http-429",
    outcome: "retryable-failure" as const,
    statusCode: 429,
    detail: "Too many requests",
  },
])(
  "keeps $key unconfirmed but reserved beyond the claim grace period",
  async ({ key, outcome, statusCode, detail }) => {
    const { AlertEventDispatcher } = await import("../../src/alerting/engine");
    const { createAlertRepository, createD1AlertDatabase } = await import(
      "../../src/alerting/repository"
    );
    const db = required(env.DB);
    const tenantId = "default";
    const ruleId = await db
      .prepare("SELECT id FROM alert_rule WHERE tenant_id=? ORDER BY id LIMIT 1")
      .bind(tenantId)
      .first<number>("id");
    if (!ruleId) throw new Error("Missing rule");
    await runInDurableObject(coordinator(tenantId), async (instance, state) => {
      const worker = instance as TenantCoordinator;
      const request = {
        tenantId,
        ruleId,
        ruleType: "burst",
        policyDomain: "example.invalid",
        eventType: "burst",
        eventKey: key,
        channelIds: ["slack-primary"],
        dedupeWindowSeconds: 300,
        delivery: "immediate",
        detail: null,
        severity: "warn",
      } as const;
      const dispatcher = new AlertEventDispatcher({
        coordinator: worker,
        store: createAlertRepository(createD1AlertDatabase(db)),
        now: () => new Date(),
        id: () => crypto.randomUUID(),
        delivery: {
          async deliver() {
            return { outcome, statusCode, detail };
          },
        },
      });
      const started = Date.now();
      expect((await dispatcher.dispatch(request)).state).toBe("pending");
      const retry = state.storage.sql
        .exec<{ next_run_at: number }>(
          "SELECT next_run_at FROM schedule WHERE kind='alert-evaluation'",
        )
        .one();
      expect(retry.next_run_at).toBeGreaterThanOrEqual(started + 61_000);
      const attempts = await db
        .prepare(
          "SELECT attempt_number, status_code FROM alert_delivery_attempt a JOIN alert_event e ON e.tenant_id=a.tenant_id AND e.id=a.event_id WHERE e.tenant_id=? AND e.event_key=?",
        )
        .bind(tenantId, key)
        .all();
      expect(attempts.results).toEqual(
        statusCode === null ? [] : [{ attempt_number: 1, status_code: 429 }],
      );
      const claim = state.storage.sql
        .exec<{ claim_token: string; confirmed_at: number | null }>(
          "SELECT claim_token,confirmed_at FROM event_claim WHERE event_key=?",
          key,
        )
        .one();
      expect(claim.confirmed_at).toBeNull();
      state.storage.sql.exec(
        "UPDATE event_claim SET claimed_at=? WHERE event_key=?",
        Date.now() - 61000,
        key,
      );
      expect((await dispatcher.dispatch(request)).state).toBe("suppressed");
      expect(
        await db
          .prepare("SELECT COUNT(*) AS n FROM alert_event WHERE tenant_id=? AND event_key=?")
          .bind(tenantId, key)
          .first("n"),
      ).toBe(1);
      expect(await worker.confirmEvent(key, claim.claim_token)).toBe(true);
      await state.storage.deleteAlarm();
    });
  },
);
