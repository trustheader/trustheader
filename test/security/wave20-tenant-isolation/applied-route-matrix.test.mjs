import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it, vi } from "vitest";

import { API_V1_ROUTES } from "../../../src/api/routes";
import { handleAppRequest } from "../../../src/workers/app";
import { routeInventory, routeKey } from "../wave17-tenant-isolation/route-inventory.mjs";

const TENANT_A = "synthetic-tenant-a";
const TENANT_B = "synthetic-tenant-b";
const SHARED_DOMAIN = "shared.example.invalid";
const FOREIGN_DOMAIN = "foreign-only.example.invalid";
const CREATED_DOMAIN = "created.example.invalid";
const ABSENT_DOMAIN = "absent.example.invalid";
const SHARED_SOURCE = "192.0.2.10";
const FOREIGN_SOURCE = "192.0.2.20";
const ABSENT_SOURCE = "192.0.2.250";
const SHARED_CHANNEL = "schedule-channel";
const CREATED_CHANNEL = "created-channel";
const SHARED_SCHEDULE = "shared-schedule";
const FOREIGN_SCHEDULE = "foreign-schedule";
const FOREIGN_ARTIFACT = "foreign-artifact";
const ABSENT_ID = 9_999_999;
const NOW = "2026-08-23T12:00:00.000Z";
const ANCHOR = "2026-08-23T00:00:00.000Z";
const FOREIGN_MARKER = "foreign-marker";

describe("Wave 20 exhaustive applied tenant-isolation proof", () => {
  it("executes all 53 routes, bounds every side-effect family, and proves teardown", async () => {
    const sqlite = migratedDatabase();
    const database = d1Database(sqlite);
    const archive = memoryBucket();
    const referenceData = memoryBucket();
    const queue = recordingQueue();
    const coordinators = recordingCoordinatorNamespace();
    const email = { send: vi.fn(() => Promise.resolve()) };
    const identifiers = seedTwoTenants(sqlite);
    await archive.put("foreign-object", "foreign archive object");

    const env = {
      ACCESS_TEAM_DOMAIN: "https://synthetic-team.cloudflareaccess.com",
      ACCESS_POLICY_AUD: "a".repeat(32),
      ALERT_CHANNEL_APPROVED_HOSTS: '["local-proof.example.com"]',
      APPLICATION_BASE_URL: "https://dashboard.example.invalid",
      ARCHIVE: archive,
      REFERENCE_DATA: referenceData,
      DB: database,
      DEFAULT_TENANT_ID: TENANT_A,
      DNS_RESOLVER_PRIMARY: "https://resolver-primary.example.invalid/dns-query",
      DNS_RESOLVER_SECONDARY: "https://resolver-secondary.example.invalid/dns-query",
      EMAIL: email,
      INGEST_QUEUE: queue,
      MAX_RAW_REPORT_BYTES: "1048576",
      NOTIFICATION_FROM_ADDRESS: "alerts@reports.example.invalid",
      REPORTING_DOMAIN: "reports.example.invalid",
      TENANT_COORDINATOR: coordinators,
      WEBHOOK_SIGNING_SECRET: "synthetic-signing-secret",
      AUTHENTICATED_API_RATE_LIMITER: {
        getByName: () => ({
          admit: () => Promise.resolve({ admitted: true, retryAfterSeconds: 0 }),
        }),
      },
    };
    const verification = {
      verifyToken: () => Promise.resolve({ sub: "synthetic-operator" }),
    };

    try {
      const foreignProbes = foreignAndCollectionProbes(identifiers);
      const createProbes = createOnlyProbes();
      expect(foreignProbes).toHaveLength(48);
      expect(createProbes).toHaveLength(5);
      expect([...foreignProbes, ...createProbes].map(({ key }) => key).sort()).toEqual(
        API_V1_ROUTES.map(routeKey).sort(),
      );

      const safeBefore = sideEffectSnapshot(sqlite, archive, referenceData, queue, coordinators);
      for (const probe of foreignProbes) {
        const result = await executeProbe(probe, env, verification);
        expect(result.status, `${probe.key}: ${result.body}`).toBe(probe.expectedStatus);
        expect(result.foreignMarkerCount, probe.key).toBe(0);
        if (probe.absent !== undefined) {
          const absent = await executeRequest(probe.absent(), env, verification);
          expect(absent.status, `${probe.key} absent control`).toBe(result.status);
          expect(
            normalizeIdentifiers(absent.body, probe.normalizedIdentifiers),
            `${probe.key} foreign-real disclosed more than absent`,
          ).toBe(normalizeIdentifiers(result.body, probe.normalizedIdentifiers));
        }
      }
      expect(sideEffectSnapshot(sqlite, archive, referenceData, queue, coordinators)).toEqual(
        safeBefore,
      );

      const tenantBBeforeCreates = tenantSnapshot(sqlite, TENANT_B);
      const aBeforeCreates = tenantCounts(sqlite, TENANT_A);
      const nonD1BeforeCreates = nonD1Snapshot(archive, referenceData, queue, coordinators);
      const createdScheduleIds = [];
      for (const probe of createProbes) {
        const result = await executeProbe(probe, env, verification);
        expect(result.status, `${probe.key}: ${result.body}`).toBe(probe.expectedStatus);
        expect(result.foreignMarkerCount, probe.key).toBe(0);
        if (probe.key === "POST /api/v1/scheduled-exports") {
          const body = JSON.parse(result.body);
          const scheduleId = body?.data?.schedule?.scheduleId;
          expect(typeof scheduleId).toBe("string");
          createdScheduleIds.push(scheduleId);
        }
        expect(tenantSnapshot(sqlite, TENANT_B), `${probe.key} changed tenant B`).toEqual(
          tenantBBeforeCreates,
        );
      }

      expect(countDeltas(aBeforeCreates, tenantCounts(sqlite, TENANT_A))).toEqual({
        alert_channel: 1,
        alert_rule: 2,
        domain_dns_snapshot: 1,
        domain_dns_snapshot_record: 12,
        export_schedule: 1,
        ingest_address: 1,
        monitored_domain: 1,
      });
      expect(nonD1Snapshot(archive, referenceData, queue, coordinators)).toEqual({
        ...nonD1BeforeCreates,
        durableObjects: { totalCalls: 1, tenantACalls: 1, tenantBCalls: 0 },
      });
      expect(email.send).not.toHaveBeenCalled();
      expect(createdScheduleIds).toHaveLength(1);

      teardownSyntheticState(sqlite, archive, referenceData, queue, coordinators);
      expect(totalTenantRows(sqlite)).toBe(0);
      expect(archive.cardinality()).toBe(0);
      expect(referenceData.cardinality()).toBe(0);
      expect(queue.cardinality()).toBe(0);
      expect(coordinators.cardinality()).toBe(0);
    } finally {
      if (sqlite.isOpen) {
        teardownSyntheticState(sqlite, archive, referenceData, queue, coordinators);
        sqlite.close();
      }
    }

    expect(() => sqlite.prepare("SELECT 1")).toThrow(/database is not open/u);
  });
});

function foreignAndCollectionProbes(ids) {
  const probes = [
    get("/api/v1/overview", 200),
    get(`/api/v1/reports?policyDomain=${SHARED_DOMAIN}`, 200),
    foreignGet(`/api/v1/reports/${ids.foreignReportId}`, `/api/v1/reports/${ABSENT_ID}`),
    foreignGet(`/api/v1/reports/${ids.foreignReportId}/raw`, `/api/v1/reports/${ABSENT_ID}/raw`),
    foreignGet(
      `/api/v1/reports/${ids.foreignReportId}/evidence`,
      `/api/v1/reports/${ABSENT_ID}/evidence`,
    ),
    foreignGet(
      `/api/v1/reports/${ids.foreignReportId}/object-metadata`,
      `/api/v1/reports/${ABSENT_ID}/object-metadata`,
    ),
    foreignJson(
      "PUT",
      `/api/v1/reports/${ids.foreignReportId}/authenticity-override`,
      `/api/v1/reports/${ABSENT_ID}/authenticity-override`,
      { decision: "exclude", reason: "Synthetic review." },
    ),
    foreignRequest(
      "DELETE",
      `/api/v1/reports/${ids.foreignReportId}/authenticity-override`,
      `/api/v1/reports/${ABSENT_ID}/authenticity-override`,
    ),
    filteredRequest(
      "DELETE",
      `/api/v1/failure-reports?policyDomain=${FOREIGN_DOMAIN}`,
      `/api/v1/failure-reports?policyDomain=${ABSENT_DOMAIN}`,
      200,
      [FOREIGN_DOMAIN, ABSENT_DOMAIN],
    ),
    foreignGet(
      `/api/v1/failure-reports/${ids.foreignFailureReportId}`,
      `/api/v1/failure-reports/${ABSENT_ID}`,
    ),
    foreignRequest(
      "DELETE",
      `/api/v1/failure-reports/${ids.foreignFailureReportId}`,
      `/api/v1/failure-reports/${ABSENT_ID}`,
    ),
    rawProbe(
      "/api/v1/reports/import",
      `/api/v1/reports/import?policyDomain=${FOREIGN_DOMAIN}`,
      `/api/v1/reports/import?policyDomain=${ABSENT_DOMAIN}`,
      400,
      [FOREIGN_DOMAIN, ABSENT_DOMAIN],
    ),
    foreignJson(
      "POST",
      "/api/v1/reports/reprocess",
      "/api/v1/reports/reprocess",
      { reportId: ids.foreignReportId },
      { reportId: ABSENT_ID },
    ),
    get(`/api/v1/assessments?policyDomain=${SHARED_DOMAIN}`, 200),
    foreignGet(
      `/api/v1/assessments/${ids.foreignAssessmentId}`,
      `/api/v1/assessments/${ABSENT_ID}`,
    ),
    get("/api/v1/export?resource=reports&format=json", 200),
    get("/api/v1/scheduled-exports", 200),
    foreignGet(
      `/api/v1/scheduled-exports/${FOREIGN_SCHEDULE}`,
      "/api/v1/scheduled-exports/absent-schedule",
      [FOREIGN_SCHEDULE, "absent-schedule"],
    ),
    foreignJson(
      "PATCH",
      `/api/v1/scheduled-exports/${FOREIGN_SCHEDULE}`,
      "/api/v1/scheduled-exports/absent-schedule",
      { enabled: false },
      undefined,
      [FOREIGN_SCHEDULE, "absent-schedule"],
    ),
    foreignRequest(
      "DELETE",
      `/api/v1/scheduled-exports/${FOREIGN_SCHEDULE}`,
      "/api/v1/scheduled-exports/absent-schedule",
      [FOREIGN_SCHEDULE, "absent-schedule"],
    ),
    foreignGet(
      `/api/v1/scheduled-exports/${FOREIGN_SCHEDULE}/artifacts/${FOREIGN_ARTIFACT}`,
      "/api/v1/scheduled-exports/absent-schedule/artifacts/absent-artifact",
      [FOREIGN_SCHEDULE, FOREIGN_ARTIFACT, "absent-schedule", "absent-artifact"],
    ),
    get(`/api/v1/report-surface?policyDomain=${SHARED_DOMAIN}`, 200),
    get(`/api/v1/assessment-surface?policyDomain=${SHARED_DOMAIN}&rangeDays=7`, 200),
    get("/api/v1/sources", 200),
    get("/api/v1/sources/onboarding", 200),
    foreignJson(
      "PATCH",
      `/api/v1/sources/${FOREIGN_SOURCE}/onboarding`,
      `/api/v1/sources/${ABSENT_SOURCE}/onboarding`,
      { kind: "reject" },
      undefined,
      [FOREIGN_SOURCE, ABSENT_SOURCE],
    ),
    foreignGet(`/api/v1/sources/${FOREIGN_SOURCE}`, `/api/v1/sources/${ABSENT_SOURCE}`, [
      FOREIGN_SOURCE,
      ABSENT_SOURCE,
    ]),
    foreignJson(
      "PATCH",
      `/api/v1/sources/${FOREIGN_SOURCE}`,
      `/api/v1/sources/${ABSENT_SOURCE}`,
      { decision: "approved" },
      undefined,
      [FOREIGN_SOURCE, ABSENT_SOURCE],
    ),
    filteredJson(
      "/api/v1/sources/decisions",
      { sourceIps: [FOREIGN_SOURCE], decision: "approved" },
      { sourceIps: [ABSENT_SOURCE], decision: "approved" },
      200,
      [FOREIGN_SOURCE, ABSENT_SOURCE],
    ),
    foreignGet(
      `/api/v1/sources/${FOREIGN_SOURCE}/history`,
      `/api/v1/sources/${ABSENT_SOURCE}/history`,
      [FOREIGN_SOURCE, ABSENT_SOURCE],
    ),
    foreignGet(
      `/api/v1/sources/${FOREIGN_SOURCE}/observations`,
      `/api/v1/sources/${ABSENT_SOURCE}/observations`,
      [FOREIGN_SOURCE, ABSENT_SOURCE],
    ),
    get(`/api/v1/tls?policyDomain=${FOREIGN_DOMAIN}&rangeDays=7`, 200),
    foreignGet(
      `/api/v1/mta-sts/preview?policyDomain=${FOREIGN_DOMAIN}`,
      `/api/v1/mta-sts/preview?policyDomain=${ABSENT_DOMAIN}`,
      [FOREIGN_DOMAIN, ABSENT_DOMAIN],
    ),
    get("/api/v1/domains", 200),
    foreignGet(`/api/v1/domains/${FOREIGN_DOMAIN}`, `/api/v1/domains/${ABSENT_DOMAIN}`, [
      FOREIGN_DOMAIN,
      ABSENT_DOMAIN,
    ]),
    foreignJson(
      "PATCH",
      `/api/v1/domains/${FOREIGN_DOMAIN}`,
      `/api/v1/domains/${ABSENT_DOMAIN}`,
      { isActive: false },
      undefined,
      [FOREIGN_DOMAIN, ABSENT_DOMAIN],
    ),
    foreignRequest(
      "DELETE",
      `/api/v1/domains/${FOREIGN_DOMAIN}`,
      `/api/v1/domains/${ABSENT_DOMAIN}`,
      [FOREIGN_DOMAIN, ABSENT_DOMAIN],
    ),
    foreignRequest(
      "POST",
      `/api/v1/domains/${FOREIGN_DOMAIN}/verify`,
      `/api/v1/domains/${ABSENT_DOMAIN}/verify`,
      [FOREIGN_DOMAIN, ABSENT_DOMAIN],
    ),
    foreignGet(`/api/v1/domains/${FOREIGN_DOMAIN}/exit`, `/api/v1/domains/${ABSENT_DOMAIN}/exit`, [
      FOREIGN_DOMAIN,
      ABSENT_DOMAIN,
    ]),
    get("/api/v1/alerts/rules", 200),
    foreignJson(
      "PATCH",
      `/api/v1/alerts/rules/${ids.foreignRuleId}`,
      `/api/v1/alerts/rules/${ABSENT_ID}`,
      { enabled: false },
    ),
    get("/api/v1/alerts/channels", 200),
    foreignRequest(
      "DELETE",
      `/api/v1/alerts/channels/${CREATED_CHANNEL}`,
      "/api/v1/alerts/channels/absent-channel",
      [CREATED_CHANNEL, "absent-channel"],
    ),
    foreignRequest(
      "POST",
      `/api/v1/alerts/channels/${CREATED_CHANNEL}/test`,
      "/api/v1/alerts/channels/absent-channel/test",
      [CREATED_CHANNEL, "absent-channel"],
    ),
    get("/api/v1/alerts/history", 200),
    get("/api/v1/alerts/digests", 200),
    get("/api/v1/rollout", 200),
    get("/api/v1/diagnostics", 200),
  ];
  return alignToInventory(probes, false);
}

function createOnlyProbes() {
  return alignToInventory(
    [
      jsonProbe("POST", "/api/v1/assessments", { policyDomain: FOREIGN_DOMAIN }, 202),
      jsonProbe(
        "POST",
        "/api/v1/scheduled-exports",
        {
          scope: { kind: "all-domains" },
          cadence: { unit: "day", interval: 1, atUtc: "00:00" },
          anchorAt: ANCHOR,
          enabled: true,
          emailChannelId: SHARED_CHANNEL,
        },
        201,
      ),
      jsonProbe("POST", "/api/v1/domains", { domain: CREATED_DOMAIN, ingestMode: "central" }, 201),
      jsonProbe(
        "POST",
        "/api/v1/alerts/channels",
        {
          channelId: CREATED_CHANNEL,
          kind: "webhook",
          target: "https://local-proof.example.com/hook",
        },
        201,
      ),
      jsonProbe("POST", "/api/v1/alerts/template-trigger", { template: "new-sender" }, 404),
    ],
    true,
  );
}

function alignToInventory(probes, blocked) {
  const byKey = new Map(probes.map((probe) => [probe.key, probe]));
  const duplicateKeys = probes
    .map(({ key }) => key)
    .filter((key, index, keys) => keys.indexOf(key) !== index);
  const selected = routeInventory.filter((route) =>
    blocked ? route.probe === "blocked-contract" : route.probe !== "blocked-contract",
  );
  expect(new Set(byKey.keys()).size, JSON.stringify(duplicateKeys)).toBe(probes.length);
  expect([...byKey.keys()].sort()).toEqual(selected.map(routeKey).sort());
  return selected.map((route) => byKey.get(routeKey(route)));
}

function get(path, expectedStatus) {
  return probe("GET", path, expectedStatus);
}

function foreignGet(path, absentPath, identifiers = []) {
  return foreignRequest("GET", path, absentPath, identifiers);
}

function foreignRequest(method, path, absentPath, identifiers = []) {
  return {
    ...probe(method, path, 404),
    absent: () => request(method, absentPath),
    normalizedIdentifiers: identifiers,
  };
}

function foreignJson(method, path, absentPath, body, absentBody = body, identifiers = []) {
  return {
    ...jsonProbe(method, path, body, 404),
    absent: () => request(method, absentPath, absentBody),
    normalizedIdentifiers: identifiers,
  };
}

function filteredRequest(method, path, absentPath, expectedStatus, identifiers) {
  return {
    ...probe(method, path, expectedStatus),
    absent: () => request(method, absentPath),
    normalizedIdentifiers: identifiers,
  };
}

function filteredJson(path, body, absentBody, expectedStatus, identifiers) {
  return {
    ...jsonProbe("POST", path, body, expectedStatus),
    absent: () => request("POST", path, absentBody),
    normalizedIdentifiers: identifiers,
  };
}

function rawProbe(keyPath, path, absentPath, expectedStatus, identifiers) {
  return {
    key: `POST ${keyPath}`,
    expectedStatus,
    make: () => rawRequest(path),
    absent: () => rawRequest(absentPath),
    normalizedIdentifiers: identifiers,
  };
}

function probe(method, path, expectedStatus) {
  return {
    key: `${method} ${routePath(path)}`,
    expectedStatus,
    make: () => request(method, path),
    normalizedIdentifiers: [],
  };
}

function jsonProbe(method, path, body, expectedStatus) {
  return {
    ...probe(method, path, expectedStatus),
    make: () => request(method, path, body),
  };
}

function routePath(path) {
  const pathname = new URL(path, "https://dashboard.example.invalid").pathname;
  if (API_V1_ROUTES.some((route) => route.path === pathname)) return pathname;
  return pathname
    .replace(/^\/api\/v1\/reports\/\d+(?=\/|$)/u, "/api/v1/reports/:reportId")
    .replace(/^\/api\/v1\/failure-reports\/\d+$/u, "/api/v1/failure-reports/:reportId")
    .replace(/^\/api\/v1\/assessments\/\d+$/u, "/api/v1/assessments/:runId")
    .replace(
      /^\/api\/v1\/scheduled-exports\/[^/]+\/artifacts\/[^/]+$/u,
      "/api/v1/scheduled-exports/:scheduleId/artifacts/:artifactId",
    )
    .replace(/^\/api\/v1\/scheduled-exports\/[^/]+$/u, "/api/v1/scheduled-exports/:scheduleId")
    .replace(/^\/api\/v1\/sources\/[^/]+\/onboarding$/u, "/api/v1/sources/:sourceIp/onboarding")
    .replace(/^\/api\/v1\/sources\/[^/]+\/history$/u, "/api/v1/sources/:sourceIp/history")
    .replace(/^\/api\/v1\/sources\/[^/]+\/observations$/u, "/api/v1/sources/:sourceIp/observations")
    .replace(/^\/api\/v1\/sources\/[^/]+$/u, "/api/v1/sources/:sourceIp")
    .replace(/^\/api\/v1\/domains\/[^/]+\/verify$/u, "/api/v1/domains/:domain/verify")
    .replace(/^\/api\/v1\/domains\/[^/]+\/exit$/u, "/api/v1/domains/:domain/exit")
    .replace(/^\/api\/v1\/domains\/[^/]+$/u, "/api/v1/domains/:domain")
    .replace(/^\/api\/v1\/alerts\/rules\/\d+$/u, "/api/v1/alerts/rules/:ruleId")
    .replace(
      /^\/api\/v1\/alerts\/channels\/[^/]+\/test$/u,
      "/api/v1/alerts/channels/:channelId/test",
    )
    .replace(/^\/api\/v1\/alerts\/channels\/[^/]+$/u, "/api/v1/alerts/channels/:channelId");
}

function request(method, path, body) {
  const serializedBody = body === undefined ? undefined : JSON.stringify(body);
  return new Request(new URL(path, "https://dashboard.example.invalid"), {
    method,
    headers: {
      "cf-access-jwt-assertion": "synthetic-access-token",
      ...(serializedBody === undefined
        ? {}
        : {
            "content-length": String(new TextEncoder().encode(serializedBody).byteLength),
            "content-type": "application/json",
          }),
    },
    ...(serializedBody === undefined ? {} : { body: serializedBody }),
  });
}

function rawRequest(path) {
  return new Request(new URL(path, "https://dashboard.example.invalid"), {
    method: "POST",
    headers: {
      "cf-access-jwt-assertion": "synthetic-access-token",
      "content-length": "11",
      "content-type": "application/xml",
    },
    body: "<feedback/>",
  });
}

async function executeProbe(probe, env, verification) {
  return executeRequest(probe.make(), env, verification);
}

async function executeRequest(input, env, verification) {
  const response = await handleAppRequest(input, env, verification);
  const body = await response.text();
  return {
    status: response.status,
    body,
    foreignMarkerCount: body.split(FOREIGN_MARKER).length - 1,
  };
}

function normalizeIdentifiers(body, identifiers = []) {
  let normalized = body;
  for (const identifier of identifiers) {
    normalized = normalized.replaceAll(String(identifier), "<resource>");
  }
  return normalized;
}

function migratedDatabase() {
  const sqlite = new DatabaseSync(":memory:");
  for (const migration of readdirSync("migrations")
    .filter((name) => name.endsWith(".sql"))
    .sort()) {
    sqlite.exec(readFileSync(`migrations/${migration}`, "utf8"));
  }
  sqlite.exec("PRAGMA foreign_keys = ON");
  return sqlite;
}

function d1Database(sqlite) {
  return {
    prepare(sql) {
      let bindings = [];
      const statement = {
        bind(...values) {
          bindings = values;
          return statement;
        },
        async first(column) {
          const row = sqlite.prepare(sql).get(...bindings) ?? null;
          return column === undefined ? row : (row?.[column] ?? null);
        },
        async all() {
          return d1Result(sqlite.prepare(sql).all(...bindings));
        },
        async run() {
          if (/\bRETURNING\b/iu.test(sql)) {
            const rows = sqlite.prepare(sql).all(...bindings);
            return d1Result(rows, rows.length);
          }
          const result = sqlite.prepare(sql).run(...bindings);
          return d1Result([], Number(result.changes), Number(result.lastInsertRowid));
        },
      };
      return statement;
    },
    async batch(statements) {
      sqlite.exec("BEGIN");
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.run());
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

function d1Result(results, changes = 0, lastRowId = 0) {
  return {
    success: true,
    results,
    meta: {
      changes,
      last_row_id: lastRowId,
      changed_db: changes > 0,
      duration: 0,
      rows_read: results.length,
      rows_written: changes,
      size_after: 0,
    },
  };
}

function memoryBucket() {
  const objects = new Map();
  const writes = { put: 0, delete: 0 };
  return {
    async put(key, value, options = {}) {
      writes.put += 1;
      const bytes = await bytesOf(value);
      objects.set(key, { bytes, customMetadata: options.customMetadata });
      return { key, size: bytes.byteLength };
    },
    async get(key) {
      const object = objects.get(key);
      if (object === undefined) return null;
      return {
        key,
        size: object.bytes.byteLength,
        customMetadata: object.customMetadata,
        body: new Blob([object.bytes]).stream(),
      };
    },
    async head(key) {
      const object = objects.get(key);
      return object === undefined
        ? null
        : {
            key,
            size: object.bytes.byteLength,
            customMetadata: object.customMetadata,
            httpMetadata: {},
          };
    },
    async delete(key) {
      writes.delete += 1;
      objects.delete(key);
    },
    async list() {
      return {
        objects: [...objects].map(([key, value]) => ({ key, size: value.bytes.byteLength })),
        truncated: false,
      };
    },
    cardinality: () => objects.size,
    snapshot: () => ({ objects: objects.size, ...writes }),
    clear() {
      objects.clear();
      writes.put = 0;
      writes.delete = 0;
    },
  };
}

async function bytesOf(value) {
  if (typeof value === "string") return new TextEncoder().encode(value);
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (value instanceof ReadableStream)
    return new Uint8Array(await new Response(value).arrayBuffer());
  if (value instanceof Blob) return new Uint8Array(await value.arrayBuffer());
  throw new Error("unsupported synthetic R2 value");
}

function recordingQueue() {
  const messages = [];
  return {
    send(message) {
      messages.push(structuredClone(message));
      return Promise.resolve();
    },
    cardinality: () => messages.length,
    snapshot: () => ({ messages: messages.length }),
    clear: () => messages.splice(0),
  };
}

function recordingCoordinatorNamespace() {
  const calls = [];
  return {
    getByName(tenantId) {
      return {
        enqueueSubject(kind, subject) {
          calls.push({ tenantId, kind, subject });
          return Promise.resolve({ enqueued: true, state: "queued", scheduledFor: Date.now() });
        },
      };
    },
    cardinality: () => calls.length,
    snapshot: () => ({
      totalCalls: calls.length,
      tenantACalls: calls.filter((call) => call.tenantId === TENANT_A).length,
      tenantBCalls: calls.filter((call) => call.tenantId === TENANT_B).length,
    }),
    clear: () => calls.splice(0),
  };
}

function seedTwoTenants(sqlite) {
  const insertTenant = sqlite.prepare(
    "INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)",
  );
  insertTenant.run(TENANT_A, "Synthetic tenant A", NOW);
  insertTenant.run(TENANT_B, "Synthetic tenant B", NOW);

  seedDomain(sqlite, TENANT_A, SHARED_DOMAIN, "own-marker");
  seedDomain(sqlite, TENANT_B, SHARED_DOMAIN, FOREIGN_MARKER);
  seedDomain(sqlite, TENANT_B, FOREIGN_DOMAIN, FOREIGN_MARKER);
  seedDomain(sqlite, TENANT_B, CREATED_DOMAIN, FOREIGN_MARKER);

  const ownReportId = seedReport(sqlite, TENANT_A, "dmarc-aggregate", SHARED_DOMAIN, "own-marker");
  const foreignReportId = seedReport(
    sqlite,
    TENANT_B,
    "dmarc-aggregate",
    FOREIGN_DOMAIN,
    FOREIGN_MARKER,
  );
  const foreignFailureReportId = seedReport(
    sqlite,
    TENANT_B,
    "dmarc-failure",
    FOREIGN_DOMAIN,
    `${FOREIGN_MARKER}-failure`,
  );
  sqlite
    .prepare(
      `INSERT INTO dmarc_failure_report (
        tenant_id, report_id, feedback_type, auth_failure, schema_generation
      ) VALUES (?, ?, 'auth-failure', 'dkim', 'rfc9991')`,
    )
    .run(TENANT_B, foreignFailureReportId);

  const ownAssessmentId = seedAssessment(sqlite, TENANT_A, SHARED_DOMAIN, "own-marker");
  const foreignAssessmentId = seedAssessment(sqlite, TENANT_B, FOREIGN_DOMAIN, FOREIGN_MARKER);
  seedSource(sqlite, TENANT_A, SHARED_SOURCE, "own-marker");
  seedSource(sqlite, TENANT_B, SHARED_SOURCE, FOREIGN_MARKER);
  seedSource(sqlite, TENANT_B, FOREIGN_SOURCE, FOREIGN_MARKER);
  seedMtaPolicy(sqlite, TENANT_A, SHARED_DOMAIN, "own-marker");
  seedMtaPolicy(sqlite, TENANT_B, SHARED_DOMAIN, FOREIGN_MARKER);
  seedMtaPolicy(sqlite, TENANT_B, FOREIGN_DOMAIN, FOREIGN_MARKER);

  seedChannel(sqlite, TENANT_A, SHARED_CHANNEL, "email", 1, "own-marker@example.invalid");
  seedChannel(sqlite, TENANT_B, SHARED_CHANNEL, "email", 1, `${FOREIGN_MARKER}@example.invalid`);
  seedChannel(
    sqlite,
    TENANT_B,
    CREATED_CHANNEL,
    "webhook",
    0,
    `https://${FOREIGN_MARKER}.example.invalid/proof`,
  );

  const ownRuleId = seedRule(sqlite, TENANT_A, "own-marker");
  const foreignRuleId = seedRule(sqlite, TENANT_B, FOREIGN_MARKER);
  sqlite
    .prepare(
      `INSERT INTO alert_event (
        tenant_id, alert_rule_id, domain, event_type, severity, detail,
        created_at, event_key, delivery_state
      ) VALUES (?, ?, ?, 'new-sender', 'warn', ?, ?, ?, 'pending')`,
    )
    .run(TENANT_B, foreignRuleId, FOREIGN_DOMAIN, FOREIGN_MARKER, NOW, FOREIGN_MARKER);

  seedSchedule(sqlite, TENANT_A, SHARED_SCHEDULE, SHARED_CHANNEL);
  seedSchedule(sqlite, TENANT_B, SHARED_SCHEDULE, SHARED_CHANNEL);
  seedSchedule(sqlite, TENANT_B, FOREIGN_SCHEDULE, SHARED_CHANNEL);
  const foreignPeriodKey = `${NOW}/${NOW}`;
  sqlite
    .prepare(
      `INSERT INTO export_run (
        tenant_id, schedule_id, period_key, period_start, period_end, state,
        claimed_at, completed_at
      ) VALUES (?, ?, ?, ?, ?, 'completed', ?, ?)`,
    )
    .run(TENANT_B, FOREIGN_SCHEDULE, foreignPeriodKey, NOW, NOW, NOW, NOW);
  sqlite
    .prepare(
      `INSERT INTO export_artifact (
        tenant_id, artifact_id, schedule_id, period_key, kind, r2_key,
        filename, content_type, byte_length, created_at
      ) VALUES (?, ?, ?, ?, 'json', ?, ?, 'application/json', 2, ?)`,
    )
    .run(
      TENANT_B,
      FOREIGN_ARTIFACT,
      FOREIGN_SCHEDULE,
      foreignPeriodKey,
      `exports/${FOREIGN_MARKER}`,
      `${FOREIGN_MARKER}.json`,
      NOW,
    );

  return {
    ownReportId,
    foreignReportId,
    foreignFailureReportId,
    ownAssessmentId,
    foreignAssessmentId,
    ownRuleId,
    foreignRuleId,
  };
}

function seedDomain(sqlite, tenantId, domain, marker) {
  const token = createHash("sha256")
    .update(`${tenantId}:${domain}:${marker}`)
    .digest("hex")
    .slice(0, 48);
  sqlite
    .prepare(
      `INSERT INTO monitored_domain (
        tenant_id, domain, added_at, ingest_mode, report_token, is_active
      ) VALUES (?, ?, ?, 'central', ?, 1)`,
    )
    .run(tenantId, domain, NOW, token);
}

function seedReport(sqlite, tenantId, type, domain, marker) {
  return Number(
    sqlite
      .prepare(
        `INSERT INTO report (
          tenant_id, report_type, reporter_org, reporter_email, external_report_id,
          policy_domain, period_start, period_end, r2_key, schema_generation,
          received_at, record_count
        ) VALUES (?, ?, ?, ?, ?, ?, 1, 2, ?, ?, ?, 0)`,
      )
      .run(
        tenantId,
        type,
        marker,
        `${marker}@example.invalid`,
        `${marker}-external`,
        domain,
        `raw/${type}/2026-08-23/01K3C000000000000000000000.xml`,
        type === "dmarc-failure" ? "rfc9991" : "rfc9990",
        NOW,
      ).lastInsertRowid,
  );
}

function seedAssessment(sqlite, tenantId, domain, marker) {
  const id = Number(
    sqlite
      .prepare(
        `INSERT INTO assessment_run (
          tenant_id, domain, started_at, finished_at, score, grade, outcome
        ) VALUES (?, ?, ?, ?, 80, 'B', 'complete')`,
      )
      .run(tenantId, domain, NOW, NOW).lastInsertRowid,
  );
  sqlite
    .prepare(
      `INSERT INTO assessment_finding (
        tenant_id, assessment_run_id, check_id, status, severity, detail
      ) VALUES (?, ?, 'synthetic-check', 'warn', 'warn', ?)`,
    )
    .run(tenantId, id, marker);
  return id;
}

function seedSource(sqlite, tenantId, ip, marker) {
  sqlite
    .prepare(
      `INSERT INTO source (tenant_id, ip, ptr, first_seen, last_seen)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(tenantId, ip, `${marker}.example.invalid`, NOW, NOW);
}

function seedMtaPolicy(sqlite, tenantId, domain, marker) {
  sqlite
    .prepare(
      `INSERT INTO mta_sts_policy (
        tenant_id, domain, policy_id, mode, mx_patterns, max_age, published_at
      ) VALUES (?, ?, ?, 'testing', '[]', 86400, ?)`,
    )
    .run(tenantId, domain, marker, NOW);
}

function seedChannel(sqlite, tenantId, channelId, kind, enabled, target) {
  sqlite
    .prepare(
      `INSERT INTO alert_channel (
        tenant_id, channel_id, kind, enabled, target, created_at
      ) VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(tenantId, channelId, kind, enabled, target, NOW);
}

function seedRule(sqlite, tenantId, marker) {
  const config = JSON.stringify({
    configVersion: 1,
    severity: "warn",
    delivery: "digest",
    scope: "all",
    channelIds: [SHARED_CHANNEL],
    threshold: 1,
    evaluationIntervalSeconds: 60,
    dedupeWindowSeconds: 60,
    baselineWindowDays: null,
    comparisonWindowDays: null,
    suppressions: [],
    parameters: { marker, severity: "warn" },
  });
  return Number(
    sqlite
      .prepare(
        `INSERT INTO alert_rule (
          tenant_id, rule_type, config_json, is_enabled, created_at, updated_at
        ) VALUES (?, 'new-sender', ?, 1, ?, ?)`,
      )
      .run(tenantId, config, NOW, NOW).lastInsertRowid,
  );
}

function seedSchedule(sqlite, tenantId, scheduleId, channelId) {
  sqlite
    .prepare(
      `INSERT INTO export_schedule (
        tenant_id, schedule_id, scope_kind, cadence_unit, cadence_interval,
        at_utc, anchor_at, enabled, email_channel_id, created_at, updated_at
      ) VALUES (?, ?, 'all-domains', 'day', 1, '00:00', ?, 1, ?, ?, ?)`,
    )
    .run(tenantId, scheduleId, ANCHOR, channelId, NOW, NOW);
}

function sideEffectSnapshot(sqlite, archive, referenceData, queue, coordinators) {
  return {
    tenantA: tenantSnapshot(sqlite, TENANT_A),
    tenantB: tenantSnapshot(sqlite, TENANT_B),
    ...nonD1Snapshot(archive, referenceData, queue, coordinators),
  };
}

function nonD1Snapshot(archive, referenceData, queue, coordinators) {
  return {
    r2: {
      archive: archive.snapshot(),
      referenceData: referenceData.snapshot(),
    },
    queue: queue.snapshot(),
    durableObjects: coordinators.snapshot(),
  };
}

function tenantSnapshot(sqlite, tenantId) {
  const snapshot = {};
  for (const table of tenantTables(sqlite)) {
    const order = sqlite
      .prepare(`PRAGMA table_info(${quotedIdentifier(table)})`)
      .all()
      .map(({ name }) => quotedIdentifier(name))
      .join(", ");
    const rows = sqlite
      .prepare(`SELECT * FROM ${quotedIdentifier(table)} WHERE tenant_id = ? ORDER BY ${order}`)
      .all(tenantId);
    const encoded = JSON.stringify(rows);
    snapshot[table] = {
      count: rows.length,
      bytes: new TextEncoder().encode(encoded).byteLength,
      digest: createHash("sha256").update(encoded).digest("hex"),
    };
  }
  return snapshot;
}

function tenantCounts(sqlite, tenantId) {
  return Object.fromEntries(
    tenantTables(sqlite).map((table) => [
      table,
      Number(
        sqlite
          .prepare(`SELECT COUNT(*) AS count FROM ${quotedIdentifier(table)} WHERE tenant_id = ?`)
          .get(tenantId).count,
      ),
    ]),
  );
}

function countDeltas(before, after) {
  return Object.fromEntries(
    Object.keys(after)
      .map((table) => [table, after[table] - before[table]])
      .filter(([, delta]) => delta !== 0),
  );
}

function tenantTables(sqlite) {
  return sqlite
    .prepare(
      `SELECT m.name
       FROM sqlite_schema AS m
       WHERE m.type = 'table'
         AND EXISTS (
           SELECT 1 FROM pragma_table_info(m.name) WHERE name = 'tenant_id'
         )
       ORDER BY m.name`,
    )
    .all()
    .map(({ name }) => name);
}

function totalTenantRows(sqlite) {
  return tenantTables(sqlite).reduce(
    (total, table) =>
      total +
      Number(
        sqlite.prepare(`SELECT COUNT(*) AS count FROM ${quotedIdentifier(table)}`).get().count,
      ),
    0,
  );
}

function quotedIdentifier(value) {
  return `"${value.replaceAll('"', '""')}"`;
}

function teardownSyntheticState(sqlite, archive, referenceData, queue, coordinators) {
  sqlite.exec("PRAGMA foreign_keys = OFF");
  for (const table of tenantTables(sqlite)) {
    sqlite.exec(`DELETE FROM ${quotedIdentifier(table)}`);
  }
  sqlite.exec("PRAGMA foreign_keys = ON");
  archive.clear();
  referenceData.clear();
  queue.clear();
  coordinators.clear();
}
