import type { DatabaseSync } from "node:sqlite";

import { describe, expect, it, vi } from "vitest";

import {
  createAlertChannelDelivery,
  createAlertChannelTargetStore,
  createAlertChannelTestDelivery,
} from "../../src/alerting/channels";
import { AlertEventDispatcher } from "../../src/alerting/engine";
import { AlertEvaluationEngine } from "../../src/alerting/evaluation";
import {
  type AlertDatabase,
  type AlertQuery,
  createAlertRepository,
} from "../../src/alerting/repository";
import { type AlertChannelTestDelivery, createAlertApiStore } from "../../src/api/alert-store";
import type { AlertApiStore } from "../../src/api/alerts";
import { routeApiV1Request } from "../../src/api/routes";
import { attachAccessAuthorization } from "../../src/security/roles";
import { migratedDatabase } from "../support/migrated-database";

const now = "2026-08-19T14:00:00.000Z";

describe("alert API store", () => {
  it("rejects an invalid channel-test attempt before issuing SQL", async () => {
    let batchCalls = 0;
    const attempts = createAlertRepository({
      all: () => Promise.reject(new Error("database must not be called")),
      first: () => Promise.reject(new Error("database must not be called")),
      batch: () => {
        batchCalls += 1;
        return Promise.reject(new Error("database must not be called"));
      },
    });

    await expect(
      attempts.appendAttempt("default", {
        attemptId: "invalid-time",
        eventId: null,
        digestId: null,
        channelId: "primary",
        attemptNumber: 1,
        at: "2026-08-19T14:00:00Z",
        outcome: "delivered",
        statusCode: 204,
        detail: null,
      }),
    ).rejects.toThrow("alert attempt is invalid");
    expect(batchCalls).toBe(0);
  });

  it("merges mutable rule fields while preserving frozen schedule state", async () => {
    const sqlite = migratedDatabase();
    try {
      addTenant(sqlite, "tenant-b");
      const ruleId = seededRuleId(sqlite);
      const foreignRuleId = addRule(sqlite, "tenant-b", "foreign-rule", {
        severity: "info",
      });
      const store = apiStore(sqlite);

      const updated = await store.updateRule("default", ruleId, {
        enabled: false,
        severity: "warn",
        delivery: "digest",
        scope: ["example.invalid"],
        channelIds: ["primary"],
        threshold: 12,
        parameters: { consecutiveRuns: 3 },
      });

      expect(updated).toMatchObject({
        ruleId,
        enabled: false,
        severity: "warn",
        config: {
          configVersion: 1,
          delivery: "digest",
          scope: ["example.invalid"],
          channelIds: ["primary"],
          threshold: 12,
          parameters: { severity: "warn", consecutiveRuns: 3 },
        },
      });
      expect(updated?.config.evaluationIntervalSeconds).toBe(3600);
      expect(updated?.config.dedupeWindowSeconds).toBe(86400);
      expect(updated?.config.suppressions).toEqual([]);
      expect(
        sqlite
          .prepare(
            `SELECT is_enabled, config_json, updated_at FROM alert_rule
             WHERE tenant_id = 'default' AND id = ?`,
          )
          .get(ruleId),
      ).toMatchObject({ is_enabled: 0, updated_at: now });

      await expect(
        store.updateRule("default", foreignRuleId, { enabled: false }),
      ).resolves.toBeNull();
      expect(
        sqlite
          .prepare(
            `SELECT is_enabled FROM alert_rule
             WHERE tenant_id = 'tenant-b' AND id = ?`,
          )
          .get(foreignRuleId),
      ).toEqual({ is_enabled: 1 });
    } finally {
      sqlite.close();
    }
  });

  it("uses saved alert timing windows when evaluating an existing rule", async () => {
    const sqlite = migratedDatabase();
    try {
      const ruleType = "synthetic-timing";
      const ruleId = addRule(sqlite, "default", ruleType, { evaluationIntervalSeconds: 0 });
      const route = alertRoute(apiStore(sqlite));
      const path = `/rules/${ruleId}`;
      const muted = "muted.example.invalid";
      const other = "other.example.invalid";
      const startsAt = "2026-08-19T15:00:00.000Z";
      const endsAt = "2026-08-19T15:30:00.000Z";
      const timing = {
        dedupeWindowSeconds: 90,
        suppressions: [{ startsAt, endsAt, domains: [muted] }],
      };

      expect((await route(path, timing)).status).toBe(200);
      // A separate edit must not reset either timing setting.
      expect((await route(path, { threshold: 2 })).status).toBe(200);
      const listed = await route("/rules");
      await expect(listed.json()).resolves.toMatchObject({
        data: {
          rules: expect.arrayContaining([
            expect.objectContaining({ ruleId, config: expect.objectContaining(timing) }),
          ]),
        },
      });

      let clock = new Date(startsAt);
      const dispatch = vi.fn(() => Promise.resolve({ state: "digested" as const, delivered: 0 }));
      const evaluation = new AlertEvaluationEngine({
        store: createAlertRepository(sqliteAlertDatabase(sqlite)),
        dispatcher: { dispatch },
        evaluators: [
          {
            ruleType,
            evaluate: () =>
              Promise.resolve({
                value: 3,
                eventType: "synthetic-threshold",
                severity: "warn" as const,
                detail: null,
              }),
          },
        ],
        now: () => clock,
      });
      const evaluate = (...policyDomains: string[]) =>
        evaluation.evaluate({
          tenantId: "default",
          policyDomains,
          deadlineAt: clock.getTime() + 1_000,
        });

      await expect(evaluate(muted, other)).resolves.toMatchObject({
        suppressed: 1,
        dispatched: 1,
        errors: [],
      });
      expect(dispatch).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          policyDomain: other,
          dedupeWindowSeconds: 90,
        }),
      );
      dispatch.mockClear();
      clock = new Date(endsAt);
      await expect(evaluate(muted)).resolves.toMatchObject({
        suppressed: 0,
        dispatched: 1,
        errors: [],
      });
      expect(dispatch).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          policyDomain: muted,
          dedupeWindowSeconds: 90,
        }),
      );

      const cleared = await route(path, { dedupeWindowSeconds: 0, suppressions: [] });
      expect(cleared.status).toBe(200);
      await expect(cleared.json()).resolves.toMatchObject({
        data: { rule: { config: { dedupeWindowSeconds: 0, suppressions: [] } } },
      });
    } finally {
      sqlite.close();
    }
  });

  it("keeps no-report scope fixed and requires a valid interval and channel before enabling", async () => {
    const sqlite = migratedDatabase();
    try {
      const ruleId = addNoReportRule(sqlite, "default", "example.invalid");
      const store = apiStore(sqlite);

      await expect(store.updateRule("default", ruleId, { enabled: true })).rejects.toThrow(
        "an enabled no-report rule requires at least one delivery channel",
      );
      await expect(
        store.updateRule("default", ruleId, { scope: ["other.invalid"] }),
      ).rejects.toThrow("no-report rule scope must match its subject domain");
      await expect(
        store.updateRule("default", ruleId, {
          parameters: { expectedReportIntervalSeconds: 0 },
        }),
      ).rejects.toThrow(
        "expectedReportIntervalSeconds must be a whole number from 1 through 31536000",
      );

      await store.createChannel("default", {
        channelId: "primary",
        kind: "email",
        target: "operator@example.invalid",
      });
      const updated = await store.updateRule("default", ruleId, {
        channelIds: ["primary"],
        enabled: true,
        parameters: { expectedReportIntervalSeconds: 172_800 },
      });
      expect(updated).toMatchObject({
        ruleId,
        ruleType: "no-report",
        subjectDomain: "example.invalid",
        enabled: true,
        config: {
          scope: ["example.invalid"],
          channelIds: ["primary"],
          parameters: {
            expectedReportIntervalSeconds: 172_800,
            severity: "warn",
          },
        },
      });
    } finally {
      sqlite.close();
    }
  });

  it("requires an enabled delivery channel when editing an enabled no-report rule", async () => {
    const sqlite = migratedDatabase();
    try {
      addTenant(sqlite, "tenant-b");
      const store = apiStore(sqlite);
      await store.createChannel("default", {
        channelId: "paused",
        kind: "email",
        target: "operator@example.invalid",
      });
      await store.updateChannel("default", "paused", { enabled: false });
      await store.createChannel("tenant-b", {
        channelId: "foreign",
        kind: "email",
        target: "operator@example.invalid",
      });
      const ruleId = addNoReportRule(sqlite, "default", "example.invalid");
      const channelIds = ["paused", "foreign", "missing"];

      await expect(
        store.updateRule("default", ruleId, { enabled: true, channelIds }),
      ).rejects.toThrow("an enabled no-report rule requires at least one enabled delivery channel");
      expect(ruleChannels(sqlite, "default", ruleId)).toEqual([]);

      await store.updateChannel("default", "paused", { enabled: true });
      await expect(
        store.updateRule("default", ruleId, { enabled: true, channelIds }),
      ).resolves.toMatchObject({
        enabled: true,
      });
      await expect(
        store.updateRule("default", ruleId, { channelIds: ["foreign", "missing"] }),
      ).rejects.toThrow("an enabled no-report rule requires at least one enabled delivery channel");
      expect(ruleChannels(sqlite, "default", ruleId)).toEqual(channelIds);
    } finally {
      sqlite.close();
    }
  });

  it("updates every registered domain-scoped rule type", async () => {
    const sqlite = migratedDatabase();
    try {
      const store = apiStore(sqlite);
      for (const ruleType of [
        "registration-change",
        "dependency-failure",
        "lockdown-drift",
        "inbound-spoof-observed",
      ]) {
        const ruleId = addDomainRule(sqlite, "default", ruleType, "example.invalid");
        await expect(store.updateRule("default", ruleId, { enabled: true })).resolves.toMatchObject(
          {
            ruleId,
            ruleType,
            subjectDomain: "example.invalid",
            enabled: true,
          },
        );
      }
    } finally {
      sqlite.close();
    }
  });

  it("pauses and resumes a channel without stranding a no-report rule or detaching it", async () => {
    const sqlite = migratedDatabase();
    try {
      const store = apiStore(sqlite);
      for (const id of ["primary", "backup"]) {
        await store.createChannel("default", {
          channelId: id,
          kind: "email",
          target: `${id}@example.invalid`,
        });
      }
      const ruleId = addNoReportRule(sqlite, "default", "example.invalid", [], true);
      setLegacyRuleChannels(sqlite, "default", ruleId, ["primary", "backup"]);
      const call = alertRoute(store);
      const backup = await call("/channels/backup", { enabled: false });
      expect(backup.status).toBe(200);
      await expect(backup.json()).resolves.toMatchObject({ data: { channel: { enabled: false } } });

      const refused = await call("/channels/primary", { enabled: false });
      expect(refused.status).toBe(400);
      await expect(refused.json()).resolves.toMatchObject({
        error: {
          message: "an enabled no-report rule must retain at least one enabled delivery channel",
        },
      });
      const channels = await call("/channels");
      await expect(channels.json()).resolves.toMatchObject({
        data: {
          channels: expect.arrayContaining([
            expect.objectContaining({ channelId: "primary", enabled: true }),
          ]),
        },
      });
      const resumed = await call("/channels/backup", { enabled: true });
      expect(resumed.status).toBe(200);
      await expect(resumed.json()).resolves.toMatchObject({ data: { channel: { enabled: true } } });

      const rules = await call("/rules");
      await expect(rules.json()).resolves.toMatchObject({
        data: {
          rules: expect.arrayContaining([
            expect.objectContaining({
              ruleId,
              enabled: true,
              config: expect.objectContaining({
                channelIds: ["primary", "backup"],
              }),
            }),
          ]),
        },
      });
    } finally {
      sqlite.close();
    }
  });

  it("rotates approved destinations in place without disclosing headers or losing history", async () => {
    const sqlite = migratedDatabase();
    try {
      const store = apiStore(sqlite);
      const target = "https://hooks.example.com/previous";
      const rotatedTarget = "https://hooks.example.com/replacement";
      await store.createChannel("default", { channelId: "primary", kind: "webhook", target });
      const ruleId = addNoReportRule(sqlite, "default", "example.invalid", ["primary"], true);
      const attempts = createAlertRepository(sqliteStoreDatabase(sqlite));
      await attempts.appendAttempt("default", {
        attemptId: "before-rotation",
        eventId: null,
        digestId: null,
        channelId: "primary",
        attemptNumber: 1,
        at: now,
        outcome: "delivered",
        statusCode: 204,
        detail: null,
      });
      const destinations = createAlertChannelTargetStore(sqliteStoreDatabase(sqlite));
      const call = alertRoute(store);
      const headers = [{ name: "x-test-token", value: "synthetic-header-value" }];
      const headerUpdate = await call("/channels/primary", { headers });
      expect(headerUpdate.status).toBe(200);
      expect(await headerUpdate.text()).not.toContain("synthetic-header-value");
      expect(
        (await call("/channels/primary", { target: "https://unapproved.example.com/path" })).status,
      ).toBe(400);
      expect(
        (
          await call("/channels/primary", {
            target: rotatedTarget,
            headers: [{ name: "content-type", value: "text/plain" }],
          })
        ).status,
      ).toBe(400);
      await expect(destinations.find("default", "primary")).resolves.toMatchObject({
        target,
        customHeaders: headers,
      });

      const rotated = await call("/channels/primary", { target: rotatedTarget });
      expect(rotated.status).toBe(200);
      const result = await rotated.json();
      expect(result).toMatchObject({
        data: {
          channel: { channelId: "primary", enabled: true, lastAttemptAt: null, lastOutcome: null },
        },
      });
      expect(JSON.stringify(result)).not.toContain(rotatedTarget);
      await expect(destinations.find("default", "primary")).resolves.toMatchObject({
        target: rotatedTarget,
        customHeaders: [],
      });
      expect(ruleChannels(sqlite, "default", ruleId)).toEqual(["primary"]);
      expect(
        sqlite.prepare("SELECT attempt_id, channel_id FROM alert_delivery_attempt").all(),
      ).toEqual([{ attempt_id: "before-rotation", channel_id: "primary" }]);
    } finally {
      sqlite.close();
    }
  });

  it("keeps late pre-rotation attempts in history without refreshing the replacement summary", async () => {
    const sqlite = migratedDatabase();
    try {
      let clockMs = Date.parse("2026-08-19T14:00:00.000Z");
      const previousTarget = "https://hooks.example.com/previous";
      const replacementTarget = "https://hooks.example.com/replacement";
      const approvedExternalHosts = new Set(["hooks.example.com"]);
      const repository = createAlertRepository(sqliteAlertDatabase(sqlite));
      const targets = createAlertChannelTargetStore(sqliteStoreDatabase(sqlite));

      let resolveDelayedSend!: (response: Response) => void;
      let notifyDelayedStarted!: () => void;
      const delayedStarted = new Promise<void>((resolve) => {
        notifyDelayedStarted = resolve;
      });

      const sentTargets: string[] = [];
      const delivery = createAlertChannelDelivery({
        channels: targets,
        email: { send: () => Promise.reject(new Error("email must not run")) },
        emailFrom: "alerts@example.invalid",
        webhookSigningSecret: "test-signing-secret",
        approvedExternalHosts,
        request: (input) => {
          const url = String(input);
          sentTargets.push(url);
          if (url === previousTarget) {
            notifyDelayedStarted();
            return new Promise<Response>((resolve) => {
              resolveDelayedSend = resolve;
            });
          }
          return Promise.resolve(new Response(null, { status: 204 }));
        },
      });
      const testDelivery = createAlertChannelTestDelivery({
        delivery,
        attempts: repository,
        now: () => new Date(clockMs),
        id: () => `attempt-${String(sentTargets.length)}`,
      });
      const store = createAlertApiStore(sqliteStoreDatabase(sqlite), repository, testDelivery, {
        now: () => new Date(clockMs),
        approvedExternalHosts,
      });

      await store.createChannel("default", {
        channelId: "primary",
        kind: "webhook",
        target: previousTarget,
      });
      const ruleId = addRule(sqlite, "default", "new-sender", {
        severity: "critical",
        channelIds: ["primary"],
      });

      const dispatcher = new AlertEventDispatcher({
        coordinator: {
          claimEvent: () =>
            Promise.resolve({ claimed: true, claimToken: "claim-1", suppressedUntil: null }),
          deferEvent: () => Promise.resolve(),
          confirmEvent: () => Promise.resolve(true),
          releaseClaim: () => Promise.resolve(true),
          scheduleNextRun: () => Promise.resolve(),
        },
        store: repository,
        delivery,
        now: () => new Date(clockMs),
        id: () => "late-event-attempt",
      });

      const inFlightDispatch = dispatcher.dispatch({
        tenantId: "default",
        ruleId,
        ruleType: "new-sender",
        eventKey: "new-sender:example.invalid:1",
        policyDomain: "example.invalid",
        eventType: "new-sender",
        severity: "critical",
        detail: "Observed synthetic sender.",
        delivery: "immediate",
        channelIds: ["primary"],
        dedupeWindowSeconds: 300,
      });
      await delayedStarted;

      // Rotate the destination while the earlier attempt is still in flight.
      clockMs += 1_000;
      const rotatedAt = new Date(clockMs).toISOString();
      await store.updateChannel("default", "primary", { target: replacementTarget });

      // Finish the pre-rotation attempt after rotation; the replacement summary stays clear.
      clockMs += 1_000;
      const lateCompletedAt = new Date(clockMs).toISOString();
      resolveDelayedSend(new Response(null, { status: 204 }));
      await expect(inFlightDispatch).resolves.toEqual({ state: "delivered", delivered: 1 });

      const historyAfterLate = await store.listHistory("default", { limit: 10 });
      expect(historyAfterLate).toHaveLength(1);
      expect(historyAfterLate[0]?.attempts).toEqual([
        expect.objectContaining({
          attemptId: "late-event-attempt",
          channelId: "primary",
          at: lateCompletedAt,
          outcome: "delivered",
        }),
      ]);
      await expect(store.listChannels("default")).resolves.toEqual([
        expect.objectContaining({
          channelId: "primary",
          lastAttemptAt: null,
          lastOutcome: null,
        }),
      ]);

      // An ordinary send to the replacement destination updates the summary.
      clockMs += 1_000;
      const replacementSentAt = new Date(clockMs).toISOString();
      await expect(store.testChannel("default", "primary")).resolves.toMatchObject({
        channelId: "primary",
        at: replacementSentAt,
        outcome: "delivered",
      });
      await expect(store.listChannels("default")).resolves.toEqual([
        expect.objectContaining({
          channelId: "primary",
          lastAttemptAt: replacementSentAt,
          lastOutcome: "delivered",
        }),
      ]);

      // Rotate again while a test attempt is in flight; even after a newer destination completes,
      // the stale attempt must be stored in history without clobbering the replacement summary.
      let resolveSecondDelayed!: (response: Response) => void;
      const secondStarted = new Promise<void>((resolve) => {
        notifyDelayedStarted = resolve;
      });
      const thirdTarget = "https://hooks.example.com/third";
      const secondDelivery = createAlertChannelDelivery({
        channels: targets,
        email: { send: () => Promise.reject(new Error("email must not run")) },
        emailFrom: "alerts@example.invalid",
        webhookSigningSecret: "test-signing-secret",
        approvedExternalHosts,
        request: (input) => {
          const url = String(input);
          if (url === replacementTarget) {
            notifyDelayedStarted();
            return new Promise<Response>((resolve) => {
              resolveSecondDelayed = resolve;
            });
          }
          return Promise.resolve(new Response(null, { status: 204 }));
        },
      });
      const secondStore = createAlertApiStore(
        sqliteStoreDatabase(sqlite),
        repository,
        createAlertChannelTestDelivery({
          delivery: secondDelivery,
          attempts: repository,
          now: () => new Date(clockMs),
          id: () => "late-test-attempt",
        }),
        { now: () => new Date(clockMs), approvedExternalHosts },
      );

      clockMs += 1_000;
      const inFlightTest = secondStore.testChannel("default", "primary");
      await secondStarted;

      clockMs += 1_000;
      await secondStore.updateChannel("default", "primary", { target: thirdTarget });

      clockMs += 1_000;
      const thirdSentAt = new Date(clockMs).toISOString();
      await expect(store.testChannel("default", "primary")).resolves.toMatchObject({
        channelId: "primary",
        at: thirdSentAt,
        outcome: "delivered",
      });

      clockMs += 1_000;
      resolveSecondDelayed(new Response(null, { status: 400 }));
      await expect(inFlightTest).resolves.toMatchObject({
        attemptId: "late-test-attempt",
        outcome: "permanent-failure",
      });

      expect(
        sqlite
          .prepare(
            `SELECT attempt_id, outcome FROM alert_delivery_attempt
             WHERE tenant_id = 'default' AND attempt_id = 'late-test-attempt'`,
          )
          .get(),
      ).toEqual({ attempt_id: "late-test-attempt", outcome: "permanent-failure" });
      await expect(store.listChannels("default")).resolves.toEqual([
        expect.objectContaining({
          channelId: "primary",
          lastAttemptAt: thirdSentAt,
          lastOutcome: "delivered",
        }),
      ]);
      expect(rotatedAt < lateCompletedAt).toBe(true);
      expect(sentTargets).toEqual([previousTarget, replacementTarget, thirdTarget]);
    } finally {
      sqlite.close();
    }
  });

  it("rejects removing the last channel from an enabled no-report rule", async () => {
    const sqlite = migratedDatabase();
    try {
      const ruleId = addNoReportRule(sqlite, "default", "example.invalid", ["primary"], true);
      const store = apiStore(sqlite);
      await store.createChannel("default", {
        channelId: "primary",
        kind: "email",
        target: "operator@example.invalid",
      });

      await expect(store.deleteChannel("default", "primary")).rejects.toThrow(
        "an enabled no-report rule must retain at least one enabled delivery channel",
      );
      expect(ruleChannels(sqlite, "default", ruleId)).toEqual(["primary"]);
      expect(
        sqlite
          .prepare(
            `SELECT 1 AS present FROM alert_channel
             WHERE tenant_id = 'default' AND channel_id = 'primary'`,
          )
          .get(),
      ).toEqual({ present: 1 });
    } finally {
      sqlite.close();
    }
  });

  it.each(["canonical", "legacy"])(
    "protects the last enabled delivery channel when deleting from a %s no-report rule",
    async (format) => {
      const sqlite = migratedDatabase();
      try {
        const store = apiStore(sqlite);
        for (const channelId of ["primary", "alternate"]) {
          await store.createChannel("default", {
            channelId,
            kind: "email",
            target: "operator@example.invalid",
          });
        }
        await store.updateChannel("default", "alternate", { enabled: false });
        const channelIds = ["primary", "alternate"];
        const ruleId = addNoReportRule(sqlite, "default", "example.invalid", channelIds, true);
        if (format === "legacy") setLegacyRuleChannels(sqlite, "default", ruleId, channelIds);
        const config = ruleConfig(sqlite, "default", ruleId);

        await expect(store.deleteChannel("default", "primary")).rejects.toThrow(
          "an enabled no-report rule must retain at least one enabled delivery channel",
        );
        expect(ruleConfig(sqlite, "default", ruleId)).toEqual(config);
        await expect(store.listChannels("default")).resolves.toEqual(
          expect.arrayContaining([
            expect.objectContaining({ channelId: "primary", enabled: true }),
          ]),
        );

        await store.updateChannel("default", "alternate", { enabled: true });
        await expect(store.deleteChannel("default", "primary")).resolves.toMatchObject({
          detachedFromRules: [ruleId],
        });
        expect(ruleChannels(sqlite, "default", ruleId)).toEqual(["alternate"]);
      } finally {
        sqlite.close();
      }
    },
  );

  it("does not treat a stale no-report channel reference as a channel deletion", async () => {
    const sqlite = migratedDatabase();
    try {
      const ruleId = addNoReportRule(sqlite, "default", "example.invalid", ["missing"], true);
      const store = apiStore(sqlite);

      await expect(store.deleteChannel("default", "missing")).resolves.toBeNull();
      expect(ruleChannels(sqlite, "default", ruleId)).toEqual(["missing"]);
    } finally {
      sqlite.close();
    }
  });

  it("returns a full target only for the owning tenant's email channels", async () => {
    const sqlite = migratedDatabase();
    try {
      addTenant(sqlite, "tenant-b");
      const store = apiStore(sqlite);
      const created = await store.createChannel("default", {
        channelId: "primary",
        kind: "webhook",
        target: "https://hooks.example.com/private/path?token=secret",
      });
      const createdEmail = await store.createChannel("default", {
        channelId: "mail",
        kind: "email",
        target: "operator@example.invalid",
      });
      await store.createChannel("tenant-b", {
        channelId: "primary",
        kind: "email",
        target: "operator@example.invalid",
      });

      expect(created).toEqual({
        channelId: "primary",
        kind: "webhook",
        enabled: true,
        targetPreview: "https://hooks.example.com/••••••••",
        createdAt: now,
        lastAttemptAt: null,
        lastOutcome: null,
      });
      expect(JSON.stringify(created)).not.toContain("secret");
      expect(createdEmail).toMatchObject({
        channelId: "mail",
        kind: "email",
        target: "operator@example.invalid",
      });
      await expect(store.listChannels("default")).resolves.toEqual([createdEmail, created]);
      expect(
        sqlite
          .prepare(
            `SELECT target FROM alert_channel
             WHERE tenant_id = 'default' AND channel_id = 'primary'`,
          )
          .get(),
      ).toEqual({
        target: "https://hooks.example.com/private/path?token=secret",
      });
    } finally {
      sqlite.close();
    }
  });

  it.each([
    "http://hooks.example.invalid/private",
    "https://127.0.0.1/private",
    "https://169.254.169.254/private",
    "https://[::1]/private",
    "https://[fe80::1]/private",
  ])("rejects an unsafe webhook target at the store boundary: %s", async (target) => {
    const sqlite = migratedDatabase();
    try {
      await expect(
        apiStore(sqlite).createChannel("default", {
          channelId: "primary",
          kind: "webhook",
          target,
        }),
      ).rejects.toThrow("delivery channel is invalid");
      expect(sqlite.prepare("SELECT COUNT(*) AS count FROM alert_channel").get()).toEqual({
        count: 0,
      });
    } finally {
      sqlite.close();
    }
  });

  it("rejects an enabled external channel outside the configured approval set", async () => {
    const sqlite = migratedDatabase();
    try {
      await expect(
        apiStore(sqlite).createChannel("default", {
          channelId: "public-echo",
          kind: "webhook",
          target: "https://public-echo.example.com/alert",
        }),
      ).rejects.toThrow("delivery channel is invalid");
      expect(sqlite.prepare("SELECT COUNT(*) AS count FROM alert_channel").get()).toEqual({
        count: 0,
      });
    } finally {
      sqlite.close();
    }
  });

  it("atomically deletes a channel and detaches it from every tenant rule", async () => {
    const sqlite = migratedDatabase();
    try {
      addTenant(sqlite, "tenant-b");
      const firstRule = seededRuleId(sqlite);
      const secondRule = seededRuleId(sqlite, 1);
      const foreignRule = addRule(sqlite, "tenant-b", "foreign-rule", {
        channelIds: ["primary"],
      });
      setRuleChannels(sqlite, "default", firstRule, ["primary", "backup"]);
      setLegacyRuleChannels(sqlite, "default", secondRule, ["primary"]);
      const store = apiStore(sqlite);
      await store.createChannel("default", {
        channelId: "primary",
        kind: "email",
        target: "operator@example.invalid",
      });
      await store.createChannel("tenant-b", {
        channelId: "primary",
        kind: "email",
        target: "foreign@example.invalid",
      });

      const deleted = await store.deleteChannel("default", "primary");

      expect(deleted).toMatchObject({
        channel: { channelId: "primary" },
        detachedFromRules: [firstRule, secondRule],
      });
      expect(ruleChannels(sqlite, "default", firstRule)).toEqual(["backup"]);
      expect(ruleChannels(sqlite, "default", secondRule)).toEqual([]);
      expect(ruleConfig(sqlite, "default", secondRule)).not.toHaveProperty("channels");
      expect(ruleChannels(sqlite, "tenant-b", foreignRule)).toEqual(["primary"]);
      expect(
        sqlite
          .prepare(
            `SELECT target FROM alert_channel
             WHERE tenant_id = 'tenant-b' AND channel_id = 'primary'`,
          )
          .get(),
      ).toEqual({ target: "foreign@example.invalid" });
      await expect(store.deleteChannel("default", "missing")).resolves.toBeNull();
    } finally {
      sqlite.close();
    }
  });

  it("rolls back every detachment when the atomic batch fails", async () => {
    const sqlite = migratedDatabase();
    try {
      const ruleId = seededRuleId(sqlite);
      setRuleChannels(sqlite, "default", ruleId, ["primary"]);
      const database = sqliteStoreDatabase(sqlite, { failBatchAt: 1 });
      const store = createAlertApiStore(
        database,
        createAlertRepository(sqliteAlertDatabase(sqlite)),
        successfulTestDelivery(),
        { now: () => new Date(now) },
      );
      sqlite.exec(`
        INSERT INTO alert_channel
          (tenant_id, channel_id, kind, enabled, target, created_at,
           last_attempt_at, last_outcome)
        VALUES
          ('default', 'primary', 'email', 1, 'operator@example.invalid',
           '${now}', NULL, NULL)
      `);

      await expect(store.deleteChannel("default", "primary")).rejects.toThrow(
        "injected batch failure",
      );
      expect(ruleChannels(sqlite, "default", ruleId)).toEqual(["primary"]);
      expect(
        sqlite
          .prepare(
            `SELECT 1 AS present FROM alert_channel
             WHERE tenant_id = 'default' AND channel_id = 'primary'`,
          )
          .get(),
      ).toEqual({ present: 1 });
    } finally {
      sqlite.close();
    }
  });

  it("deletes a channel when an unrelated legacy rule has scalar channels", async () => {
    const sqlite = migratedDatabase();
    try {
      const ruleId = seededRuleId(sqlite);
      const config = ruleConfig(sqlite, "default", ruleId);
      sqlite
        .prepare(
          `UPDATE alert_rule SET config_json = ?
           WHERE tenant_id = 'default' AND id = ?`,
        )
        .run(
          JSON.stringify({
            ...config,
            channelIds: undefined,
            channels: "invalid",
          }),
          ruleId,
        );
      const store = apiStore(sqlite);
      await store.createChannel("default", {
        channelId: "primary",
        kind: "email",
        target: "operator@example.invalid",
      });

      await expect(store.deleteChannel("default", "primary")).resolves.toEqual(
        expect.objectContaining({ detachedFromRules: [] }),
      );
      expect(
        sqlite
          .prepare(
            `SELECT 1 AS present FROM alert_channel
             WHERE tenant_id = 'default' AND channel_id = 'primary'`,
          )
          .get(),
      ).toBeUndefined();
    } finally {
      sqlite.close();
    }
  });

  it("delegates tenant history and joins digest members and attempts", async () => {
    const sqlite = migratedDatabase();
    try {
      addTenant(sqlite, "tenant-b");
      const repository = createAlertRepository(sqliteAlertDatabase(sqlite));
      const listHistory = vi.spyOn(repository, "listHistory");
      const store = createAlertApiStore(
        sqliteStoreDatabase(sqlite),
        repository,
        successfulTestDelivery(),
        { now: () => new Date(now) },
      );
      const event = await repository.createEvent("default", {
        ruleId: seededRuleId(sqlite),
        eventKey: null,
        policyDomain: "example.invalid",
        eventType: "digest-member",
        severity: "warn",
        detail: null,
        createdAt: now,
        deliveryState: "digested",
      });
      sqlite
        .prepare(
          `INSERT INTO alert_digest
             (tenant_id, digest_id, channel_id, period_start, period_end, state)
           VALUES
             ('default', 'digest-1', 'primary', '2026-08-18T00:00:00.000Z',
              NULL, 'open'),
             ('tenant-b', 'digest-1', 'foreign', '2026-08-18T00:00:00.000Z',
              '2026-08-19T00:00:00.000Z', 'pending')`,
        )
        .run();
      await expect(store.listDigests("default", 10)).resolves.toEqual([]);
      sqlite
        .prepare(
          `INSERT INTO alert_digest_member
             (tenant_id, digest_id, event_id, channel_id)
           VALUES ('default', 'digest-1', ?, 'primary')`,
        )
        .run(event.eventId);
      sqlite.exec(`
        UPDATE alert_digest
        SET period_end = '2026-08-19T00:00:00.000Z', state = 'failed'
        WHERE tenant_id = 'default' AND digest_id = 'digest-1';
        INSERT INTO alert_delivery_attempt
          (tenant_id, attempt_id, event_id, digest_id, channel_id,
           attempt_number, at, outcome, status_code, detail)
        VALUES
          ('default', 'attempt-1', NULL, 'digest-1', 'primary', 1,
           '2026-08-19T00:01:00.000Z', 'retryable-failure', 503,
           'Temporary response')
      `);

      await store.listHistory("default", { severity: "warn", limit: 10 });
      expect(listHistory).toHaveBeenCalledWith("default", {
        severity: "warn",
        limit: 10,
      });
      await expect(store.listDigests("default", 10)).resolves.toEqual([
        {
          digestId: "digest-1",
          channelId: "primary",
          periodStart: "2026-08-18T00:00:00.000Z",
          periodEnd: "2026-08-19T00:00:00.000Z",
          eventIds: [event.eventId],
          state: "failed",
          attempts: [
            {
              attemptId: "attempt-1",
              eventId: null,
              digestId: "digest-1",
              channelId: "primary",
              attemptNumber: 1,
              at: "2026-08-19T00:01:00.000Z",
              outcome: "retryable-failure",
              statusCode: 503,
              detail: "Temporary response",
            },
          ],
        },
      ]);
    } finally {
      sqlite.close();
    }
  });

  it("passes one tenant channel credential to injected test delivery", async () => {
    const sqlite = migratedDatabase();
    try {
      addTenant(sqlite, "tenant-b");
      const test = vi.fn<AlertChannelTestDelivery["test"]>(() =>
        Promise.resolve({
          attemptId: "test-attempt",
          eventId: null,
          digestId: null,
          channelId: "primary",
          attemptNumber: 1,
          at: now,
          outcome: "delivered",
          statusCode: 204,
          detail: null,
        }),
      );
      const store = apiStore(sqlite, { test });
      await store.createChannel("default", {
        channelId: "primary",
        kind: "webhook",
        target: "https://hooks.example.com/private",
      });
      await store.createChannel("tenant-b", {
        channelId: "primary",
        kind: "webhook",
        target: "https://foreign.example.com/private",
      });

      await expect(store.testChannel("default", "primary")).resolves.toMatchObject({
        attemptId: "test-attempt",
      });
      expect(test).toHaveBeenCalledWith("default", {
        channelId: "primary",
        kind: "webhook",
        target: "https://hooks.example.com/private",
      });
      await expect(store.testChannel("default", "missing")).resolves.toBeNull();
      expect(test).toHaveBeenCalledTimes(1);
    } finally {
      sqlite.close();
    }
  });

  it("persists a channel test attempt and refreshes the channel summary atomically", async () => {
    const sqlite = migratedDatabase();
    try {
      const store = apiStore(sqlite);
      await store.createChannel("default", {
        channelId: "primary",
        kind: "teams",
        target: "https://teams.example.com/incoming",
      });
      const attempts = createAlertRepository(sqliteStoreDatabase(sqlite));

      await expect(
        attempts.appendAttempt("default", {
          attemptId: "test-attempt-persisted",
          eventId: null,
          digestId: null,
          channelId: "primary",
          attemptNumber: 1,
          at: now,
          outcome: "delivered",
          statusCode: 204,
          detail: null,
        }),
      ).resolves.toMatchObject({ attemptId: "test-attempt-persisted" });
      await expect(
        attempts.appendAttempt("default", {
          attemptId: "test-attempt-older",
          eventId: null,
          digestId: null,
          channelId: "primary",
          attemptNumber: 1,
          at: "2026-08-19T13:00:00.000Z",
          outcome: "permanent-failure",
          statusCode: 400,
          detail: "Older completion arrived after the newer attempt.",
        }),
      ).resolves.toMatchObject({ attemptId: "test-attempt-older" });

      await expect(store.listChannels("default")).resolves.toEqual([
        expect.objectContaining({
          channelId: "primary",
          lastAttemptAt: now,
          lastOutcome: "delivered",
        }),
      ]);
      expect(
        sqlite
          .prepare(
            `SELECT attempt_id FROM alert_delivery_attempt
             WHERE tenant_id = 'default' AND channel_id = 'primary'
             ORDER BY at`,
          )
          .all(),
      ).toEqual([{ attempt_id: "test-attempt-older" }, { attempt_id: "test-attempt-persisted" }]);
    } finally {
      sqlite.close();
    }
  });

  it("does not persist a channel-test attempt after its channel is deleted", async () => {
    const sqlite = migratedDatabase();
    try {
      const attempts = createAlertRepository(sqliteStoreDatabase(sqlite));

      await expect(
        attempts.appendAttempt("default", {
          attemptId: "test-attempt-missing-channel",
          eventId: null,
          digestId: null,
          channelId: "deleted",
          attemptNumber: 1,
          at: now,
          outcome: "permanent-failure",
          statusCode: null,
          detail: "Channel was deleted.",
        }),
      ).rejects.toThrow("alert test attempt channel does not exist");
      expect(
        sqlite
          .prepare(
            `SELECT COUNT(*) AS count FROM alert_delivery_attempt
             WHERE tenant_id = 'default' AND attempt_id = ?`,
          )
          .get("test-attempt-missing-channel"),
      ).toEqual({ count: 0 });
    } finally {
      sqlite.close();
    }
  });

  it("rejects a non-canonical channel summary timestamp", async () => {
    const sqlite = migratedDatabase();
    try {
      const store = apiStore(sqlite);
      await store.createChannel("default", {
        channelId: "primary",
        kind: "teams",
        target: "https://teams.example.com/incoming",
      });
      sqlite
        .prepare(
          `UPDATE alert_channel
           SET last_attempt_at = ?, last_outcome = 'delivered'
           WHERE tenant_id = 'default' AND channel_id = 'primary'`,
        )
        .run("2026-08-19T14:00:00Z");

      await expect(store.listChannels("default")).rejects.toThrow(
        "alert channel query returned an invalid row",
      );
    } finally {
      sqlite.close();
    }
  });
});

function apiStore(
  sqlite: DatabaseSync,
  testDelivery: AlertChannelTestDelivery = successfulTestDelivery(),
) {
  return createAlertApiStore(
    sqliteStoreDatabase(sqlite),
    createAlertRepository(sqliteAlertDatabase(sqlite)),
    testDelivery,
    {
      now: () => new Date(now),
      approvedExternalHosts: new Set([
        "foreign.example.com",
        "hooks.example.com",
        "teams.example.com",
      ]),
    },
  );
}

function alertRoute(alerts: AlertApiStore) {
  return (path: string, patch?: object) =>
    routeApiV1Request(
      new Request(`https://dashboard.example.invalid/api/v1/alerts${path}`, {
        method: patch === undefined ? "GET" : "PATCH",
        headers: {
          "cf-access-jwt-assertion": "verified-by-test-double",
          "content-type": "application/json",
        },
        ...(patch === undefined ? {} : { body: JSON.stringify(patch) }),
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
                { sub: "operator", email: "operator@example.invalid" },
                {
                  identityKey: "operator@example.invalid",
                  role: "operator",
                  source: "identity-role",
                  bootstrapOpen: false,
                },
              ),
            ),
        },
        tenantId: "default",
        reports: {
          listReports: () => Promise.resolve([]),
          findReport: () => Promise.resolve(null),
        },
        audit: {
          append: () => Promise.resolve(),
          list: () => Promise.resolve({ events: [], nextCursor: null }),
        },
        alerts,
      },
    );
}

function successfulTestDelivery(): AlertChannelTestDelivery {
  return {
    test(_tenantId, channel) {
      return Promise.resolve({
        attemptId: "test-attempt",
        eventId: null,
        digestId: null,
        channelId: channel.channelId,
        attemptNumber: 1,
        at: now,
        outcome: "delivered",
        statusCode: 204,
        detail: null,
      });
    },
  };
}

function sqliteAlertDatabase(sqlite: DatabaseSync): AlertDatabase {
  return {
    all(query: AlertQuery): Promise<readonly Record<string, unknown>[]> {
      return Promise.resolve(sqlite.prepare(query.sql).all(...query.params));
    },
    first(query: AlertQuery): Promise<Record<string, unknown> | null> {
      return Promise.resolve(sqlite.prepare(query.sql).get(...query.params) ?? null);
    },
    batch(queries) {
      sqlite.exec("BEGIN");
      try {
        const results = queries.map((query) => sqlite.prepare(query.sql).all(...query.params));
        sqlite.exec("COMMIT");
        return Promise.resolve(results);
      } catch (error: unknown) {
        sqlite.exec("ROLLBACK");
        return Promise.reject(error instanceof Error ? error : new Error("batch failed"));
      }
    },
  };
}

function sqliteStoreDatabase(
  sqlite: DatabaseSync,
  options: { readonly failBatchAt?: number } = {},
): AlertDatabase {
  return {
    all(query) {
      return Promise.resolve(sqlite.prepare(query.sql).all(...query.params));
    },
    first(query) {
      return Promise.resolve(sqlite.prepare(query.sql).get(...query.params) ?? null);
    },
    batch(queries) {
      sqlite.exec("BEGIN");
      try {
        const results = queries.map((query, index) => {
          if (index === options.failBatchAt) {
            throw new Error("injected batch failure");
          }
          return sqlite.prepare(query.sql).all(...query.params);
        });
        sqlite.exec("COMMIT");
        return Promise.resolve(results);
      } catch (error) {
        sqlite.exec("ROLLBACK");
        return Promise.reject(error instanceof Error ? error : new Error("batch failed"));
      }
    },
  };
}

function addTenant(sqlite: DatabaseSync, tenantId: string): void {
  sqlite
    .prepare(
      `INSERT INTO tenant (tenant_id, name, created_at)
       VALUES (?, ?, ?)`,
    )
    .run(tenantId, tenantId, now);
}

function seededRuleId(sqlite: DatabaseSync, offset = 0): number {
  const value = sqlite
    .prepare(
      `SELECT id FROM alert_rule
       WHERE tenant_id = 'default' ORDER BY id LIMIT 1 OFFSET ?`,
    )
    .get(offset)?.id;
  if (typeof value !== "number") throw new Error("seeded rule missing");
  return value;
}

function addRule(
  sqlite: DatabaseSync,
  tenantId: string,
  ruleType: string,
  changes: {
    severity?: string;
    channelIds?: readonly string[];
    evaluationIntervalSeconds?: number;
  },
): number {
  const config = {
    configVersion: 1,
    delivery: "digest",
    scope: "all",
    channelIds: changes.channelIds ?? [],
    threshold: 1,
    evaluationIntervalSeconds: changes.evaluationIntervalSeconds ?? 3600,
    dedupeWindowSeconds: 86400,
    suppressions: [],
    parameters: { severity: changes.severity ?? "warn" },
  };
  const result = sqlite
    .prepare(
      `INSERT INTO alert_rule
         (tenant_id, rule_type, config_json, is_enabled, created_at, updated_at)
       VALUES (?, ?, ?, 1, ?, ?)`,
    )
    .run(tenantId, ruleType, JSON.stringify(config), now, now);
  return Number(result.lastInsertRowid);
}

function addNoReportRule(
  sqlite: DatabaseSync,
  tenantId: string,
  subjectDomain: string,
  channelIds: readonly string[] = [],
  enabled = false,
): number {
  const config = {
    configVersion: 1,
    delivery: "digest",
    scope: [subjectDomain],
    channelIds,
    threshold: 1,
    evaluationIntervalSeconds: 3_600,
    dedupeWindowSeconds: 86_400,
    suppressions: [],
    parameters: { severity: "warn", expectedReportIntervalSeconds: 86_400 },
  };
  const result = sqlite
    .prepare(
      `INSERT INTO alert_rule
         (tenant_id, rule_type, subject_domain, config_json, is_enabled, created_at, updated_at)
       VALUES (?, 'no-report', ?, ?, ?, ?, ?)`,
    )
    .run(tenantId, subjectDomain, JSON.stringify(config), enabled ? 1 : 0, now, now);
  return Number(result.lastInsertRowid);
}

function addDomainRule(
  sqlite: DatabaseSync,
  tenantId: string,
  ruleType: string,
  subjectDomain: string,
): number {
  const config = {
    configVersion: 1,
    delivery: "immediate",
    scope: [subjectDomain],
    channelIds: ["primary"],
    threshold: 1,
    evaluationIntervalSeconds: 3_600,
    dedupeWindowSeconds: 86_400,
    suppressions: [],
    parameters: { severity: "warn" },
  };
  const result = sqlite
    .prepare(
      `INSERT INTO alert_rule
         (tenant_id, rule_type, subject_domain, config_json, is_enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, ?, ?)`,
    )
    .run(tenantId, ruleType, subjectDomain, JSON.stringify(config), now, now);
  return Number(result.lastInsertRowid);
}

function setRuleChannels(
  sqlite: DatabaseSync,
  tenantId: string,
  ruleId: number,
  channelIds: readonly string[],
): void {
  const config = ruleConfig(sqlite, tenantId, ruleId);
  config.channelIds = channelIds;
  sqlite
    .prepare(`UPDATE alert_rule SET config_json = ? WHERE tenant_id = ? AND id = ?`)
    .run(JSON.stringify(config), tenantId, ruleId);
}

function setLegacyRuleChannels(
  sqlite: DatabaseSync,
  tenantId: string,
  ruleId: number,
  channels: readonly string[],
): void {
  const config = ruleConfig(sqlite, tenantId, ruleId);
  delete config.channelIds;
  config.channels = channels;
  sqlite
    .prepare(`UPDATE alert_rule SET config_json = ? WHERE tenant_id = ? AND id = ?`)
    .run(JSON.stringify(config), tenantId, ruleId);
}

function ruleConfig(
  sqlite: DatabaseSync,
  tenantId: string,
  ruleId: number,
): Record<string, unknown> {
  const row = sqlite
    .prepare(`SELECT config_json FROM alert_rule WHERE tenant_id = ? AND id = ?`)
    .get(tenantId, ruleId);
  if (typeof row?.config_json !== "string") throw new Error("rule missing");
  return JSON.parse(row.config_json) as Record<string, unknown>;
}

function ruleChannels(sqlite: DatabaseSync, tenantId: string, ruleId: number): readonly string[] {
  const config = ruleConfig(sqlite, tenantId, ruleId);
  if (!isStringArray(config.channelIds)) throw new Error("channels missing");
  return config.channelIds;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((candidate) => typeof candidate === "string");
}
