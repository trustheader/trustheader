import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it, vi } from "vitest";

import { API_V1_ROUTES } from "../../../src/api/routes";
import { createArchiveMetadata } from "../../../src/storage/archive";
import { createProcessorHandler } from "../../../src/workers/processor";
import { handleAppRequest, PendingChangeDetector } from "../../../src/workers/app";
import { CHANGE_ACCESS, READ_ACCESS } from "../../api/route-access";
import { loadMigrations } from "../../support/migrated-database";
import { routeInventory, routeKey } from "../wave17-tenant-isolation/route-inventory.mjs";

const TENANT_A = "synthetic-tenant-a";
const TENANT_B = "synthetic-tenant-b";
const FOREIGN_SYNTHETIC_OBJECT_KEY = "raw/unknown/2026-08-23/01K3C000000000000000000001.eml";
const ABSENT_SYNTHETIC_OBJECT_KEY = "raw/unknown/2026-08-23/01K3C000000000000000000002.eml";
const SHARED_DOMAIN = "shared.example.invalid";
const FOREIGN_DOMAIN = "foreign-only.example.invalid";
const CREATED_DOMAIN = "created.example.invalid";
const ABSENT_DOMAIN = "absent.example.invalid";
const SHARED_SOURCE = "192.0.2.10";
const FOREIGN_SOURCE = "192.0.2.20";
const ABSENT_SOURCE = "192.0.2.250";
const COLLISION_SOURCE = "192.0.2.30";
const SHARED_CHANNEL = "schedule-channel";
const CREATED_CHANNEL = "created-channel";
const SHARED_SCHEDULE = "shared-schedule";
const FOREIGN_SCHEDULE = "foreign-schedule";
const FOREIGN_ARTIFACT = "foreign-artifact";
const FOREIGN_INCIDENT = "foreign-incident";
const ABSENT_ID = 9_999_999;
const FOREIGN_CHANGE = "01K3C000000000000000000001";
const ABSENT_CHANGE = "01K3C000000000000000000002";
const FOREIGN_RELAY_CREDENTIAL = "foreign-marker-relay-credential";
const ABSENT_RELAY_CREDENTIAL = "absent-relay-credential";
const NOW = "2026-08-23T12:00:00.000Z";
const ANCHOR = "2026-08-23T00:00:00.000Z";
const FOREIGN_MARKER = "foreign-marker";
const FOREIGN_CORRESPONDENT = `${FOREIGN_MARKER}.example.invalid`;

describe("Wave 20 exhaustive applied tenant-isolation proof", () => {
  async function fixture() {
    const sqlite = migratedDatabase();
    const database = d1Database(sqlite);
    const archive = memoryBucket();
    const referenceData = memoryBucket();
    const queue = recordingQueue();
    const coordinators = recordingCoordinatorNamespace();
    const email = { send: vi.fn(() => Promise.resolve()) };
    const reportAuthDns = {
      applyExactValue: vi.fn(() => Promise.resolve({ status: "verified" })),
      readBack: vi.fn(() => Promise.resolve({ status: "verified", values: [] })),
      proofScratchWrite: vi.fn(() => Promise.resolve({ status: "verified" })),
      proofTeardown: vi.fn(() => Promise.resolve({ status: "verified" })),
      proofHostedSpfFixtureTeardown: vi.fn(() => Promise.resolve({ status: "verified" })),
    };
    const identifiers = seedTwoTenants(sqlite);
    await archive.put("foreign-object", "foreign archive object");

    const env = {
      ACCESS_TEAM_DOMAIN: "https://synthetic-team.cloudflareaccess.com",
      ACCESS_POLICY_AUD: "a".repeat(32),
      ACCESS_ADMIN_IDENTITIES: "synthetic-operator@example.invalid",
      ALERT_CHANNEL_APPROVED_HOSTS: '["local-proof.example.com"]',
      APPLICATION_BASE_URL: "https://dashboard.example.invalid",
      ARCHIVE: archive,
      CACHE: memoryKv(),
      REFERENCE_DATA: referenceData,
      DB: database,
      DEFAULT_TENANT_ID: TENANT_A,
      DNS_RESOLVER_PRIMARY: "https://resolver-primary.example.invalid/dns-query",
      DNS_RESOLVER_SECONDARY: "https://resolver-secondary.example.invalid/dns-query",
      EMAIL: email,
      INGEST_QUEUE: queue,
      MAX_RAW_REPORT_BYTES: "1048576",
      NOTIFICATION_FROM_ADDRESS: "alerts@reports.example.invalid",
      PENDING_CHANGES_WORKFLOW: {
        create: () => Promise.resolve(),
        get: () => Promise.resolve({ sendEvent: () => Promise.resolve() }),
      },
      REPORTING_DOMAIN: "reports.example.invalid",
      REPORT_AUTH_DNS: reportAuthDns,
      TENANT_COORDINATOR: coordinators,
      WEBHOOK_SIGNING_SECRET: "synthetic-signing-secret",
      AUTHENTICATED_API_RATE_LIMITER: {
        getByName: () => ({
          admit: () => Promise.resolve({ admitted: true, retryAfterSeconds: 0 }),
        }),
      },
    };
    const verification = {
      verifyToken: () =>
        Promise.resolve({
          sub: "synthetic-operator",
          email: "synthetic-operator@example.invalid",
        }),
    };
    return {
      sqlite,
      archive,
      referenceData,
      queue,
      coordinators,
      email,
      reportAuthDns,
      identifiers,
      env,
      verification,
    };
  }

  it.each([
    ["viewer", 64],
    ["operator", 118],
    ["admin", 133],
  ])("checks every route as %s", async (role, count) => {
    const {
      sqlite,
      archive,
      referenceData,
      queue,
      coordinators,
      email,
      reportAuthDns,
      identifiers,
      env,
      verification,
    } = await fixture();
    try {
      const access = { ...READ_ACCESS, ...CHANGE_ACCESS };
      const probes = [...foreignAndCollectionProbes(identifiers), ...createOnlyProbes()];
      expect(Object.keys(access)).toHaveLength(133);
      expect(probes.map((p) => p.key).sort()).toEqual(Object.keys(access).sort());
      expect(API_V1_ROUTES.map(routeKey).sort()).toEqual(Object.keys(access).sort());
      const caller =
        role === "admin"
          ? verification
          : { verifyToken: async () => ({ sub: role, email: `${role}@example.invalid` }) };
      if (role === "operator")
        sqlite
          .prepare(
            `INSERT INTO identity_role (tenant_id, identity_key, role, updated_at, updated_by) VALUES (?, 'operator@example.invalid', 'operator', ?, 'synthetic-admin')`,
          )
          .run(TENANT_A, NOW);
      const permitted = ({ key }) =>
        role === "admin" ||
        access[key] === "viewer" ||
        (role === "operator" && access[key] === "operator");
      const allowed = probes.filter(permitted);
      expect(allowed).toHaveLength(count);
      const before = sideEffectSnapshot(sqlite, archive, referenceData, queue, coordinators);
      for (const probe of probes.filter((p) => !permitted(p))) {
        const auditBefore = tenantTableCount(sqlite, "audit_event", TENANT_A);
        const result = await executeProbe(probe, env, caller);
        expect(result.status, probe.key).toBe(403);
        expect(JSON.parse(result.body), probe.key).toEqual({
          apiVersion: "v1",
          status: "error",
          error: { code: "access-denied", message: "Access denied" },
        });
        const audited = !probe.key.startsWith("GET ") || probe.key === "GET /api/v1/relay";
        expect(tenantTableCount(sqlite, "audit_event", TENANT_A) - auditBefore, probe.key).toBe(
          Number(audited),
        );
      }
      expect(sideEffectSnapshot(sqlite, archive, referenceData, queue, coordinators)).toEqual(
        before,
      );
      expect(email.send).not.toHaveBeenCalled();
      for (const operation of Object.values(reportAuthDns))
        expect(operation).not.toHaveBeenCalled();
      for (const probe of allowed) {
        const result = await executeProbe(probe, env, caller);
        expect(result.status, `${probe.key}: ${result.body}`).toBe(probe.expectedStatus);
        expect(result.foreignMarkerCount, probe.key).toBe(0);
      }
    } finally {
      sqlite.close();
    }
  });

  it("monitors operator-added DKIM selectors in snapshots until removed", async () => {
    const { sqlite, env, verification } = await fixture();
    const path = `/api/v1/dkim-keys?policyDomain=${SHARED_DOMAIN}`;
    const selector = "rotation.next";
    const lookupName = `${selector}._domainkey.${SHARED_DOMAIN}`;
    const queries = [];
    vi.stubGlobal("fetch", async (input) => {
      const url = new URL(input instanceof Request ? input.url : input);
      const name = url.searchParams.get("name");
      const type = url.searchParams.get("type");
      queries.push({ name, type });
      return Response.json({ Status: 3 });
    });
    try {
      const call = (method, target, body) =>
        executeRequest(request(method, target, body), env, verification);
      const add = await call("POST", path, { selector: " Rotation.Next " });
      expect(add.status).toBe(200);
      expect(queries).toEqual([]);

      const list = async () => JSON.parse((await call("GET", path)).body).data;
      expect((await list()).monitoredSelectors).toEqual([selector]);
      const provenance = sqlite.prepare(
        `SELECT selector, discovered_by FROM dkim_selector_provenance
         WHERE tenant_id = ? AND policy_domain = ?`,
      );
      expect(provenance.all(TENANT_A, SHARED_DOMAIN)).toEqual([
        { selector, discovered_by: "operator" },
      ]);
      expect(provenance.all(TENANT_B, SHARED_DOMAIN)).toEqual([]);

      const verifyPath = `/api/v1/domains/${SHARED_DOMAIN}/verify`;
      expect((await call("POST", verifyPath)).status).toBe(200);
      expect(
        queries
          .filter(({ name }) => name === lookupName)
          .map(({ type }) => type)
          .sort(),
      ).toEqual(["CNAME", "TXT"]);
      const stored = async () => (await list()).keys.find((key) => key.selector === selector);
      expect(await stored()).toMatchObject({ lookupName, state: "absent" });

      expect((await call("DELETE", `${path}&selector=${selector}`)).status).toBe(200);
      expect((await list()).monitoredSelectors).toEqual([]);
      expect(provenance.all(TENANT_A, SHARED_DOMAIN)).toEqual([]);
      queries.length = 0;
      expect((await call("POST", verifyPath)).status).toBe(200);
      expect(queries.length).toBeGreaterThan(0);
      expect(queries.some(({ name }) => name === lookupName)).toBe(false);
      expect(await stored()).toMatchObject({ lookupName, state: "absent" });
    } finally {
      vi.unstubAllGlobals();
      sqlite.close();
    }
  });

  it("replays one retained dead letter and resolves it only after the processor stores the report", async () => {
    const { sqlite, archive, env, verification, queue } = await fixture();
    try {
      const processor = createProcessorHandler();
      const consume = async (name, body) => {
        const ack = vi.fn();
        const retry = vi.fn();
        const dlq = vi.fn();
        await processor.queue(
          { queue: name, messages: [{ body, attempts: 6, ack, retry }] },
          {
            ...env,
            MAX_DECOMPRESSED_BYTES: "1048576",
            ANALYTICS: { writeDataPoint: vi.fn() },
            INGEST_DLQ: { send: dlq },
            TENANT_COORDINATOR: { getByName: () => ({ scheduleNextRun: vi.fn() }) },
          },
        );
        expect(dlq).not.toHaveBeenCalled();
        expect(retry).not.toHaveBeenCalled();
        expect(ack).toHaveBeenCalledOnce();
      };
      const raw = JSON.stringify({
        "organization-name": "Synthetic reporter",
        "date-range": {
          "start-datetime": "2026-08-17T00:00:00Z",
          "end-datetime": "2026-08-17T23:59:59Z",
        },
        "contact-info": "reports@reporter.example.invalid",
        "report-id": "recovered",
        policies: [
          {
            policy: {
              "policy-type": "sts",
              "policy-domain": SHARED_DOMAIN,
              "policy-string": ["version: STSv1", "mode: testing"],
            },
            summary: { "total-successful-session-count": 1, "total-failure-session-count": 0 },
          },
        ],
      });
      const message = {
        tenantId: TENANT_A,
        r2Key: "raw/tlsrpt/2026-08-23/01K3C000000000000000000007.json",
        envelopeFrom: "reports@reporter.example.invalid",
        envelopeTo: "reports@example.invalid",
        messageId: null,
        receivedAt: NOW,
        rawSize: raw.length,
        sha256: createHash("sha256").update(raw).digest("hex"),
        ingestOrigin: "http-tlsrpt",
        reportTypeHint: "tlsrpt",
      };
      await consume("test-dlq", message);
      expect(queue.cardinality()).toBe(0);
      const query = (suffix = "", method = "GET") =>
        executeRequest(
          request(method, `/api/v1/diagnostics/dead-letters${suffix}`),
          env,
          verification,
        );
      const list = async () => JSON.parse((await query()).body).data.deadLetters;
      const missing = await list();
      expect(missing).toHaveLength(1);
      const { id } = missing[0];
      expect(missing[0]).toEqual({
        id,
        failedAt: expect.any(String),
        errorCode: "retry-exhausted",
        attempts: 5,
        retained: false,
        status: "pending",
        canReplay: false,
      });
      const replay = () => query(`/${id}/replay`, "POST");
      expect((await replay()).status).toBe(410);
      expect(queue.cardinality()).toBe(0);
      await archive.put(message.r2Key, raw, { customMetadata: createArchiveMetadata(message) });
      expect(JSON.parse((await query(`/${id}`)).body).data.deadLetter).toEqual({
        ...missing[0],
        retained: true,
        canReplay: true,
      });
      expect((await replay()).status).toBe(202);
      expect((await replay()).status).toBe(409);
      expect(await list()).toMatchObject([{ id, status: "requested", canReplay: false }]);
      const sent = queue.clear();
      expect(sent).toEqual([message]);
      await consume("test", sent[0]);
      expect(await list()).toEqual([]);
      expect(
        sqlite
          .prepare("SELECT reprocess_status, resolved_at FROM ingest_triage WHERE id = ?")
          .get(id),
      ).toEqual({ reprocess_status: "resolved", resolved_at: expect.any(String) });
      expect(
        sqlite
          .prepare("SELECT policy_domain FROM report WHERE tenant_id = ? AND r2_key = ?")
          .get(TENANT_A, message.r2Key),
      ).toEqual({ policy_domain: SHARED_DOMAIN });
    } finally {
      sqlite.close();
    }
  });

  it("keeps failure-report details private and releases the replay claim if enqueue fails", async () => {
    const { sqlite, archive, env, verification } = await fixture();
    try {
      const message = {
        tenantId: TENANT_A,
        r2Key: "raw/dmarc-failure/2026-08-23/01K3C000000000000000000009.eml",
        reportTypeHint: "dmarc-failure",
        receivedAt: NOW,
        rawSize: 1,
        sha256: createHash("sha256").update("x").digest("hex"),
        messageId: "private-message",
        envelopeFrom: "private@example.invalid",
        envelopeTo: "reports@example.invalid",
      };
      await archive.put(message.r2Key, "x", { customMetadata: createArchiveMetadata(message) });
      const ack = vi.fn();
      await createProcessorHandler().queue(
        {
          queue: "test-dlq",
          messages: [
            {
              body: {
                body: message,
                attempts: 1,
                failure: { code: "private-error", detail: "private-detail" },
              },
              attempts: 1,
              ack,
              retry: vi.fn(),
            },
          ],
        },
        { ...env, TENANT_COORDINATOR: { getByName: () => ({ scheduleNextRun: vi.fn() }) } },
      );
      expect(ack).toHaveBeenCalledOnce();
      const root = "/api/v1/diagnostics/dead-letters";
      const list = await executeRequest(request("GET", root), env, verification);
      const [item] = JSON.parse(list.body).data.deadLetters;
      expect(item).toEqual({
        id: expect.any(Number),
        errorCode: "failure-processing-error",
        failedAt: expect.any(String),
        attempts: 1,
        status: "pending",
        retained: true,
        canReplay: true,
      });
      const failed = await executeRequest(
        request("POST", `${root}/${item.id}/replay`),
        {
          ...env,
          INGEST_QUEUE: {
            send: async () => {
              throw new Error("private queue failure");
            },
          },
        },
        verification,
      );
      expect(failed.status).toBe(500);
      expect(failed.body).not.toContain("private");
      const detail = await executeRequest(request("GET", `${root}/${item.id}`), env, verification);
      expect(JSON.parse(detail.body).data).toEqual({ deadLetter: item });
    } finally {
      sqlite.close();
    }
  });

  it("preserves bootstrap restrictions, selective role lookup and literal dispatch", async () => {
    const { sqlite, env, verification, identifiers, archive } = await fixture();
    try {
      const bootstrap = { ...env, ACCESS_ADMIN_IDENTITIES: "" };
      const restricted = foreignAndCollectionProbes(identifiers).filter(
        (p) => p.key.endsWith("/provider-dns") || p.key.endsWith("/hosted-mta-sts"),
      );
      expect(restricted).toHaveLength(2);
      for (const probe of restricted) {
        expect((await executeProbe(probe, bootstrap, verification)).status, probe.key).toBe(403);
      }
      const getStatus = async (path, environment, caller) =>
        (await executeRequest(request("GET", `/api/v1/${path}`), environment, caller)).status;
      expect(await getStatus("roles", bootstrap, verification)).toBe(200);
      const unresolved = { verifyToken: async () => ({ sub: "no-role-key" }) };
      expect(await getStatus("domains", env, unresolved)).toBe(200);
      expect(await getStatus("audit", env, unresolved)).toBe(403);
      for (const [path, status] of [
        ["sources/onboarding", 200],
        ["reports/import", 405],
        ["reports/reprocess", 405],
        ["overview/", 404],
        ["unknown", 404],
      ])
        expect(await getStatus(path, env, verification), path).toBe(status);
      const failure = seedReport(sqlite, TENANT_A, "dmarc-failure", SHARED_DOMAIN, "own-failure");
      const key = "raw/dmarc-aggregate/2026-08-23/01K3C000000000000000000000.xml";
      sqlite
        .prepare("UPDATE report SET r2_key=? WHERE id=? AND tenant_id=?")
        .run(key, failure, TENANT_A);
      await archive.put(key, "mixed archive");
      const viewer = {
        verifyToken: async () => ({ sub: "viewer", email: "viewer@example.invalid" }),
      };
      for (const id of [failure, identifiers.ownReportId]) {
        expect(await getStatus(`reports/${id}/raw`, env, viewer)).toBe(403);
        expect(await getStatus(`reports/${id}/raw`, env, verification)).toBe(200);
      }
      expect(await getStatus(`reports/${failure}/evidence`, env, viewer)).toBe(403);
      expect(await getStatus(`reports/${identifiers.ownReportId}/evidence`, env, viewer)).toBe(200);
    } finally {
      sqlite.close();
    }
  });

  it("pages only the selected tenant's retained aggregate records and distinguishes expiry", async () => {
    const { sqlite, env, identifiers } = await fixture();
    try {
      const { ownReportId, foreignReportId } = identifiers;
      const emptyReportId = seedReport(sqlite, TENANT_A, "dmarc-aggregate", SHARED_DOMAIN, "empty");
      const insert = sqlite.prepare(
        `INSERT INTO dmarc_row (
          tenant_id, report_id, source_ip, count, disposition, dkim_evaluated, spf_evaluated, header_from
        ) VALUES (?, ?, ?, ?, 'none', 'pass', 'fail', ?)`,
      );
      insert.run(TENANT_A, ownReportId, "192.0.2.11", 2, SHARED_DOMAIN);
      insert.run(TENANT_A, ownReportId, "192.0.2.12", 7, SHARED_DOMAIN);
      insert.run(TENANT_B, foreignReportId, "192.0.2.20", 9, SHARED_DOMAIN);
      sqlite.prepare("UPDATE report SET record_count = 2 WHERE id = ?").run(ownReportId);
      const viewer = {
        verifyToken: async () => ({ sub: "viewer", email: "viewer@example.invalid" }),
      };
      const records = (reportId, query = "") =>
        executeRequest(request("GET", `/api/v1/reports/${reportId}/records${query}`), env, viewer);

      const first = await records(ownReportId, "?limit=1");
      expect(first.status).toBe(200);
      const firstPage = JSON.parse(first.body).data;
      expect(firstPage).toMatchObject({
        availability: "available",
        rows: [{ sourceIp: "192.0.2.12", count: 7, dkimEvaluated: "pass", spfEvaluated: "fail" }],
        nextOffset: 1,
      });
      const second = await records(ownReportId, `?limit=1&offset=${firstPage.nextOffset}`);
      expect(JSON.parse(second.body).data).toMatchObject({
        availability: "available",
        rows: [{ sourceIp: "192.0.2.11", count: 2 }],
        nextOffset: null,
      });
      expect((await records(ownReportId, "?limit=101")).status).toBe(400);
      expect((await records(foreignReportId)).status).toBe(404);
      expect((await records(ABSENT_ID)).status).toBe(404);
      const noRole = { verifyToken: async () => ({ sub: "no-role-key" }) };
      const path = `/api/v1/reports/${ownReportId}/records`;
      expect((await executeRequest(request("GET", path), env, noRole)).status).toBe(403);
      expect(
        (await executeRequest(new Request(`https://dashboard.example.invalid${path}`), env, viewer))
          .status,
      ).toBe(401);

      const empty = { availability: "available", rows: [], nextOffset: null };
      expect(JSON.parse((await records(emptyReportId)).body).data).toEqual(empty);
      expect(JSON.parse((await records(ownReportId, "?offset=2")).body).data).toEqual(empty);
      sqlite
        .prepare("DELETE FROM dmarc_row WHERE tenant_id = ? AND report_id = ?")
        .run(TENANT_A, ownReportId);
      expect(JSON.parse((await records(ownReportId, "?offset=1")).body).data).toEqual({
        ...empty,
        availability: "retention-expired",
      });
    } finally {
      sqlite.close();
    }
  });

  it("executes every mounted route, bounds every side-effect family, and proves teardown", async () => {
    const {
      sqlite,
      archive,
      referenceData,
      queue,
      coordinators,
      email,
      reportAuthDns,
      identifiers,
      env,
      verification,
    } = await fixture();
    try {
      const foreignProbes = foreignAndCollectionProbes(identifiers);
      const createProbes = createOnlyProbes();
      expect(foreignProbes).toHaveLength(122);
      expect(createProbes).toHaveLength(11);
      expect([...foreignProbes, ...createProbes].map(({ key }) => key).sort()).toEqual(
        API_V1_ROUTES.map(routeKey).sort(),
      );
      const invalidPendingFilter = await executeRequest(
        request("GET", "/api/v1/pending-changes?policyDomain="),
        env,
        verification,
      );
      expect(invalidPendingFilter.status).toBe(400);
      const tenantBBeforeInboundSetup = tenantSnapshot(sqlite, TENANT_B);
      expect(tenantTableCount(sqlite, "inbound_channel_v2", TENANT_B)).toBe(1);
      const inboundSetup = await executeRequest(
        request("POST", "/api/v1/inbound/setup", { providerPath: "microsoft-365" }),
        env,
        verification,
      );
      expect(inboundSetup.status, inboundSetup.body).toBe(200);
      expect(inboundSetup.foreignMarkerCount).toBe(0);
      expect(inboundSetup.body).not.toContain("d".repeat(48));
      expect(tenantTableCount(sqlite, "inbound_channel_v2", TENANT_A)).toBe(1);
      expect(tenantSnapshot(sqlite, TENANT_B)).toEqual(tenantBBeforeInboundSetup);

      const safeBefore = sideEffectSnapshot(sqlite, archive, referenceData, queue, coordinators);
      const auditBefore = tenantTableCount(sqlite, "audit_event", TENANT_A);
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
      expect(tenantTableCount(sqlite, "audit_event", TENANT_A) - auditBefore).toBe(
        foreignProbes
          .filter(({ key }) => !key.startsWith("GET "))
          .reduce((count, probe) => count + 1 + (probe.absent === undefined ? 0 : 1), 0),
      );

      // Same-ID collision proves actual applied tenant SQL on successful actions,
      // not only a repository mock or a foreign-only 404.
      for (const tenant of [TENANT_A, TENANT_B]) {
        sqlite
          .prepare(`INSERT INTO spoof_incident (
          tenant_id, incident_id, source_ip, source_network, status, opened_at,
          last_observed_at, updated_at, updated_by
        ) VALUES (?, 'collision-incident', ?, '192.0.2.0/24', 'open', ?, ?, ?, 'processor')`)
          .run(tenant, SHARED_SOURCE, NOW, NOW, NOW);
      }
      for (const role of ["operator", "viewer"]) {
        sqlite
          .prepare(`INSERT INTO identity_role (tenant_id, identity_key, role, updated_at, updated_by)
          VALUES (?, ?, ?, ?, 'synthetic-admin')`)
          .run(TENANT_A, `incident-${role}@example.invalid`, role, NOW);
      }
      const collisionBeforeB = tenantSnapshot(sqlite, TENANT_B);
      const roleVerification = (role) => ({
        verifyToken: () =>
          Promise.resolve({ sub: `incident-${role}`, email: `incident-${role}@example.invalid` }),
      });
      for (const [action, status] of [
        ["acknowledge", "investigating"],
        ["resolve", "resolved"],
      ]) {
        const denied = await executeRequest(
          request("POST", `/api/v1/incidents/collision-incident/${action}`, {}),
          env,
          roleVerification("viewer"),
        );
        expect(denied.status, denied.body).toBe(403);
        const allowed = await executeRequest(
          request("POST", `/api/v1/incidents/collision-incident/${action}`, {}),
          env,
          roleVerification("operator"),
        );
        expect(allowed.status, allowed.body).toBe(200);
        expect(JSON.parse(allowed.body)).toMatchObject({
          data: {
            incident: {
              incidentId: "collision-incident",
              status,
              timeline: expect.arrayContaining([
                expect.objectContaining({
                  actor: "incident-operator@example.invalid",
                  kind: "status",
                }),
              ]),
            },
          },
        });
        expect(
          sqlite
            .prepare(
              "SELECT status FROM spoof_incident WHERE tenant_id = ? AND incident_id = 'collision-incident'",
            )
            .get(TENANT_A).status,
        ).toBe(status);
        expect(tenantSnapshot(sqlite, TENANT_B)).toEqual(collisionBeforeB);
        const statusEvents = sqlite
          .prepare(
            "SELECT COUNT(*) AS count FROM spoof_incident_timeline WHERE tenant_id = ? AND incident_id = 'collision-incident' AND event_kind = 'status'",
          )
          .get(TENANT_A).count;
        const repeated = await executeRequest(
          request("POST", `/api/v1/incidents/collision-incident/${action}`, {}),
          env,
          roleVerification("operator"),
        );
        expect(repeated.status, repeated.body).toBe(200);
        expect(JSON.parse(repeated.body).data.incident.status).toBe(status);
        expect(
          sqlite
            .prepare(
              "SELECT COUNT(*) AS count FROM spoof_incident_timeline WHERE tenant_id = ? AND incident_id = 'collision-incident' AND event_kind = 'status'",
            )
            .get(TENANT_A).count,
        ).toBe(statusEvents);
        expect(tenantSnapshot(sqlite, TENANT_B)).toEqual(collisionBeforeB);
      }
      const { audit_event: auditBeforeA, ...resolvedBeforeA } = tenantSnapshot(sqlite, TENANT_A);
      const acknowledgeResolved = await executeRequest(
        request("POST", "/api/v1/incidents/collision-incident/acknowledge", {
          note: "Must not reopen.",
        }),
        env,
        roleVerification("operator"),
      );
      expect(acknowledgeResolved.status, acknowledgeResolved.body).toBe(200);
      expect(JSON.parse(acknowledgeResolved.body).data.incident.status).toBe("resolved");
      const { audit_event: auditAfterA, ...resolvedAfterA } = tenantSnapshot(sqlite, TENANT_A);
      // A no-op action is still audited by the real dispatcher; all other tenant state is unchanged.
      expect(auditAfterA.count).toBe(auditBeforeA.count + 1);
      expect(resolvedAfterA).toEqual(resolvedBeforeA);
      expect(tenantSnapshot(sqlite, TENANT_B)).toEqual(collisionBeforeB);
      const reloaded = await executeRequest(request("GET", "/api/v1/incidents"), env, verification);
      expect(reloaded.status, reloaded.body).toBe(200);
      expect(JSON.parse(reloaded.body).data.incidents).toEqual([
        expect.objectContaining({ incidentId: "collision-incident", status: "resolved" }),
      ]);

      // A batch that mixes the caller's own source, one whose key both tenants have, the other
      // tenant's source and one that nobody has. Each tenant takes a turn as the caller.
      const collisionKey = "domain:collision.example.invalid";
      const absentKey = "domain:absent.example.invalid";
      for (const [tenant, marker] of [
        [TENANT_A, "own-marker"],
        [TENANT_B, FOREIGN_MARKER],
      ]) {
        seedSource(sqlite, tenant, COLLISION_SOURCE, marker);
        seedSourceEntity(sqlite, tenant, COLLISION_SOURCE, collisionKey, marker);
      }
      const entityDecisions = (tenant) =>
        Object.fromEntries(
          sqlite
            .prepare(
              "SELECT entity_key, decision FROM source_entity_decision WHERE tenant_id = ? ORDER BY entity_key",
            )
            .all(tenant)
            .map((row) => [row.entity_key, row.decision]),
        );
      for (const { caller, other, ownKey, otherKey, decision } of [
        {
          caller: TENANT_A,
          other: TENANT_B,
          ownKey: "domain:own.example.invalid",
          otherKey: "domain:foreign.example.invalid",
          decision: "authorized",
        },
        {
          caller: TENANT_B,
          other: TENANT_A,
          ownKey: "domain:foreign.example.invalid",
          otherKey: "domain:own.example.invalid",
          decision: "unauthorized",
        },
      ]) {
        const otherBefore = tenantSnapshot(sqlite, other);
        const mixed = await executeRequest(
          request("POST", "/api/v1/source-entities/decisions", {
            entityKeys: [otherKey, collisionKey, absentKey, ownKey],
            decision,
          }),
          { ...env, DEFAULT_TENANT_ID: caller },
          verification,
        );
        expect(mixed.status, mixed.body).toBe(200);
        // The other tenant's source gets the same answer as one that does not exist.
        expect(JSON.parse(mixed.body).data).toEqual({
          applied: [collisionKey, ownKey].map((entityKey) => ({
            entityKey,
            decision,
            operatorOverride: true,
          })),
          rejected: [otherKey, absentKey].map((entityKey) => ({
            entityKey,
            reason: "Source not found.",
          })),
        });
        expect(entityDecisions(caller)).toEqual({ [collisionKey]: decision, [ownKey]: decision });
        expect(tenantSnapshot(sqlite, other), `${caller} changed ${other}`).toEqual(otherBefore);
      }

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

      const foreignCaptureStatus = await executeRequest(
        request("GET", "/api/v1/inbound/capture-window"),
        { ...env, DEFAULT_TENANT_ID: TENANT_B },
        verification,
      );
      expect(foreignCaptureStatus.status).toBe(200);
      expect(JSON.parse(foreignCaptureStatus.body)).toMatchObject({
        data: { window: null },
      });

      expect(countDeltas(aBeforeCreates, tenantCounts(sqlite, TENANT_A))).toEqual({
        alert_channel: 1,
        alert_rule: 15,
        audit_event: 11,
        diagnostics_daily_counters: 60,
        dkim_key_observation: 6,
        dkim_selector_snapshot_history: 6,
        domain_dns_snapshot: 1,
        domain_dns_snapshot_record: 18,
        export_schedule: 1,
        identity_role: 1,
        inbound_capture_window: 1,
        ingest_address: 1,
        monitored_domain: 1,
      });
      expect(nonD1Snapshot(archive, referenceData, queue, coordinators)).toEqual({
        ...nonD1BeforeCreates,
        durableObjects: { totalCalls: 1, tenantACalls: 1, tenantBCalls: 0 },
      });
      expect(email.send).not.toHaveBeenCalled();
      expect(reportAuthDns.applyExactValue).not.toHaveBeenCalled();
      expect(reportAuthDns.proofScratchWrite).toHaveBeenCalledOnce();
      expect(reportAuthDns.proofTeardown).toHaveBeenCalledOnce();
      expect(reportAuthDns.proofHostedSpfFixtureTeardown).toHaveBeenCalledOnce();
      expect(createdScheduleIds).toHaveLength(1);

      // Exercise a successful disposal on the complete migrated schema. The
      // collection-only missing-window probe above cannot prove this mutation.
      const activeCaptureWindow = sqlite
        .prepare("SELECT opened_at, expires_at FROM inbound_capture_window WHERE tenant_id = ?")
        .get(TENANT_A);
      const structuralCapture = (name) =>
        JSON.stringify({
          outerHeaderNames: [name],
          embeddedHeaderNames: null,
          wrapper: "direct",
          selectedHeaderBoundary: "outer",
          approvedHeaderOrder: [name],
        });
      const insertCapture = sqlite.prepare(`INSERT INTO inbound_capture
        (tenant_id, captured_at, expires_at, structure_json) VALUES (?, ?, ?, ?)`);
      for (const name of ["authentication-results", "received-spf"]) {
        insertCapture.run(
          TENANT_A,
          activeCaptureWindow.opened_at,
          activeCaptureWindow.expires_at,
          structuralCapture(name),
        );
      }
      insertCapture.run(
        TENANT_B,
        activeCaptureWindow.opened_at,
        activeCaptureWindow.expires_at,
        structuralCapture("authentication-results"),
      );
      const foreignWindow = sqlite
        .prepare(`INSERT INTO inbound_capture_window
        (tenant_id, opened_at, expires_at, opened_by, retired_at) VALUES (?, ?, ?, ?, ?)`)
        .run(
          TENANT_B,
          ANCHOR,
          "2026-08-23T00:01:00.000Z",
          "synthetic-operator",
          "2026-08-23T00:01:00.000Z",
        );
      sqlite
        .prepare(`INSERT INTO inbound_capture_disposition
        (tenant_id, capture_window_id, disposed_at, before_count, deleted_count, after_count)
        VALUES (?, ?, ?, 1, 1, 0)`)
        .run(TENANT_B, foreignWindow.lastInsertRowid, "2026-08-23T00:02:00.000Z");
      const foreignBeforeDisposal = tenantSnapshot(sqlite, TENANT_B);
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(Date.parse(activeCaptureWindow.expires_at) + 1));
      try {
        const disposed = await executeRequest(
          request("POST", "/api/v1/inbound/capture-disposition"),
          env,
          verification,
        );
        expect(disposed.status, disposed.body).toBe(200);
        expect(JSON.parse(disposed.body)).toMatchObject({
          data: { disposition: { beforeCount: 2, deletedCount: 2, afterCount: 0 } },
        });
        expect(tenantTableCount(sqlite, "inbound_capture", TENANT_A)).toBe(0);
        expect(tenantTableCount(sqlite, "inbound_capture_disposition", TENANT_A)).toBe(1);
        expect(tenantSnapshot(sqlite, TENANT_B)).toEqual(foreignBeforeDisposal);
      } finally {
        vi.useRealTimers();
      }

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
    get("/api/v1/inbound/capture-window", 200),
    get("/api/v1/inbound/capture-disposition", 200),
    probe("POST", "/api/v1/inbound/capture-disposition", 404),
    get("/api/v1/inbound/correspondents", 200),
    foreignGet(
      `/api/v1/inbound/correspondents/${FOREIGN_DOMAIN}`,
      `/api/v1/inbound/correspondents/${ABSENT_DOMAIN}`,
      [FOREIGN_DOMAIN, ABSENT_DOMAIN],
    ),
    get("/api/v1/inbound/signals", 200),
    get("/api/v1/inbound/posture", 200),
    get("/api/v1/inbound/setup", 200),
    probe("POST", "/api/v1/inbound/setup", 400),
    probe("PATCH", "/api/v1/inbound/setup", 400),
    foreignGet(
      `/api/v1/domains/${FOREIGN_DOMAIN}/bimi-reporting`,
      `/api/v1/domains/${ABSENT_DOMAIN}/bimi-reporting`,
      [FOREIGN_DOMAIN, ABSENT_DOMAIN],
    ),
    filteredRequest(
      "GET",
      "/api/v1/domains/" + FOREIGN_DOMAIN + "/lookalikes",
      "/api/v1/domains/" + ABSENT_DOMAIN + "/lookalikes",
      200,
      [FOREIGN_DOMAIN, ABSENT_DOMAIN],
    ),
    filteredRequest(
      "POST",
      "/api/v1/domains/" + FOREIGN_DOMAIN + "/lookalikes/" + "a".repeat(32) + "/dismiss",
      "/api/v1/domains/" + ABSENT_DOMAIN + "/lookalikes/" + "a".repeat(32) + "/dismiss",
      404,
      [FOREIGN_DOMAIN, ABSENT_DOMAIN],
    ),
    filteredRequest(
      "GET",
      `/api/v1/domains/${FOREIGN_DOMAIN}/hosted-spf`,
      `/api/v1/domains/${ABSENT_DOMAIN}/hosted-spf`,
      200,
      [FOREIGN_DOMAIN, ABSENT_DOMAIN],
    ),
    pairedJson(
      "PUT",
      `/api/v1/domains/${FOREIGN_DOMAIN}/hosted-spf`,
      `/api/v1/domains/${ABSENT_DOMAIN}/hosted-spf`,
      hostedSpfBody(FOREIGN_DOMAIN, "01K3C000000000000000000003"),
      hostedSpfBody(ABSENT_DOMAIN, "01K3C000000000000000000004"),
      400,
      [FOREIGN_DOMAIN, ABSENT_DOMAIN],
    ),
    filteredRequest(
      "DELETE",
      `/api/v1/domains/${FOREIGN_DOMAIN}/hosted-spf`,
      `/api/v1/domains/${ABSENT_DOMAIN}/hosted-spf`,
      400,
      [FOREIGN_DOMAIN, ABSENT_DOMAIN],
    ),
    filteredRequest(
      "GET",
      `/api/v1/domains/${FOREIGN_DOMAIN}/mta-sts`,
      `/api/v1/domains/${ABSENT_DOMAIN}/mta-sts`,
      404,
      [FOREIGN_DOMAIN, ABSENT_DOMAIN],
    ),
    pairedJson(
      "PUT",
      `/api/v1/domains/${FOREIGN_DOMAIN}/mta-sts`,
      `/api/v1/domains/${ABSENT_DOMAIN}/mta-sts`,
      { confirmation: "prepare-testing-policy" },
      { confirmation: "prepare-testing-policy" },
      404,
      [FOREIGN_DOMAIN, ABSENT_DOMAIN],
    ),
    get("/api/v1/relay", 200),
    foreignJson(
      "POST",
      "/api/v1/relay",
      "/api/v1/relay",
      { action: "rotate", credentialId: FOREIGN_RELAY_CREDENTIAL },
      { action: "rotate", credentialId: ABSENT_RELAY_CREDENTIAL },
      [FOREIGN_RELAY_CREDENTIAL, ABSENT_RELAY_CREDENTIAL],
    ),
    filteredRequest(
      "GET",
      `/api/v1/domains/${FOREIGN_DOMAIN}/probe`,
      `/api/v1/domains/${ABSENT_DOMAIN}/probe`,
      200,
      [FOREIGN_DOMAIN, ABSENT_DOMAIN],
    ),
    foreignJson(
      "POST",
      `/api/v1/domains/${FOREIGN_DOMAIN}/probe`,
      `/api/v1/domains/${ABSENT_DOMAIN}/probe`,
      { action: "revoke" },
      undefined,
      [FOREIGN_DOMAIN, ABSENT_DOMAIN],
    ),
    get("/api/v1/roles", 200),
    foreignRequest(
      "DELETE",
      "/api/v1/roles/foreign-operator%40example.invalid",
      "/api/v1/roles/absent-operator%40example.invalid",
      ["foreign-operator@example.invalid", "absent-operator@example.invalid"],
    ),
    get("/api/v1/audit", 200),
    get("/api/v1/source-entities", 200),
    foreignJson(
      "PATCH",
      "/api/v1/source-entities/domain%3Aforeign.example.invalid",
      "/api/v1/source-entities/domain%3Aabsent.example.invalid",
      { decision: "authorized" },
      undefined,
      ["domain:foreign.example.invalid", "domain:absent.example.invalid"],
    ),
    filteredJson(
      "/api/v1/source-entities/decisions",
      { entityKeys: ["domain:foreign.example.invalid"], decision: "authorized" },
      { entityKeys: ["domain:absent.example.invalid"], decision: "authorized" },
      200,
      ["domain:foreign.example.invalid", "domain:absent.example.invalid"],
    ),
    get("/api/v1/usage", 200),
    get("/api/v1/retention", 200),
    get("/api/v1/registration", 200),
    get(`/api/v1/dependencies?policyDomain=${SHARED_DOMAIN}`, 200),
    get(`/api/v1/dkim-keys?policyDomain=${SHARED_DOMAIN}`, 200),
    foreignJson(
      "POST",
      `/api/v1/dkim-keys?policyDomain=${FOREIGN_DOMAIN}`,
      `/api/v1/dkim-keys?policyDomain=${ABSENT_DOMAIN}`,
      { selector: "user-selected" },
      undefined,
      [FOREIGN_DOMAIN, ABSENT_DOMAIN],
    ),
    foreignRequest(
      "DELETE",
      `/api/v1/dkim-keys?policyDomain=${FOREIGN_DOMAIN}&selector=user-selected`,
      `/api/v1/dkim-keys?policyDomain=${ABSENT_DOMAIN}&selector=user-selected`,
      [FOREIGN_DOMAIN, ABSENT_DOMAIN],
    ),
    get(`/api/v1/reporter-coverage?policyDomain=${SHARED_DOMAIN}`, 200),
    get(`/api/v1/subdomains?policyDomain=${SHARED_DOMAIN}`, 200),
    get(`/api/v1/spf-activity?policyDomain=${SHARED_DOMAIN}&rangeDays=30`, 200),
    foreignGet(
      `/api/v1/setup-journey?policyDomain=${FOREIGN_DOMAIN}`,
      `/api/v1/setup-journey?policyDomain=${ABSENT_DOMAIN}`,
      [FOREIGN_DOMAIN, ABSENT_DOMAIN],
    ),
    foreignGet(
      `/api/v1/lockdown?policyDomain=${FOREIGN_DOMAIN}`,
      `/api/v1/lockdown?policyDomain=${ABSENT_DOMAIN}`,
      [FOREIGN_DOMAIN, ABSENT_DOMAIN],
    ),
    foreignRequest(
      "POST",
      `/api/v1/lockdown/verify?policyDomain=${FOREIGN_DOMAIN}`,
      `/api/v1/lockdown/verify?policyDomain=${ABSENT_DOMAIN}`,
      [FOREIGN_DOMAIN, ABSENT_DOMAIN],
    ),
    filteredRequest(
      "GET",
      `/api/v1/tls-policy-effectiveness?policyDomain=${FOREIGN_DOMAIN}`,
      `/api/v1/tls-policy-effectiveness?policyDomain=${ABSENT_DOMAIN}`,
      200,
      [FOREIGN_DOMAIN, ABSENT_DOMAIN],
    ),
    foreignGet(
      `/api/v1/domains/${FOREIGN_DOMAIN}/hosted-bimi`,
      `/api/v1/domains/${ABSENT_DOMAIN}/hosted-bimi`,
      [FOREIGN_DOMAIN, ABSENT_DOMAIN],
    ),
    foreignRequest(
      "PUT",
      `/api/v1/domains/${FOREIGN_DOMAIN}/hosted-bimi/logo`,
      `/api/v1/domains/${ABSENT_DOMAIN}/hosted-bimi/logo`,
      [FOREIGN_DOMAIN, ABSENT_DOMAIN],
    ),
    foreignRequest(
      "PUT",
      `/api/v1/domains/${FOREIGN_DOMAIN}/hosted-bimi/certificate`,
      `/api/v1/domains/${ABSENT_DOMAIN}/hosted-bimi/certificate`,
      [FOREIGN_DOMAIN, ABSENT_DOMAIN],
    ),
    filteredRequest(
      "GET",
      `/api/v1/managed-records?policyDomain=${FOREIGN_DOMAIN}`,
      `/api/v1/managed-records?policyDomain=${ABSENT_DOMAIN}`,
      200,
      [FOREIGN_DOMAIN, ABSENT_DOMAIN],
    ),
    foreignJson(
      "POST",
      `/api/v1/managed-records/foreign-record/restore?policyDomain=${FOREIGN_DOMAIN}`,
      `/api/v1/managed-records/absent-record/restore?policyDomain=${ABSENT_DOMAIN}`,
      {
        confirm: true,
        expectedCurrentValues: [FOREIGN_MARKER],
        operationId: "01K3C000000000000000000005",
      },
      {
        confirm: true,
        expectedCurrentValues: ["absent-marker"],
        operationId: "01K3C000000000000000000006",
      },
      [
        FOREIGN_DOMAIN,
        ABSENT_DOMAIN,
        FOREIGN_MARKER,
        "absent-marker",
        "01K3C000000000000000000005",
        "01K3C000000000000000000006",
      ],
    ),
    get("/api/v1/incidents", 200),
    foreignGet(`/api/v1/incidents/${FOREIGN_INCIDENT}`, "/api/v1/incidents/absent-incident", [
      FOREIGN_INCIDENT,
      "absent-incident",
    ]),
    foreignJson(
      "PATCH",
      `/api/v1/incidents/${FOREIGN_INCIDENT}`,
      "/api/v1/incidents/absent-incident",
      { status: "resolved" },
      undefined,
      [FOREIGN_INCIDENT, "absent-incident"],
    ),
    ...["acknowledge", "resolve"].map((action) =>
      foreignJson(
        "POST",
        `/api/v1/incidents/${FOREIGN_INCIDENT}/${action}`,
        `/api/v1/incidents/absent-incident/${action}`,
        {},
        undefined,
        [FOREIGN_INCIDENT, "absent-incident"],
      ),
    ),
    foreignGet(
      `/api/v1/incidents/${FOREIGN_INCIDENT}/evidence`,
      "/api/v1/incidents/absent-incident/evidence",
      [FOREIGN_INCIDENT, "absent-incident"],
    ),
    foreignGet(
      `/api/v1/incidents/${FOREIGN_INCIDENT}/takedown`,
      "/api/v1/incidents/absent-incident/takedown",
      [FOREIGN_INCIDENT, "absent-incident"],
    ),
    get("/api/v1/compliance-evidence", 200),
    get("/api/v1/channel-deliveries", 200),
    foreignJson(
      "PUT",
      "/api/v1/channel-deliveries/foreign-channel/headers",
      "/api/v1/channel-deliveries/absent-channel/headers",
      { headers: [{ name: "X-Synthetic", value: FOREIGN_MARKER }] },
      { headers: [{ name: "X-Synthetic", value: "absent-marker" }] },
      ["foreign-channel", "absent-channel", FOREIGN_MARKER, "absent-marker"],
    ),
    get(`/api/v1/search?q=${SHARED_DOMAIN}`, 200),
    probe("POST", "/api/v1/spam-check", 400),
    filteredRequest(
      "GET",
      `/api/v1/pending-changes?policyDomain=${FOREIGN_DOMAIN}`,
      `/api/v1/pending-changes?policyDomain=${ABSENT_DOMAIN}`,
      200,
      [FOREIGN_DOMAIN, ABSENT_DOMAIN],
    ),
    filteredJson(
      "/api/v1/pending-changes/detect",
      { policyDomain: FOREIGN_DOMAIN },
      { policyDomain: ABSENT_DOMAIN },
      201,
      [FOREIGN_DOMAIN, ABSENT_DOMAIN],
    ),
    emptyJsonForeign(
      `/api/v1/pending-changes/${FOREIGN_CHANGE}/approve`,
      `/api/v1/pending-changes/${ABSENT_CHANGE}/approve`,
      [FOREIGN_CHANGE, ABSENT_CHANGE],
    ),
    emptyJsonForeign(
      `/api/v1/pending-changes/${FOREIGN_CHANGE}/decline`,
      `/api/v1/pending-changes/${ABSENT_CHANGE}/decline`,
      [FOREIGN_CHANGE, ABSENT_CHANGE],
    ),
    get("/api/v1/instance", 200),
    get("/api/v1/viewer", 200),
    get("/api/v1/overview", 200),
    get(`/api/v1/reports?policyDomain=${SHARED_DOMAIN}`, 200),
    foreignGet(`/api/v1/reports/${ids.foreignReportId}`, `/api/v1/reports/${ABSENT_ID}`),
    foreignGet(
      `/api/v1/reports/${ids.foreignReportId}/records`,
      `/api/v1/reports/${ABSENT_ID}/records`,
    ),
    foreignGet(`/api/v1/reports/${ids.foreignReportId}/raw`, `/api/v1/reports/${ABSENT_ID}/raw`),
    foreignGet(
      `/api/v1/reports/${ids.foreignReportId}/evidence`,
      `/api/v1/reports/${ABSENT_ID}/evidence`,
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
    filteredRequest(
      "GET",
      `/api/v1/reports/import-status?objectKey=${encodeURIComponent(FOREIGN_SYNTHETIC_OBJECT_KEY)}`,
      `/api/v1/reports/import-status?objectKey=${encodeURIComponent(ABSENT_SYNTHETIC_OBJECT_KEY)}`,
      200,
      [FOREIGN_SYNTHETIC_OBJECT_KEY, ABSENT_SYNTHETIC_OBJECT_KEY],
    ),
    foreignJson(
      "POST",
      "/api/v1/reports/reprocess",
      "/api/v1/reports/reprocess",
      { reportId: ids.foreignReportId },
      { reportId: ABSENT_ID },
    ),
    foreignRequest(
      "POST",
      `/api/v1/receipts/${ids.foreignReceiptId}/authenticity-refresh`,
      `/api/v1/receipts/${ABSENT_ID}/authenticity-refresh`,
    ),
    foreignJson(
      "POST",
      "/api/v1/reports/synthetic-control/resolve",
      "/api/v1/reports/synthetic-control/resolve",
      { objectKey: FOREIGN_SYNTHETIC_OBJECT_KEY },
      { objectKey: ABSENT_SYNTHETIC_OBJECT_KEY },
      [FOREIGN_SYNTHETIC_OBJECT_KEY, ABSENT_SYNTHETIC_OBJECT_KEY],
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
    foreignRequest(
      "POST",
      `/api/v1/domains/${FOREIGN_DOMAIN}/provider-dns`,
      `/api/v1/domains/${ABSENT_DOMAIN}/provider-dns`,
      [FOREIGN_DOMAIN, ABSENT_DOMAIN],
    ),
    foreignRequest(
      "POST",
      `/api/v1/domains/${FOREIGN_DOMAIN}/hosted-mta-sts`,
      `/api/v1/domains/${ABSENT_DOMAIN}/hosted-mta-sts`,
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
    foreignJson(
      "PATCH",
      `/api/v1/alerts/channels/${CREATED_CHANNEL}`,
      "/api/v1/alerts/channels/absent-channel",
      { enabled: false },
    ),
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
    get("/api/v1/diagnostics/dead-letters", 200),
    foreignGet(
      `/api/v1/diagnostics/dead-letters/${ids.foreignDeadLetterId}`,
      `/api/v1/diagnostics/dead-letters/${ABSENT_ID}`,
    ),
    foreignRequest(
      "POST",
      `/api/v1/diagnostics/dead-letters/${ids.foreignDeadLetterId}/replay`,
      `/api/v1/diagnostics/dead-letters/${ABSENT_ID}/replay`,
    ),
  ];
  return alignToInventory(probes, false);
}

function createOnlyProbes() {
  return alignToInventory(
    [
      jsonProbe(
        "PUT",
        "/api/v1/roles/synthetic-operator%40example.invalid",
        { role: "admin" },
        200,
      ),
      jsonProbe("POST", "/api/v1/assessments", { policyDomain: FOREIGN_DOMAIN }, 202),
      jsonProbe("POST", "/api/v1/inbound/capture-window", { durationSeconds: 60 }, 200),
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
      probe("POST", "/api/v1/diagnostics/counters/rebuild", 200),
      jsonProbe(
        "POST",
        "/api/v1/proof-dns/scratch",
        { name: "fixture.reports.example.invalid", type: "TXT", value: "proof" },
        200,
      ),
      jsonProbe(
        "POST",
        "/api/v1/proof-dns/teardown",
        { name: "fixture.reports.example.invalid", type: "TXT" },
        200,
      ),
      jsonProbe(
        "POST",
        "/api/v1/proof-dns/hosted-spf-fixture-teardown",
        { policyDomain: "fixture.reports.example.invalid" },
        200,
      ),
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

function pairedJson(method, path, absentPath, body, absentBody, expectedStatus, identifiers) {
  return {
    ...jsonProbe(method, path, body, expectedStatus),
    absent: () => request(method, absentPath, absentBody),
    normalizedIdentifiers: identifiers,
  };
}

function hostedSpfBody(domain, operationId) {
  return {
    operationId,
    sourceCidrs: ["192.0.2.0/24"],
    parentSpfRecords: ["v=spf1 -all"],
    graphNodes: [{ domain, records: ["v=spf1 -all"] }],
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

function emptyJsonForeign(path, absentPath, identifiers = []) {
  return {
    key: `POST ${routePath(path)}`,
    expectedStatus: 404,
    make: () => emptyJsonRequest(path),
    absent: () => emptyJsonRequest(absentPath),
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
    .replace(
      /^\/api\/v1\/diagnostics\/dead-letters\/\d+(?=\/|$)/u,
      "/api/v1/diagnostics/dead-letters/:id",
    )
    .replace(/^\/api\/v1\/receipts\/\d+(?=\/|$)/u, "/api/v1/receipts/:receiptId")
    .replace(/^\/api\/v1\/reports\/\d+(?=\/|$)/u, "/api/v1/reports/:reportId")
    .replace(/^\/api\/v1\/failure-reports\/\d+$/u, "/api/v1/failure-reports/:reportId")
    .replace(/^\/api\/v1\/assessments\/\d+$/u, "/api/v1/assessments/:runId")
    .replace(
      /^\/api\/v1\/scheduled-exports\/[^/]+\/artifacts\/[^/]+$/u,
      "/api/v1/scheduled-exports/:scheduleId/artifacts/:artifactId",
    )
    .replace(/^\/api\/v1\/scheduled-exports\/[^/]+$/u, "/api/v1/scheduled-exports/:scheduleId")
    .replace(/^\/api\/v1\/roles\/[^/]+$/u, "/api/v1/roles/:identityKey")
    .replace(/^\/api\/v1\/source-entities\/[^/]+$/u, "/api/v1/source-entities/:entityKey")
    .replace(/^\/api\/v1\/sources\/[^/]+\/onboarding$/u, "/api/v1/sources/:sourceIp/onboarding")
    .replace(/^\/api\/v1\/sources\/[^/]+\/history$/u, "/api/v1/sources/:sourceIp/history")
    .replace(/^\/api\/v1\/sources\/[^/]+\/observations$/u, "/api/v1/sources/:sourceIp/observations")
    .replace(/^\/api\/v1\/sources\/[^/]+$/u, "/api/v1/sources/:sourceIp")
    .replace(
      /^\/api\/v1\/inbound\/correspondents\/[^/]+$/u,
      "/api/v1/inbound/correspondents/:domain",
    )
    .replace(/^\/api\/v1\/domains\/[^/]+\/verify$/u, "/api/v1/domains/:domain/verify")
    .replace(/^\/api\/v1\/domains\/[^/]+\/provider-dns$/u, "/api/v1/domains/:domain/provider-dns")
    .replace(
      /^\/api\/v1\/domains\/[^/]+\/hosted-mta-sts$/u,
      "/api/v1/domains/:domain/hosted-mta-sts",
    )
    .replace(/^\/api\/v1\/domains\/[^/]+\/exit$/u, "/api/v1/domains/:domain/exit")
    .replace(
      /^\/api\/v1\/domains\/[^/]+\/bimi-reporting$/u,
      "/api/v1/domains/:domain/bimi-reporting",
    )
    .replace(/^\/api\/v1\/domains\/[^/]+\/lookalikes$/u, "/api/v1/domains/:domain/lookalikes")
    .replace(
      /^\/api\/v1\/domains\/[^/]+\/lookalikes\/[^/]+\/dismiss$/u,
      "/api/v1/domains/:domain/lookalikes/:id/dismiss",
    )
    .replace(/^\/api\/v1\/domains\/[^/]+\/hosted-spf$/u, "/api/v1/domains/:domain/hosted-spf")
    .replace(/^\/api\/v1\/domains\/[^/]+\/mta-sts$/u, "/api/v1/domains/:domain/mta-sts")
    .replace(/^\/api\/v1\/domains\/[^/]+\/probe$/u, "/api/v1/domains/:domain/probe")
    .replace(
      /^\/api\/v1\/domains\/[^/]+\/hosted-bimi\/logo$/u,
      "/api/v1/domains/:domain/hosted-bimi/logo",
    )
    .replace(
      /^\/api\/v1\/domains\/[^/]+\/hosted-bimi\/certificate$/u,
      "/api/v1/domains/:domain/hosted-bimi/certificate",
    )
    .replace(/^\/api\/v1\/domains\/[^/]+\/hosted-bimi$/u, "/api/v1/domains/:domain/hosted-bimi")
    .replace(
      /^\/api\/v1\/pending-changes\/[^/]+\/approve$/u,
      "/api/v1/pending-changes/:changeId/approve",
    )
    .replace(
      /^\/api\/v1\/pending-changes\/[^/]+\/decline$/u,
      "/api/v1/pending-changes/:changeId/decline",
    )
    .replace(/^\/api\/v1\/domains\/[^/]+$/u, "/api/v1/domains/:domain")
    .replace(
      /^\/api\/v1\/managed-records\/[^/]+\/restore$/u,
      "/api/v1/managed-records/:recordKey/restore",
    )
    .replace(
      /^\/api\/v1\/channel-deliveries\/[^/]+\/headers$/u,
      "/api/v1/channel-deliveries/:channelId/headers",
    )
    .replace(
      /^\/api\/v1\/incidents\/[^/]+\/acknowledge$/u,
      "/api/v1/incidents/:incidentId/acknowledge",
    )
    .replace(/^\/api\/v1\/incidents\/[^/]+\/resolve$/u, "/api/v1/incidents/:incidentId/resolve")
    .replace(/^\/api\/v1\/incidents\/[^/]+\/evidence$/u, "/api/v1/incidents/:incidentId/evidence")
    .replace(/^\/api\/v1\/incidents\/[^/]+\/takedown$/u, "/api/v1/incidents/:incidentId/takedown")
    .replace(/^\/api\/v1\/incidents\/[^/]+$/u, "/api/v1/incidents/:incidentId")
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

function emptyJsonRequest(path) {
  return new Request(new URL(path, "https://dashboard.example.invalid"), {
    method: "POST",
    headers: {
      "cf-access-jwt-assertion": "synthetic-access-token",
      "content-length": "0",
    },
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
  loadMigrations(sqlite);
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
          const prepared = sqlite.prepare(sql);
          if (prepared.columns().length > 0) {
            const rows = prepared.all(...bindings);
            return d1Result(rows, /\bRETURNING\b/iu.test(sql) ? rows.length : 0);
          }
          const result = prepared.run(...bindings);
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

function memoryKv() {
  return {
    async list() {
      return { keys: [], list_complete: true };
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
  seedWave27ForeignState(sqlite);
  sqlite
    .prepare(
      `INSERT INTO hosted_bimi_asset (
        tenant_id, domain, logo_key, certificate_key, logo_sha256,
        certificate_sha256, created_at, updated_at
      ) VALUES (?, ?, NULL, NULL, NULL, NULL, ?, ?)`,
    )
    .run(TENANT_B, FOREIGN_DOMAIN, NOW, NOW);
  sqlite
    .prepare(
      `INSERT INTO pending_change (
        id, tenant_id, policy_domain, record_key, record_kind, record_name,
        record_type, current_values_json, proposed_values_json, evidence_json,
        state, detected_at, expires_at, workflow_id
      ) VALUES (?, ?, ?, 'synthetic-record', 'dmarc', ?, 'TXT', '["old"]',
        '["new"]', '{"heuristic":"managed-record-drift","previousObservedAt":"2026-08-22T00:00:00.000Z","currentObservedAt":"2026-08-23T00:00:00.000Z"}',
        'pending', ?, '2026-08-30T12:00:00.000Z', NULL)`,
    )
    .run(FOREIGN_CHANGE, TENANT_B, FOREIGN_DOMAIN, `_dmarc.${FOREIGN_DOMAIN}`, NOW);
  seedWave24CollectionEvidence(sqlite);
  seedForeignSyntheticControl(sqlite);

  const ownReportId = seedReport(sqlite, TENANT_A, "dmarc-aggregate", SHARED_DOMAIN, "own-marker");
  const foreignReportId = seedReport(
    sqlite,
    TENANT_B,
    "dmarc-aggregate",
    FOREIGN_DOMAIN,
    FOREIGN_MARKER,
  );
  seedForeignBimiReportingEvidence(sqlite, foreignReportId);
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
  sqlite
    .prepare(
      `INSERT INTO spoof_incident (
        tenant_id, incident_id, source_ip, source_network, status, opened_at,
        last_observed_at, resolution, updated_at, updated_by
      ) VALUES (?, ?, ?, '192.0.2.0/24', 'open', ?, ?, NULL, ?, 'processor')`,
    )
    .run(TENANT_B, FOREIGN_INCIDENT, FOREIGN_SOURCE, NOW, NOW, NOW);
  seedSourceEntity(sqlite, TENANT_A, SHARED_SOURCE, "domain:own.example.invalid", "own-marker");
  seedSourceEntity(
    sqlite,
    TENANT_B,
    FOREIGN_SOURCE,
    "domain:foreign.example.invalid",
    FOREIGN_MARKER,
  );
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
    foreignReceiptId: Number(
      sqlite
        .prepare("SELECT id FROM ingest_receipt_event WHERE tenant_id = ? LIMIT 1")
        .get(TENANT_B).id,
    ),
    ownReportId,
    foreignReportId,
    foreignDeadLetterId: sqlite
      .prepare(
        "SELECT id FROM ingest_triage WHERE tenant_id = ? AND kind = 'dead-letter' AND r2_key = ?",
      )
      .get(TENANT_B, FOREIGN_SYNTHETIC_OBJECT_KEY).id,
    foreignFailureReportId,
    ownAssessmentId,
    foreignAssessmentId,
    ownRuleId,
    foreignRuleId,
  };
}

function seedForeignSyntheticControl(sqlite) {
  sqlite
    .prepare(
      `INSERT INTO ingest_receipt_event (
        tenant_id, r2_key, reporter_domain, received_at, ingest_origin
      ) VALUES (?, ?, ?, ?, 'operator-upload')`,
    )
    .run(TENANT_B, FOREIGN_SYNTHETIC_OBJECT_KEY, FOREIGN_DOMAIN, NOW);
  const insert = sqlite.prepare(
    `INSERT INTO ingest_triage (
      tenant_id, r2_key, kind, report_type_hint, detected_report_type,
      requested_report_type, attachment_index, attachment_filename,
      attachment_content_type, envelope_from, envelope_to, message_id,
      received_at, raw_size, sha256, error_code, error_detail,
      attempt_count, reprocess_status, first_seen_at, last_seen_at, resolved_at
    ) VALUES (?, ?, ?, 'unknown', NULL, NULL, ?, NULL, NULL,
      'operator@example.invalid', 'reports@example.invalid', NULL,
      ?, 1, ?, 'broken-invariant', ?, 1, 'pending', ?, ?, NULL)`,
  );
  for (const [kind, attachmentIndex] of [
    ["processing-failure", 0],
    ["dead-letter", -1],
  ]) {
    insert.run(
      TENANT_B,
      FOREIGN_SYNTHETIC_OBJECT_KEY,
      kind,
      attachmentIndex,
      NOW,
      "f".repeat(64),
      FOREIGN_MARKER,
      NOW,
      NOW,
    );
  }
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

function seedWave24CollectionEvidence(sqlite) {
  sqlite
    .prepare(
      `INSERT INTO registration_state (
        tenant_id, domain, observed_at, expires_at, lock_codes_json,
        nameservers_json, registrant_handle, delegation_signed, rdap_url,
        changed_fields_json
      ) VALUES (?, ?, ?, NULL, '[]', '[]', ?, 1, ?, '[]')`,
    )
    .run(TENANT_B, SHARED_DOMAIN, NOW, FOREIGN_MARKER, `https://${FOREIGN_MARKER}.invalid/rdap`);
  sqlite
    .prepare(
      `INSERT INTO dependency_state (
        tenant_id, policy_domain, dependency_kind, dependency, status,
        previous_status, detail, checked_at, state_changed_at
      ) VALUES (?, ?, 'spf-include', ?, 'healthy', NULL, ?, ?, ?)`,
    )
    .run(TENANT_B, SHARED_DOMAIN, `${FOREIGN_MARKER}.invalid`, FOREIGN_MARKER, NOW, NOW);
  sqlite
    .prepare(
      `INSERT INTO domain_dns_snapshot (
        tenant_id, id, domain, observed_at, trigger
      ) VALUES (?, ?, ?, ?, 'scheduled')`,
    )
    .run(TENANT_B, `${FOREIGN_MARKER}-snapshot`, SHARED_DOMAIN, NOW);
  sqlite
    .prepare(
      `INSERT INTO dkim_key_observation (
        tenant_id, snapshot_id, domain, selector, lookup_name, observed_at,
        state, answer_count, key_fingerprint, cname_target
      ) VALUES (?, ?, ?, ?, ?, ?, 'absent', 0, NULL, NULL)`,
    )
    .run(
      TENANT_B,
      `${FOREIGN_MARKER}-snapshot`,
      SHARED_DOMAIN,
      FOREIGN_MARKER,
      `${FOREIGN_MARKER}._domainkey.${SHARED_DOMAIN}`,
      NOW,
    );
  sqlite
    .prepare(
      `INSERT INTO subdomain_observation (
        tenant_id, policy_domain, subdomain, provenance, first_observed_at,
        last_observed_at
      ) VALUES (?, ?, ?, 'certificate-transparency', ?, ?)`,
    )
    .run(TENANT_B, SHARED_DOMAIN, `${FOREIGN_MARKER}.${SHARED_DOMAIN}`, NOW, NOW);
}

function seedWave27ForeignState(sqlite) {
  sqlite
    .prepare(
      `INSERT INTO correspondent (
        tenant_id, sender_domain, first_seen_at, last_seen_at, observed_count
      ) VALUES (?, ?, ?, ?, 1)`,
    )
    .run(TENANT_B, FOREIGN_CORRESPONDENT, NOW, NOW);
  sqlite
    .prepare(
      `INSERT INTO correspondent_posture (
        tenant_id, correspondent_domain, assessed_at, dmarc_record_validity,
        dmarc_policy_strength, mta_sts_state, score, previous_score, regression_detected
      ) VALUES (?, ?, ?, 'valid', 'reject', 'enforced', 100, 90, 0)`,
    )
    .run(TENANT_B, FOREIGN_CORRESPONDENT, NOW);
  sqlite
    .prepare(
      `INSERT INTO inbound_signal (
        tenant_id, signal_id, kind, subject_correspondent_domain,
        evidence_json, observed_at, dedupe_key
      ) VALUES (?, ?, 'lookalike', ?, ?, ?, ?)`,
    )
    .run(
      TENANT_B,
      `${FOREIGN_MARKER}-signal`,
      FOREIGN_CORRESPONDENT,
      JSON.stringify({ marker: FOREIGN_MARKER }),
      NOW,
      `${FOREIGN_MARKER}-signal-dedupe`,
    );
  sqlite
    .prepare(
      `INSERT INTO inbound_assessability (tenant_id, status, assessed_at, reason)
       VALUES (?, 'not-assessable', ?, ?)`,
    )
    .run(TENANT_B, NOW, FOREIGN_MARKER);
  sqlite
    .prepare(
      "INSERT INTO lookalike_finding(tenant_id,domain,id,candidate,issuance_id,observed_at,expires_at,techniques,source) VALUES(?,?,?,?,?,?,?,?,?)",
    )
    .run(
      TENANT_B,
      FOREIGN_DOMAIN,
      "a".repeat(32),
      FOREIGN_MARKER,
      "ct",
      NOW,
      NOW,
      "replacement",
      "primary",
    );
  sqlite
    .prepare(
      `INSERT INTO hosted_spf_target (
        tenant_id, target_id, policy_domain, desired_revision_id, active_revision_id,
        status, created_at, updated_at, last_verified_at, stale_at, failure_code
      ) VALUES (?, ?, ?, NULL, NULL, 'pending', ?, ?, NULL, NULL, NULL)`,
    )
    .run(TENANT_B, `${FOREIGN_MARKER}-hosted-spf`, FOREIGN_DOMAIN, NOW, NOW);
  sqlite
    .prepare(
      `INSERT INTO relay_credential (
        tenant_id, credential_id, secret_hash, from_domain, envelope_allowlist_json,
        rate_limit_per_minute, state, rotated_from_credential_id, issued_at, revoked_at
      ) VALUES (?, ?, ?, ?, ?, 1, 'active', NULL, ?, NULL)`,
    )
    .run(
      TENANT_B,
      FOREIGN_RELAY_CREDENTIAL,
      "f".repeat(64),
      FOREIGN_DOMAIN,
      JSON.stringify([`${FOREIGN_MARKER}@example.invalid`]),
      NOW,
    );
  sqlite
    .prepare(
      `INSERT INTO probe_address (
        tenant_id, domain, token_hash, issued_at, expires_at, revoked_at
      ) VALUES (?, ?, ?, ?, '2026-09-23T12:00:00.000Z', NULL)`,
    )
    .run(TENANT_B, FOREIGN_DOMAIN, "e".repeat(64), NOW);
  sqlite
    .prepare(
      `INSERT INTO probe_result (
        tenant_id, result_id, domain, received_at, verdicts_json, explanation_json
      ) VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      TENANT_B,
      `${FOREIGN_MARKER}-probe-result`,
      FOREIGN_DOMAIN,
      NOW,
      JSON.stringify({ dmarc: "pass" }),
      JSON.stringify([FOREIGN_MARKER]),
    );
  sqlite
    .prepare(
      `INSERT INTO inbound_channel_v2 (
        tenant_id, channel_id, opt_in_state, address_token, provider_path,
        receipt_verification_state, enabled_at, receipt_observed_at, updated_at
      ) VALUES (?, ?, 'enabled', ?, 'microsoft-365', 'unverified', ?, NULL, ?)`,
    )
    .run(TENANT_B, "d".repeat(32), "d".repeat(48), NOW, NOW);
}

function seedForeignBimiReportingEvidence(sqlite, reportId) {
  const projection = {
    status: "malformed",
    draftVersion: "draft-adams-bimi-reporting-11",
    namespace: `urn:${FOREIGN_MARKER}`,
    issues: [FOREIGN_MARKER],
    domains: [],
  };
  sqlite
    .prepare(
      `INSERT INTO bimi_reporting_evidence (
        tenant_id, report_id, policy_domain, namespace, status, projection_json, observed_at
      ) VALUES (?, ?, ?, ?, 'malformed', ?, ?)`,
    )
    .run(TENANT_B, reportId, FOREIGN_DOMAIN, projection.namespace, JSON.stringify(projection), NOW);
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

function seedSourceEntity(sqlite, tenantId, sourceIp, entityKey, marker) {
  sqlite
    .prepare(
      `INSERT INTO source_entity (
        tenant_id, entity_key, name, attribution, weak, proposed_decision
      ) VALUES (?, ?, ?, 'ptr-base-domain', 0, NULL)`,
    )
    .run(tenantId, entityKey, marker);
  sqlite
    .prepare(
      `INSERT INTO source_entity_address (tenant_id, source_ip, entity_key)
       VALUES (?, ?, ?)`,
    )
    .run(tenantId, sourceIp, entityKey);
  sqlite
    .prepare(
      `INSERT INTO source_entity_decision (
        tenant_id, entity_key, decision, operator_override, decided_at, decided_by
      ) VALUES (?, ?, 'uncategorized', 0, ?, ?)`,
    )
    .run(tenantId, entityKey, NOW, marker);
}

function sideEffectSnapshot(sqlite, archive, referenceData, queue, coordinators) {
  return {
    tenantA: tenantSnapshot(sqlite, TENANT_A, new Set(["audit_event"])),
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

function tenantSnapshot(sqlite, tenantId, excluded = new Set()) {
  const snapshot = {};
  for (const table of tenantTables(sqlite).filter((table) => !excluded.has(table))) {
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

function tenantTableCount(sqlite, table, tenantId) {
  return Number(
    sqlite
      .prepare(`SELECT COUNT(*) AS count FROM ${quotedIdentifier(table)} WHERE tenant_id = ?`)
      .get(tenantId).count,
  );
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
  // Source-table delete triggers can recreate zero/negative projection rows after its alphabetical
  // pass, so clear the derived table after every trigger source is empty.
  sqlite.exec('DELETE FROM "diagnostics_daily_counters"');
  sqlite.exec("PRAGMA foreign_keys = ON");
  archive.clear();
  referenceData.clear();
  queue.clear();
  coordinators.clear();
}

it("creates one approval workflow for scheduled managed drift in the bound tenant", async () => {
  const sqlite = migratedDatabase();
  try {
    sqlite
      .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
      .run(TENANT_A, "Synthetic tenant", NOW);
    seedDomain(sqlite, TENANT_A, SHARED_DOMAIN, "own");
    for (const [id, time, state, value] of [
      ["previous", ANCHOR, "present", "v=DMARC1;"],
      ["current", NOW, "absent", null],
    ]) {
      sqlite
        .prepare(
          "INSERT INTO domain_dns_snapshot (tenant_id,id,domain,observed_at,trigger) VALUES (?,?,?,?,'scheduled')",
        )
        .run(TENANT_A, id, SHARED_DOMAIN, time);
      sqlite
        .prepare(
          "INSERT INTO domain_dns_snapshot_record (tenant_id,snapshot_id,record_kind,lookup_name,record_type,selector_key,answer_index,state,value) VALUES (?,?,'external-authorization',?,'TXT','',0,?,?)",
        )
        .run(TENANT_A, id, SHARED_DOMAIN + "._report._dmarc.reports.example.invalid", state, value);
    }
    const create = vi.fn(async () => {});
    const applyExactValue = vi.fn();
    const detector = new PendingChangeDetector(
      {},
      {
        DB: d1Database(sqlite),
        DEFAULT_TENANT_ID: TENANT_A,
        REPORTING_DOMAIN: "reports.example.invalid",
        REPORT_AUTH_DNS: { applyExactValue, readBack: vi.fn() },
        PENDING_CHANGES_WORKFLOW: { create },
      },
    );
    await expect(detector.detect(TENANT_B, SHARED_DOMAIN)).rejects.toThrow();
    expect(await detector.detect(TENANT_A, SHARED_DOMAIN)).toBe(1);
    expect(await detector.detect(TENANT_A, SHARED_DOMAIN)).toBe(0);
    expect(create).toHaveBeenCalledOnce();
    expect(applyExactValue).not.toHaveBeenCalled();
    expect(
      sqlite
        .prepare("SELECT tenant_id,policy_domain,state,proposed_values_json FROM pending_change")
        .all(),
    ).toEqual([
      {
        tenant_id: TENANT_A,
        policy_domain: SHARED_DOMAIN,
        state: "pending",
        proposed_values_json: '["v=DMARC1;"]',
      },
    ]);
  } finally {
    sqlite.close();
  }
});
