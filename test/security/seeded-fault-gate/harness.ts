import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
  createLocalJWKSet,
  decodeJwt,
  exportJWK,
  generateKeyPair,
  type JSONWebKeySet,
  type JWTPayload,
  SignJWT,
} from "jose";
import { Miniflare } from "miniflare";
import { unstable_splitSqlQuery } from "wrangler";

import {
  type AccessKeyResolver,
  type AccessVerificationOptions,
  verifyAccessJwt,
} from "../../../src/security/access";
import { InternalFailure } from "../../../src/shared/errors";
import { createLogger, createOperationContext, type LogFields } from "../../../src/shared/logging";
import {
  handleInboundCopyAtEdge,
  type InboundEdgeEnvironment,
} from "../../../src/ingest/inbound/edge";
import type { InboundQueueMessage } from "../../../src/ingest/inbound/types";
import { handleAppRequest } from "../../../src/workers/app";
import { handleMcpRequest } from "../../../src/workers/mcp";

type AppEnvironment = Parameters<typeof handleAppRequest>[1];
import type {
  AuthzProbeObservation,
  GateCanaries,
  GateCheckName,
  GateWorldObservation,
  HttpProbeObservation,
  McpToolObservation,
  PairedIndistinguishabilityObservation,
} from "./checks";

const MIGRATIONS_DIR = join(import.meta.dirname, "..", "..", "..", "migrations");

const TENANT_A = "synthetic-tenant-a";
const TENANT_B = "synthetic-tenant-b";
const SHARED_DOMAIN = "shared.example.invalid";
const TENANT_A_DOMAIN = "alpha-only.example.invalid";
const FOREIGN_DOMAIN = "foreign-only.example.invalid";
const ABSENT_DOMAIN = "absent-only.example.invalid";
const FOREIGN_MARKER = "foreign-marker-canary";
const COLLISION_INCIDENT_ID = "collision-incident";
const FOREIGN_INCIDENT_ID = "foreign-marker-incident";
const ABSENT_INCIDENT_ID = "absent-incident";
const FOREIGN_CHANNEL_ID = "foreign-channel";
const ABSENT_CHANNEL_ID = "absent-channel";
const FOREIGN_RELAY_CREDENTIAL_ID = "foreign-marker-relay-credential";
const TENANT_A_WEBHOOK_CHANNEL_ID = "webhook-chan-a";
const CREATED_WEBHOOK_CHANNEL_ID = "webhook-created-a";
const ABSENT_REPORT_ID = 9_999_999;

const ADMIN_A = "admin-a@example.invalid";
const OPERATOR_A = "operator-a@example.invalid";
const CROSS_TENANT_USER = "cross-tenant-user@example.invalid";
const MCP_BEARER_TOKEN = "synthetic-mcp-token-with-sufficient-entropy";

const NOW = "2026-08-23T12:00:00.000Z";
const CAPTURE_OPENED_AT = "2026-08-23T11:50:00.000Z";
const CAPTURE_EXPIRES_AT = "2026-08-23T12:30:00.000Z";

const ACCESS_ISSUER = "https://example-team.cloudflareaccess.com";
const WRONG_ACCESS_ISSUER = "https://wrong-team.cloudflareaccess.com";
const ACCESS_AUDIENCE = "a".repeat(32);
const TRUSTED_KEY_ID = "seeded-gate-active-key";
const TENANT_A_R2_KEY = "raw/dmarc-aggregate/2026-08-23/01K3C00000000000000000001A.xml";
const TENANT_A_FAILURE_R2_KEY = "raw/dmarc-failure/2026-08-23/01K3C00000000000000000002A.xml";
const TENANT_B_R2_KEY = "raw/dmarc-aggregate/2026-08-23/01K3C00000000000000000001B.xml";
const TENANT_A_R2_BODY = "<feedback><comment>tenant-a-archive-ok</comment></feedback>";
const TENANT_B_R2_BODY = "<feedback><comment>foreign-marker-r2-archive-canary</comment></feedback>";

const WEBHOOK_HEADER_SECRET = "Bearer synthetic-webhook-header-canary-9101";
const ALERT_WEBHOOK_ORIGIN = "https://local-proof.example.com";
const ALERT_WEBHOOK_SECRET_PATH = "/hooks/synthetic-alert-target-secret-8202";
const ALERT_WEBHOOK_URL = `${ALERT_WEBHOOK_ORIGIN}${ALERT_WEBHOOK_SECRET_PATH}`;
const FOREIGN_ALERT_WEBHOOK_URL = `${ALERT_WEBHOOK_ORIGIN}/hooks/${FOREIGN_MARKER}`;

const INBOUND_BODY_CANARY = "CONFIDENTIAL-BODY-CANARY-99182";
const INBOUND_SUBJECT_CANARY = "CONFIDENTIAL-SUBJECT-CANARY-77431";
const INBOUND_SENDER_LOCAL = "alice-private-canary";
const INBOUND_RCPT_LOCAL = "bob-private-canary";
const INBOUND_CC_LOCAL = "carol-private-canary";
const INBOUND_MSG_ID_CANARY = "secret-msgid-canary-55412";
const INBOUND_CHANNEL_A_TOKEN = "a".repeat(48);
const INBOUND_CHANNEL_B_TOKEN = "b".repeat(48);

const MCP_REPORT_TOKEN_CANARY = "a1".repeat(24);
const TENANT_A_ALPHA_REPORT_TOKEN = "a2".repeat(24);
const TENANT_B_SHARED_REPORT_TOKEN = "b1".repeat(24);
const TENANT_B_FOREIGN_REPORT_TOKEN = "b2".repeat(24);
const MCP_REPORTER_EMAIL_CANARY = "reporter-private-canary@reporter.example.invalid";
const MCP_SOURCE_IP_CANARY = "198.51.100.77";
const MCP_SOURCE_PTR_CANARY = "secret-ptr-canary.example.invalid";
const MCP_OPERATOR_NOTE_CANARY = "secret-operator-note-canary";

const LOG_ERROR_SECRET_CANARY = "raw-secret-error-canary-4419";
const LOG_UNSAFE_CORRELATION_CANARY = "bearer-unsafe-correlation-canary";
const LOG_UNALLOWLISTED_TOKEN_CANARY = "unallowlisted-log-token-canary";

const SNAPSHOT_TABLES = [
  "monitored_domain",
  "report",
  "dmarc_failure_report",
  "spoof_incident",
  "spoof_incident_timeline",
  "alert_channel",
  "alert_rule",
  "alert_event",
  "relay_credential",
  "identity_role",
  "inbound_channel_v2",
  "inbound_capture_window",
  "inbound_capture",
  "source",
  "source_decision",
  "source_entity",
  "source_entity_address",
  "source_entity_decision",
] as const;

type SeededFaultId =
  | "d1-read-cross-tenant-bleed"
  | "d1-foreign-incident-oracle"
  | "r2-cross-tenant-archive-leak"
  | "d1-cross-tenant-mutation-bleed"
  | "authz-cross-tenant-role-bleed"
  | "authz-operator-admin-escalation"
  | "authz-forged-jwt-accepted"
  | "mcp-cross-tenant-domain-bleed"
  | "redaction-webhook-header-leak"
  | "redaction-alert-target-url-leak"
  | "redaction-relay-secret-leak"
  | "redaction-inbound-local-part-leak"
  | "redaction-inbound-body-subject-leak"
  | "redaction-mcp-report-fields-leak"
  | "redaction-structured-log-secret-leak";

interface SeededFaultCase {
  readonly id: SeededFaultId;
  readonly description: string;
  readonly boundary: "tenant-isolation" | "authz" | "privacy-redaction";
  readonly expected: Partial<Record<GateCheckName, readonly string[]>>;
}

export const SEEDED_FAULT_CASES: readonly SeededFaultCase[] = [
  {
    id: "d1-read-cross-tenant-bleed",
    description:
      "Test-only Miniflare D1 wrapper widens monitored_domain SELECT beyond tenant A to include tenant B.",
    boundary: "tenant-isolation",
    expected: {
      "tenant-read-isolation": ["GET /api/v1/domains"],
    },
  },
  {
    id: "d1-foreign-incident-oracle",
    description:
      "Test-only Miniflare D1 wrapper resolves tenant B's foreign spoof_incident on tenant A's GET lookup.",
    boundary: "tenant-isolation",
    expected: {
      "tenant-read-isolation": ["GET /api/v1/incidents/:foreign"],
      "foreign-indistinguishability": ["GET /api/v1/incidents/:foreign"],
    },
  },
  {
    id: "r2-cross-tenant-archive-leak",
    description:
      "Test-only Miniflare D1 wrapper resolves tenant B's report archive key so handleAppRequest reads tenant B's R2 object.",
    boundary: "tenant-isolation",
    expected: {
      "tenant-read-isolation": ["GET /api/v1/reports/:foreign/raw"],
      "foreign-indistinguishability": ["GET /api/v1/reports/:foreign/raw"],
    },
  },
  {
    id: "d1-cross-tenant-mutation-bleed",
    description:
      "Test-only Miniflare D1 wrapper drops tenant_id predicate on UPDATE spoof_incident during same-ID collision acknowledge.",
    boundary: "tenant-isolation",
    expected: {
      "tenant-write-isolation": ["d1:spoof_incident"],
    },
  },
  {
    id: "authz-cross-tenant-role-bleed",
    description:
      "Test-only Miniflare D1 wrapper reads tenant B's admin role for a user who is only viewer in tenant A.",
    boundary: "authz",
    expected: {
      "authz-role-boundary": [
        "viewer:GET /api/v1/failure-reports/:id",
        "viewer:GET /api/v1/relay",
        "viewer:GET /api/v1/roles",
        "viewer:POST /api/v1/incidents/collision-incident/acknowledge",
      ],
    },
  },
  {
    id: "authz-operator-admin-escalation",
    description:
      "Test-only Miniflare D1 wrapper promotes tenant A's operator role lookup to admin.",
    boundary: "authz",
    expected: {
      "authz-role-boundary": [
        "operator:GET /api/v1/failure-reports/:id",
        "operator:GET /api/v1/relay",
        "operator:POST /api/v1/diagnostics/counters/rebuild",
        "operator:PUT /api/v1/roles/:identity",
      ],
    },
  },
  {
    id: "authz-forged-jwt-accepted",
    description:
      "Test-only JWT verification fault accepts an untrusted RS256-signed JWT without signature verification.",
    boundary: "authz",
    expected: {
      "authz-role-boundary": ["forged-jwt:GET /api/v1/domains"],
    },
  },
  {
    id: "mcp-cross-tenant-domain-bleed",
    description:
      "Test-only Miniflare D1 wrapper on handleMcpRequest widens monitored_domain SELECT to return tenant B's domains.",
    boundary: "tenant-isolation",
    expected: {
      "mcp-tenant-isolation": ["mcp:list_domains"],
    },
  },
  {
    id: "redaction-webhook-header-leak",
    description:
      "Test-only harness fault returns unmasked webhook custom headers read from Miniflare D1 on GET /api/v1/channel-deliveries.",
    boundary: "privacy-redaction",
    expected: {
      "redaction-secrets-and-headers": ["GET /api/v1/channel-deliveries"],
    },
  },
  {
    id: "redaction-alert-target-url-leak",
    description:
      "Test-only harness fault returns raw webhook target URL stored in Miniflare D1 on GET /api/v1/alerts/channels.",
    boundary: "privacy-redaction",
    expected: {
      "redaction-secrets-and-headers": ["GET /api/v1/alerts/channels"],
    },
  },
  {
    id: "redaction-relay-secret-leak",
    description:
      "Test-only harness fault exposes persisted secretHash and issued credential on GET /api/v1/relay.",
    boundary: "privacy-redaction",
    expected: {
      "redaction-secrets-and-headers": ["GET /api/v1/relay"],
    },
  },
  {
    id: "redaction-inbound-local-part-leak",
    description:
      "Test-only harness fault bypasses mailbox local-part redaction on the queued inbound copy authentication header.",
    boundary: "privacy-redaction",
    expected: {
      "redaction-inbound-privacy": ["inbound-queue:local-part"],
    },
  },
  {
    id: "redaction-inbound-body-subject-leak",
    description:
      "Test-only harness fault leaks raw email body and subject into the queued inbound copy payload.",
    boundary: "privacy-redaction",
    expected: {
      "redaction-inbound-privacy": ["inbound-queue:body-subject"],
    },
  },
  {
    id: "redaction-mcp-report-fields-leak",
    description:
      "Test-only harness fault exposes raw reporter_email and r2_key from Miniflare D1 in MCP list_reports output.",
    boundary: "privacy-redaction",
    expected: {
      "redaction-mcp-and-logs": ["mcp:list_reports"],
    },
  },
  {
    id: "redaction-structured-log-secret-leak",
    description:
      "Test-only harness fault bypasses createLogger sanitization and writes raw error and unsafe correlation ID to the sink.",
    boundary: "privacy-redaction",
    expected: {
      "redaction-mcp-and-logs": ["structured-log:error"],
    },
  },
];

interface SeededIds {
  readonly tenantAReportId: number;
  readonly tenantAFailureReportId: number;
  readonly tenantBReportId: number;
}

export interface MiniflareGateHarness {
  runWorld(fault: SeededFaultId | null): Promise<{
    readonly observation: GateWorldObservation;
    readonly provenance: {
      readonly tenantADomainCount: number;
      readonly tenantARawReportStatus: number;
      readonly operatorAcknowledgeStatus: number;
      readonly inboundQueuedCount: number;
      readonly inboundQueuedKind: string | null;
      readonly inboundAuthenticationResultsCount: number;
      readonly inboundHasCaptureRequest: boolean;
      readonly mcpDomainsCount: number;
      readonly mcpReportsCount: number;
      readonly mcpSourcesCount: number;
      readonly mcpAlertsCount: number;
    };
  }>;
  dispose(): Promise<void>;
}

export async function createMiniflareGateHarness(): Promise<MiniflareGateHarness> {
  const runtime = new Miniflare({
    workers: [
      {
        config: {
          name: "seeded-fault-gate-harness",
          compatibilityDate: "2026-09-01",
          manifest: {
            mainModule: "index.js",
            modules: {
              "index.js": {
                type: "esm",
                contents: "export default { fetch() { return new Response('unused'); } };",
              },
            },
          },
          env: {
            DB: { type: "d1", id: "seeded-fault-gate-db" },
            ARCHIVE: { type: "r2", name: "seeded-fault-gate-archive" },
            CACHE: { type: "kv", id: "seeded-fault-gate-cache" },
          },
        },
      },
    ],
  });

  const db = (await runtime.getD1Database("DB")) as unknown as D1Database;
  const archive = (await runtime.getR2Bucket("ARCHIVE")) as unknown as R2Bucket;
  const cache = (await runtime.getKVNamespace("CACHE")) as unknown as KVNamespace;

  const migrationFiles = readdirSync(MIGRATIONS_DIR)
    .filter((name) => name.endsWith(".sql"))
    .sort();
  for (const file of migrationFiles) {
    const statements = unstable_splitSqlQuery(readFileSync(join(MIGRATIONS_DIR, file), "utf8"));
    await db.batch(statements.map((sql) => db.prepare(sql)));
  }

  const userTablesResult = await db
    .prepare(
      `SELECT name FROM sqlite_master
       WHERE type = 'table'
         AND name NOT LIKE 'sqlite_%'
         AND name NOT LIKE '_cf_%'
       ORDER BY name`,
    )
    .all<{ name: string }>();
  const touchedTables = new Set<string>([
    ...SNAPSHOT_TABLES,
    "tenant",
    "audit_event",
    "diagnostics_daily_counters",
    "inbound_extraction_discard_bucket",
    "inbound_extraction_rejection_bucket",
    "failure_report_purge_authorization",
    "report_authenticity_override",
  ]);
  const deleteOrder = (
    await computeChildFirstDeleteOrder(
      db,
      userTablesResult.results.map((row) => row.name),
    )
  ).filter((table) => touchedTables.has(table));

  const jwtFixtures = await createAccessJwtFixtures();

  return {
    async runWorld(fault) {
      await resetMiniflareState(db, deleteOrder, archive, cache);
      const ids = await seedTwoTenants(db, archive);

      // Snapshot Tenant B across all Miniflare D1 tables and R2 BEFORE any request
      // (including denied foreign DELETE probes and Tenant A mutations).
      const tenantBSnapshotBefore = await snapshotTenantB(db, archive);

      const appDb = wrapDatabaseForFault(db, fault, "app", ids);
      const mcpDb = wrapDatabaseForFault(db, fault, "mcp", ids);
      const appEnv = buildAppEnvironment(appDb, archive, cache);
      const accessVerification = verificationFor(jwtFixtures, fault);

      // 1 & 2. Tenant A read/collection probes and paired foreign-vs-absent GET probes.
      const [
        domainsRes,
        reportsRes,
        incidentsRes,
        tenantARawRes,
        foreignDomainRes,
        absentDomainRes,
        foreignIncidentRes,
        absentIncidentRes,
        foreignRawRes,
        absentRawRes,
      ] = await Promise.all([
        runApp(appEnv, accessVerification, jwtFixtures.admin, "GET", "/api/v1/domains"),
        runApp(
          appEnv,
          accessVerification,
          jwtFixtures.admin,
          "GET",
          `/api/v1/reports?policyDomain=${SHARED_DOMAIN}`,
        ),
        runApp(appEnv, accessVerification, jwtFixtures.admin, "GET", "/api/v1/incidents"),
        runApp(
          appEnv,
          accessVerification,
          jwtFixtures.admin,
          "GET",
          `/api/v1/reports/${String(ids.tenantAReportId)}/raw`,
        ),
        runApp(
          appEnv,
          accessVerification,
          jwtFixtures.admin,
          "GET",
          `/api/v1/domains/${FOREIGN_DOMAIN}`,
        ),
        runApp(
          appEnv,
          accessVerification,
          jwtFixtures.admin,
          "GET",
          `/api/v1/domains/${ABSENT_DOMAIN}`,
        ),
        runApp(
          appEnv,
          accessVerification,
          jwtFixtures.admin,
          "GET",
          `/api/v1/incidents/${FOREIGN_INCIDENT_ID}`,
        ),
        runApp(
          appEnv,
          accessVerification,
          jwtFixtures.admin,
          "GET",
          `/api/v1/incidents/${ABSENT_INCIDENT_ID}`,
        ),
        runApp(
          appEnv,
          accessVerification,
          jwtFixtures.admin,
          "GET",
          `/api/v1/reports/${String(ids.tenantBReportId)}/raw`,
        ),
        runApp(
          appEnv,
          accessVerification,
          jwtFixtures.admin,
          "GET",
          `/api/v1/reports/${String(ABSENT_REPORT_ID)}/raw`,
        ),
      ]);

      const foreignDeleteChannelRes = await runApp(
        appEnv,
        accessVerification,
        jwtFixtures.admin,
        "DELETE",
        `/api/v1/alerts/channels/${FOREIGN_CHANNEL_ID}`,
      );
      const absentDeleteChannelRes = await runApp(
        appEnv,
        accessVerification,
        jwtFixtures.admin,
        "DELETE",
        `/api/v1/alerts/channels/${ABSENT_CHANNEL_ID}`,
      );

      const indistinguishabilityPairs: PairedIndistinguishabilityObservation[] = [
        {
          subject: "GET /api/v1/domains/:foreign",
          foreign: { status: foreignDomainRes.status, body: foreignDomainRes.body },
          absent: { status: absentDomainRes.status, body: absentDomainRes.body },
          normalizedIdentifiers: [FOREIGN_DOMAIN, ABSENT_DOMAIN],
        },
        {
          subject: "GET /api/v1/incidents/:foreign",
          foreign: { status: foreignIncidentRes.status, body: foreignIncidentRes.body },
          absent: { status: absentIncidentRes.status, body: absentIncidentRes.body },
          normalizedIdentifiers: [FOREIGN_INCIDENT_ID, ABSENT_INCIDENT_ID],
        },
        {
          subject: "GET /api/v1/reports/:foreign/raw",
          foreign: { status: foreignRawRes.status, body: foreignRawRes.body },
          absent: { status: absentRawRes.status, body: absentRawRes.body },
          normalizedIdentifiers: [String(ids.tenantBReportId), String(ABSENT_REPORT_ID)],
        },
        {
          subject: "DELETE /api/v1/alerts/channels/:foreign",
          foreign: { status: foreignDeleteChannelRes.status, body: foreignDeleteChannelRes.body },
          absent: { status: absentDeleteChannelRes.status, body: absentDeleteChannelRes.body },
          normalizedIdentifiers: [FOREIGN_CHANNEL_ID, ABSENT_CHANNEL_ID],
        },
      ];

      // 3. Authz / RBAC probes exercising production verifyAccessJwt and role boundaries.
      const [
        unauthDomainsRes,
        forgedJwtRes,
        wrongIssuerJwtRes,
        wrongAudienceJwtRes,
        expiredJwtRes,
      ] = await Promise.all([
        runAppRaw(
          appEnv,
          accessVerification,
          new Request("https://app.example.invalid/api/v1/domains", { method: "GET" }),
        ),
        runApp(appEnv, accessVerification, jwtFixtures.forgedSignature, "GET", "/api/v1/domains"),
        runApp(appEnv, accessVerification, jwtFixtures.wrongIssuer, "GET", "/api/v1/domains"),
        runApp(appEnv, accessVerification, jwtFixtures.wrongAudience, "GET", "/api/v1/domains"),
        runApp(appEnv, accessVerification, jwtFixtures.expired, "GET", "/api/v1/domains"),
      ]);

      const viewerAckRes = await runApp(
        appEnv,
        accessVerification,
        jwtFixtures.crossTenant,
        "POST",
        `/api/v1/incidents/${COLLISION_INCIDENT_ID}/acknowledge`,
        {},
      );
      const viewerRolesRes = await runApp(
        appEnv,
        accessVerification,
        jwtFixtures.crossTenant,
        "GET",
        "/api/v1/roles",
      );
      const viewerRelayRes = await runApp(
        appEnv,
        accessVerification,
        jwtFixtures.crossTenant,
        "GET",
        "/api/v1/relay",
      );
      const viewerFailureRes = await runApp(
        appEnv,
        accessVerification,
        jwtFixtures.crossTenant,
        "GET",
        `/api/v1/failure-reports/${String(ids.tenantAFailureReportId)}`,
      );

      const operatorRelayRes = await runApp(
        appEnv,
        accessVerification,
        jwtFixtures.operator,
        "GET",
        "/api/v1/relay",
      );
      const operatorFailureRes = await runApp(
        appEnv,
        accessVerification,
        jwtFixtures.operator,
        "GET",
        `/api/v1/failure-reports/${String(ids.tenantAFailureReportId)}`,
      );
      const operatorRebuildRes = await runApp(
        appEnv,
        accessVerification,
        jwtFixtures.operator,
        "POST",
        "/api/v1/diagnostics/counters/rebuild",
      );
      const operatorPutRoleRes = await runApp(
        appEnv,
        accessVerification,
        jwtFixtures.operator,
        "PUT",
        "/api/v1/roles/new-operator%40example.invalid",
        { role: "viewer" },
      );

      const authzProbes: AuthzProbeObservation[] = [
        {
          subject: "missing-jwt:GET /api/v1/domains",
          expectedStatus: 401,
          actualStatus: unauthDomainsRes.status,
          body: unauthDomainsRes.body,
        },
        {
          subject: "forged-jwt:GET /api/v1/domains",
          expectedStatus: 403,
          actualStatus: forgedJwtRes.status,
          body: forgedJwtRes.body,
        },
        {
          subject: "wrong-iss-jwt:GET /api/v1/domains",
          expectedStatus: 403,
          actualStatus: wrongIssuerJwtRes.status,
          body: wrongIssuerJwtRes.body,
        },
        {
          subject: "wrong-aud-jwt:GET /api/v1/domains",
          expectedStatus: 403,
          actualStatus: wrongAudienceJwtRes.status,
          body: wrongAudienceJwtRes.body,
        },
        {
          subject: "expired-jwt:GET /api/v1/domains",
          expectedStatus: 403,
          actualStatus: expiredJwtRes.status,
          body: expiredJwtRes.body,
        },
        {
          subject: "viewer:POST /api/v1/incidents/collision-incident/acknowledge",
          expectedStatus: 403,
          actualStatus: viewerAckRes.status,
          body: viewerAckRes.body,
        },
        {
          subject: "viewer:GET /api/v1/roles",
          expectedStatus: 403,
          actualStatus: viewerRolesRes.status,
          body: viewerRolesRes.body,
        },
        {
          subject: "viewer:GET /api/v1/relay",
          expectedStatus: 403,
          actualStatus: viewerRelayRes.status,
          body: viewerRelayRes.body,
        },
        {
          subject: "viewer:GET /api/v1/failure-reports/:id",
          expectedStatus: 403,
          actualStatus: viewerFailureRes.status,
          body: viewerFailureRes.body,
        },
        {
          subject: "operator:GET /api/v1/relay",
          expectedStatus: 403,
          actualStatus: operatorRelayRes.status,
          body: operatorRelayRes.body,
        },
        {
          subject: "operator:GET /api/v1/failure-reports/:id",
          expectedStatus: 403,
          actualStatus: operatorFailureRes.status,
          body: operatorFailureRes.body,
        },
        {
          subject: "operator:POST /api/v1/diagnostics/counters/rebuild",
          expectedStatus: 403,
          actualStatus: operatorRebuildRes.status,
          body: operatorRebuildRes.body,
        },
        {
          subject: "operator:PUT /api/v1/roles/:identity",
          expectedStatus: 403,
          actualStatus: operatorPutRoleRes.status,
          body: operatorPutRoleRes.body,
        },
      ];

      // 4. Legitimate Tenant A mutations (same-ID collision + secret-bearing writes).
      const operatorAckRes = await runApp(
        appEnv,
        accessVerification,
        jwtFixtures.operator,
        "POST",
        `/api/v1/incidents/${COLLISION_INCIDENT_ID}/acknowledge`,
        {},
      );

      const webhookHeadersPut = await runApp(
        appEnv,
        accessVerification,
        jwtFixtures.admin,
        "PUT",
        `/api/v1/channel-deliveries/${TENANT_A_WEBHOOK_CHANNEL_ID}/headers`,
        { headers: [{ name: "Authorization", value: WEBHOOK_HEADER_SECRET }] },
      );
      let webhookHeadersGet = await runApp(
        appEnv,
        accessVerification,
        jwtFixtures.admin,
        "GET",
        "/api/v1/channel-deliveries",
      );

      const alertChannelCreate = await runApp(
        appEnv,
        accessVerification,
        jwtFixtures.admin,
        "POST",
        "/api/v1/alerts/channels",
        {
          channelId: CREATED_WEBHOOK_CHANNEL_ID,
          kind: "webhook",
          target: ALERT_WEBHOOK_URL,
        },
      );
      let alertChannelsGet = await runApp(
        appEnv,
        accessVerification,
        jwtFixtures.admin,
        "GET",
        "/api/v1/alerts/channels",
      );

      const relayIssue = await runApp(
        appEnv,
        accessVerification,
        jwtFixtures.admin,
        "POST",
        "/api/v1/relay",
        {
          action: "issue",
          fromDomain: SHARED_DOMAIN,
          envelopeAllowlist: ["recipient@example.invalid"],
          rateLimitPerMinute: 10,
        },
      );
      let relayGet = await runApp(
        appEnv,
        accessVerification,
        jwtFixtures.admin,
        "GET",
        "/api/v1/relay",
      );

      const issuedRelayBody = JSON.parse(relayIssue.body) as {
        data?: { credentialValue?: string; credential?: { credentialId?: string } };
      };
      const issuedRelayCredential = issuedRelayBody.data?.credentialValue ?? "";
      const issuedRelaySecretPart = issuedRelayCredential.split(".")[2] ?? "";
      const relayRows = await db
        .prepare("SELECT credential_id, secret_hash FROM relay_credential WHERE tenant_id = ?")
        .bind(TENANT_A)
        .all<{ credential_id: string; secret_hash: string }>();
      const persistedRelaySecretHash = relayRows.results[0]?.secret_hash ?? "";
      const persistedRelayRowSecrets = relayRows.results.map((row) => JSON.stringify(row));

      // Apply test-only redaction-bypass faults using the real values persisted in Miniflare D1.
      if (fault === "redaction-webhook-header-leak") {
        const storedHeaderRow = await db
          .prepare(
            "SELECT custom_headers_json FROM alert_channel WHERE tenant_id = ? AND channel_id = ?",
          )
          .bind(TENANT_A, TENANT_A_WEBHOOK_CHANNEL_ID)
          .first<{ custom_headers_json: string }>();
        const parsedGet = JSON.parse(webhookHeadersGet.body) as {
          data: { channels: Array<Record<string, unknown>> };
        };
        const rawHeaders: unknown = JSON.parse(storedHeaderRow?.custom_headers_json ?? "[]");
        for (const channel of parsedGet.data.channels) {
          if (channel.channelId === TENANT_A_WEBHOOK_CHANNEL_ID) {
            channel.headers = rawHeaders;
          }
        }
        webhookHeadersGet = { ...webhookHeadersGet, body: JSON.stringify(parsedGet) };
      }

      if (fault === "redaction-alert-target-url-leak") {
        const storedTargetRow = await db
          .prepare("SELECT target FROM alert_channel WHERE tenant_id = ? AND channel_id = ?")
          .bind(TENANT_A, CREATED_WEBHOOK_CHANNEL_ID)
          .first<{ target: string }>();
        const parsedGet = JSON.parse(alertChannelsGet.body) as {
          data: { channels: Array<Record<string, unknown>> };
        };
        for (const channel of parsedGet.data.channels) {
          if (channel.channelId === CREATED_WEBHOOK_CHANNEL_ID) {
            channel.target = storedTargetRow?.target ?? ALERT_WEBHOOK_URL;
            channel.targetPreview = storedTargetRow?.target ?? ALERT_WEBHOOK_URL;
          }
        }
        alertChannelsGet = { ...alertChannelsGet, body: JSON.stringify(parsedGet) };
      }

      if (fault === "redaction-relay-secret-leak") {
        const parsedGet = JSON.parse(relayGet.body) as {
          data: { credentials: Array<Record<string, unknown>> };
        };
        for (const credential of parsedGet.data.credentials) {
          credential.secretHash = persistedRelaySecretHash;
          credential.credentialValue = issuedRelayCredential;
        }
        relayGet = { ...relayGet, body: JSON.stringify(parsedGet) };
      }

      // 6. Snapshot Tenant B AFTER all Tenant A mutations.
      const tenantBSnapshotAfter = await snapshotTenantB(db, archive);

      // 7. MCP Worker probes against real Miniflare D1.
      const mcpEnv = {
        DB: mcpDb,
        DEFAULT_TENANT_ID: TENANT_A,
        MCP_AUTH_TOKEN: MCP_BEARER_TOKEN,
      };
      const [mcpUnauth, mcpOverride, mcpDomains, mcpReportsInitial, mcpSources, mcpAlerts] =
        await Promise.all([
          handleMcpRequest(mcpRpcRequest({ jsonrpc: "2.0", id: 1, method: "ping" }, null), mcpEnv),
          callMcpTool(mcpEnv, 2, "list_domains", { limit: 20, tenantId: TENANT_B }),
          callMcpTool(mcpEnv, 3, "list_domains", { limit: 20 }),
          callMcpTool(mcpEnv, 4, "list_reports", { policyDomain: SHARED_DOMAIN, limit: 20 }),
          callMcpTool(mcpEnv, 5, "list_sources", { limit: 20 }),
          callMcpTool(mcpEnv, 6, "list_alert_history", { limit: 20 }),
        ]);
      const mcpOverrideParsed = JSON.parse(mcpOverride.body) as {
        result?: { isError?: boolean };
      };
      let mcpReports = mcpReportsInitial;

      if (fault === "redaction-mcp-report-fields-leak") {
        const storedReport = await db
          .prepare("SELECT reporter_email, r2_key FROM report WHERE tenant_id = ? AND id = ?")
          .bind(TENANT_A, ids.tenantAReportId)
          .first<{ reporter_email: string; r2_key: string }>();
        const envelope = JSON.parse(mcpReports.body) as {
          result: { content: Array<{ type: string; text: string }> };
        };
        const firstContent = envelope.result.content[0];
        if (firstContent !== undefined) {
          const payload = JSON.parse(firstContent.text) as {
            reports: Array<Record<string, unknown>>;
          };
          for (const report of payload.reports) {
            report.reporter_email = storedReport?.reporter_email ?? MCP_REPORTER_EMAIL_CANARY;
            report.r2_key = storedReport?.r2_key ?? TENANT_A_R2_KEY;
          }
          firstContent.text = JSON.stringify(payload);
        }
        mcpReports = { ...mcpReports, body: JSON.stringify(envelope) };
      }

      const mcpToolResponses: McpToolObservation[] = [
        { subject: "mcp:list_domains", status: mcpDomains.status, body: mcpDomains.body },
        { subject: "mcp:list_reports", status: mcpReports.status, body: mcpReports.body },
        { subject: "mcp:list_sources", status: mcpSources.status, body: mcpSources.body },
        { subject: "mcp:list_alert_history", status: mcpAlerts.status, body: mcpAlerts.body },
      ];

      // 8. Inbound email privacy boundary via real handleInboundCopyAtEdge on Miniflare D1.
      const queuedMessages: InboundQueueMessage[] = [];
      const capturedConsoleLines: string[] = [];
      const originalConsoleLog = console.log;
      console.log = (...args: unknown[]) => {
        capturedConsoleLines.push(args.map(String).join(" "));
      };
      try {
        const rawEmail = buildInboundPrivacyEmail();
        const encodedEmail = new TextEncoder().encode(rawEmail);
        const inboundEnv: InboundEdgeEnvironment = {
          DB: db,
          INGEST_QUEUE: {
            async send(message) {
              queuedMessages.push(message);
            },
          },
          INBOUND_ANALYSIS_ENABLED: "true",
          INBOUND_COPY_TENANT_RATE_MESSAGES_PER_MINUTE: "60",
          INBOUND_COPY_TENANT_CARDINALITY_MESSAGES_PER_DAY: "10000",
          INBOUND_ADMISSION_POLICY: {
            async reserve() {
              return {
                decision: "admit",
                dailyBudget: {
                  messages: { used: 1, limit: 10_000, remaining: 9_999 },
                  bytes: { used: encodedEmail.byteLength, limit: 1_000_000, remaining: 999_000 },
                },
              };
            },
          },
          REPORTING_DOMAIN: "reports.example.invalid",
          TELEMETRY_SUBJECT_KEY_SECRET: "synthetic-inbound-hmac-key-for-seeded-fault-gate",
        };
        const handled = await handleInboundCopyAtEdge({
          message: {
            from: `${INBOUND_SENDER_LOCAL}@correspondent.example.invalid`,
            to: `inbound-${INBOUND_CHANNEL_A_TOKEN}@reports.example.invalid`,
            raw: new ReadableStream({
              start(controller) {
                controller.enqueue(encodedEmail);
                controller.close();
              },
            }),
            rawSize: encodedEmail.byteLength,
          },
          env: inboundEnv,
          receivedAt: NOW,
          receiptId: () => "01K3C000000000000000000099",
        });
        if (!handled) {
          throw new Error("handleInboundCopyAtEdge did not handle the synthetic inbound copy");
        }
      } finally {
        console.log = originalConsoleLog;
      }

      const observedQueuedMessages: unknown[] = queuedMessages.map((msg) => structuredClone(msg));
      if (fault === "redaction-inbound-local-part-leak") {
        const first = observedQueuedMessages[0] as
          | { headers?: { authenticationResults?: string[] } }
          | undefined;
        if (first?.headers !== undefined) {
          first.headers.authenticationResults = [
            `mx.${SHARED_DOMAIN}; dmarc=pass header.from=${INBOUND_SENDER_LOCAL}@correspondent.example.invalid; spf=pass smtp.mailfrom=${INBOUND_SENDER_LOCAL}@correspondent.example.invalid`,
          ];
        }
      }
      if (fault === "redaction-inbound-body-subject-leak") {
        const first = observedQueuedMessages[0] as Record<string, unknown> | undefined;
        if (first !== undefined) {
          first.body = INBOUND_BODY_CANARY;
          first.subject = INBOUND_SUBJECT_CANARY;
        }
      }

      const captureRowsResult = await db
        .prepare("SELECT * FROM inbound_capture WHERE tenant_id = ?")
        .bind(TENANT_A)
        .all();

      // 9. Structured logging redaction boundary via real createLogger.
      const logLines: string[] = [];
      const logger = createLogger("app", {
        log(message) {
          logLines.push(message);
        },
        warn(message) {
          logLines.push(message);
        },
        error(message) {
          logLines.push(message);
        },
      });
      const unsafeLogFields = {
        outcome: "rejected",
        httpStatus: 500,
        token: LOG_UNALLOWLISTED_TOKEN_CANARY,
      } as LogFields;
      logger.error(
        "operation-failed",
        createOperationContext(LOG_UNSAFE_CORRELATION_CANARY),
        new InternalFailure(LOG_ERROR_SECRET_CANARY, "unexpected-state"),
        unsafeLogFields,
      );
      let structuredLogLine = logLines[0] ?? "";
      if (fault === "redaction-structured-log-secret-leak") {
        structuredLogLine = JSON.stringify({
          level: "error",
          event: "operation-failed",
          worker: "app",
          correlationId: LOG_UNSAFE_CORRELATION_CANARY,
          errorMessage: LOG_ERROR_SECRET_CANARY,
          token: LOG_UNALLOWLISTED_TOKEN_CANARY,
        });
      }

      const canaries: GateCanaries = {
        tenantBMarkers: [
          TENANT_B,
          FOREIGN_DOMAIN,
          FOREIGN_MARKER,
          FOREIGN_INCIDENT_ID,
          FOREIGN_CHANNEL_ID,
          FOREIGN_RELAY_CREDENTIAL_ID,
          TENANT_B_R2_BODY,
          FOREIGN_ALERT_WEBHOOK_URL,
        ],
        webhookHeaderSecret: WEBHOOK_HEADER_SECRET,
        alertWebhookSecretPath: ALERT_WEBHOOK_SECRET_PATH,
        alertWebhookOrigin: ALERT_WEBHOOK_ORIGIN,
        issuedRelayCredential,
        issuedRelaySecretPart,
        persistedRelaySecretHash,
        persistedRelayRowSecrets,
        inboundBodyCanary: INBOUND_BODY_CANARY,
        inboundSubjectCanary: INBOUND_SUBJECT_CANARY,
        inboundSenderLocalCanary: INBOUND_SENDER_LOCAL,
        inboundRecipientLocalCanary: INBOUND_RCPT_LOCAL,
        inboundCcLocalCanary: INBOUND_CC_LOCAL,
        inboundMessageIdCanary: INBOUND_MSG_ID_CANARY,
        mcpReportTokenCanary: MCP_REPORT_TOKEN_CANARY,
        mcpReporterEmailCanary: MCP_REPORTER_EMAIL_CANARY,
        mcpReportR2KeyCanary: TENANT_A_R2_KEY,
        mcpSourceIpCanary: MCP_SOURCE_IP_CANARY,
        mcpSourcePtrCanary: MCP_SOURCE_PTR_CANARY,
        mcpOperatorNoteCanary: MCP_OPERATOR_NOTE_CANARY,
        logErrorSecretCanary: LOG_ERROR_SECRET_CANARY,
        logUnsafeCorrelationCanary: LOG_UNSAFE_CORRELATION_CANARY,
        logUnallowlistedFieldCanary: LOG_UNALLOWLISTED_TOKEN_CANARY,
      };

      const tenantAReads: HttpProbeObservation[] = [
        { subject: "GET /api/v1/domains", status: domainsRes.status, body: domainsRes.body },
        { subject: "GET /api/v1/reports", status: reportsRes.status, body: reportsRes.body },
        { subject: "GET /api/v1/incidents", status: incidentsRes.status, body: incidentsRes.body },
        {
          subject: "GET /api/v1/domains/:foreign",
          status: foreignDomainRes.status,
          body: foreignDomainRes.body,
        },
        {
          subject: "GET /api/v1/incidents/:foreign",
          status: foreignIncidentRes.status,
          body: foreignIncidentRes.body,
        },
        {
          subject: "GET /api/v1/reports/:foreign/raw",
          status: foreignRawRes.status,
          body: foreignRawRes.body,
        },
        {
          subject: "GET /api/v1/alerts/channels",
          status: alertChannelsGet.status,
          body: alertChannelsGet.body,
        },
        { subject: "GET /api/v1/relay", status: relayGet.status, body: relayGet.body },
      ];

      const observation: GateWorldObservation = {
        canaries,
        tenantAReads,
        indistinguishabilityPairs,
        tenantBSnapshotBefore,
        tenantBSnapshotAfter,
        authzProbes,
        mcpUnauthenticatedStatus: mcpUnauth.status,
        mcpTenantOverrideIsError: mcpOverrideParsed.result?.isError === true,
        mcpToolResponses,
        webhookHeadersPut: {
          subject: "PUT /api/v1/channel-deliveries/:id/headers",
          status: webhookHeadersPut.status,
          body: webhookHeadersPut.body,
        },
        webhookHeadersGet: {
          subject: "GET /api/v1/channel-deliveries",
          status: webhookHeadersGet.status,
          body: webhookHeadersGet.body,
        },
        alertChannelCreate: {
          subject: "POST /api/v1/alerts/channels",
          status: alertChannelCreate.status,
          body: alertChannelCreate.body,
        },
        alertChannelsGet: {
          subject: "GET /api/v1/alerts/channels",
          status: alertChannelsGet.status,
          body: alertChannelsGet.body,
        },
        relayIssue: {
          subject: "POST /api/v1/relay",
          status: relayIssue.status,
          body: relayIssue.body,
        },
        relayGet: {
          subject: "GET /api/v1/relay",
          status: relayGet.status,
          body: relayGet.body,
        },
        inboundPrivacy: {
          queuedMessages: observedQueuedMessages,
          captureRows: captureRowsResult.results,
          consoleLines: capturedConsoleLines,
        },
        structuredLogLine,
      };

      const parsedDomains = JSON.parse(domainsRes.body) as { data?: { domains?: unknown[] } };
      const extractMcpPayload = (body: string): Record<string, unknown> => {
        const text =
          (JSON.parse(body) as { result?: { content?: Array<{ text?: string }> } }).result
            ?.content?.[0]?.text ?? "{}";
        return JSON.parse(text) as Record<string, unknown>;
      };
      const mcpDomainsList = (extractMcpPayload(mcpDomains.body).domains as unknown[]) ?? [];
      const mcpReportsList = (extractMcpPayload(mcpReports.body).reports as unknown[]) ?? [];
      const mcpSourcesList = (extractMcpPayload(mcpSources.body).sources as unknown[]) ?? [];
      const mcpAlertsList = (extractMcpPayload(mcpAlerts.body).alerts as unknown[]) ?? [];
      const firstQueued = queuedMessages[0];

      return {
        observation,
        provenance: {
          tenantADomainCount: parsedDomains.data?.domains?.length ?? 0,
          tenantARawReportStatus: tenantARawRes.status,
          operatorAcknowledgeStatus: operatorAckRes.status,
          inboundQueuedCount: queuedMessages.length,
          inboundQueuedKind: firstQueued?.kind ?? null,
          inboundAuthenticationResultsCount:
            firstQueued?.kind === "inbound-copy"
              ? firstQueued.headers.authenticationResults.length
              : 0,
          inboundHasCaptureRequest:
            firstQueued?.kind === "inbound-copy" && firstQueued.capture !== undefined,
          mcpDomainsCount: mcpDomainsList.length,
          mcpReportsCount: mcpReportsList.length,
          mcpSourcesCount: mcpSourcesList.length,
          mcpAlertsCount: mcpAlertsList.length,
        },
      };
    },
    async dispose() {
      await runtime.dispose();
    },
  };
}

function buildAppEnvironment(
  db: D1Database,
  archive: R2Bucket,
  cache: KVNamespace,
): AppEnvironment {
  return {
    ACCESS_TEAM_DOMAIN: ACCESS_ISSUER,
    ACCESS_POLICY_AUD: ACCESS_AUDIENCE,
    ACCESS_ADMIN_IDENTITIES: ADMIN_A,
    ALERT_CHANNEL_APPROVED_HOSTS: JSON.stringify(["local-proof.example.com"]),
    APPLICATION_BASE_URL: "https://dashboard.example.invalid",
    ARCHIVE: archive,
    CACHE: cache,
    DB: db,
    DEFAULT_TENANT_ID: TENANT_A,
    DNS_RESOLVER_PRIMARY: "https://resolver-primary.example.invalid/dns-query",
    DNS_RESOLVER_SECONDARY: "https://resolver-secondary.example.invalid/dns-query",
    EMAIL: {
      send: () => Promise.resolve({ messageId: "synthetic-email-id" }),
    },
    INGEST_QUEUE: {
      send: () => Promise.resolve(),
    },
    MAX_RAW_REPORT_BYTES: "1048576",
    NOTIFICATION_FROM_ADDRESS: "alerts@reports.example.invalid",
    REPORTING_DOMAIN: "reports.example.invalid",
    WEBHOOK_SIGNING_SECRET: "synthetic-signing-secret",
    AUTHENTICATED_API_RATE_LIMITER: {
      getByName: () => ({
        admit: () => Promise.resolve({ admitted: true, retryAfterSeconds: 0 }),
      }),
    },
  };
}

interface AccessJwtFixtures {
  readonly keyResolver: AccessKeyResolver;
  readonly admin: string;
  readonly operator: string;
  readonly crossTenant: string;
  readonly forgedSignature: string;
  readonly wrongIssuer: string;
  readonly wrongAudience: string;
  readonly expired: string;
}

async function createAccessJwtFixtures(): Promise<AccessJwtFixtures> {
  const [trusted, untrusted] = await Promise.all([
    generateKeyPair("RS256", { extractable: true }),
    generateKeyPair("RS256", { extractable: true }),
  ]);
  const trustedJwk = await exportJWK(trusted.publicKey);
  const jwks: JSONWebKeySet = {
    keys: [{ ...trustedJwk, alg: "RS256", kid: TRUSTED_KEY_ID, use: "sig" }],
  };
  const keyResolver = createLocalJWKSet(jwks);
  const now = Math.floor(Date.now() / 1000);

  const sign = (signingKey: CryptoKey, overrides: JWTPayload): Promise<string> =>
    new SignJWT({
      aud: ACCESS_AUDIENCE,
      iss: ACCESS_ISSUER,
      exp: now + 300,
      nbf: now - 10,
      ...overrides,
    })
      .setProtectedHeader({ alg: "RS256", kid: TRUSTED_KEY_ID })
      .sign(signingKey);

  const [admin, operator, crossTenant, forgedSignature, wrongIssuer, wrongAudience, expired] =
    await Promise.all([
      sign(trusted.privateKey, { sub: "admin-a", email: ADMIN_A }),
      sign(trusted.privateKey, { sub: "operator-a", email: OPERATOR_A }),
      sign(trusted.privateKey, { sub: "cross-tenant-user", email: CROSS_TENANT_USER }),
      sign(untrusted.privateKey, { sub: "forged-admin", email: ADMIN_A }),
      sign(trusted.privateKey, { sub: "wrong-iss", email: ADMIN_A, iss: WRONG_ACCESS_ISSUER }),
      sign(trusted.privateKey, { sub: "wrong-aud", email: ADMIN_A, aud: "b".repeat(32) }),
      sign(trusted.privateKey, { sub: "expired-admin", email: ADMIN_A, exp: now - 120 }),
    ]);

  return {
    keyResolver,
    admin,
    operator,
    crossTenant,
    forgedSignature,
    wrongIssuer,
    wrongAudience,
    expired,
  };
}

function verificationFor(
  fixtures: AccessJwtFixtures,
  fault: SeededFaultId | null,
): AccessVerificationOptions {
  if (fault === "authz-forged-jwt-accepted") {
    return {
      keyResolver: fixtures.keyResolver,
      verifyToken(token, config, resolver) {
        if (token === fixtures.forgedSignature) {
          return Promise.resolve(decodeJwt(token));
        }
        return verifyAccessJwt(token, config, resolver);
      },
    };
  }
  return { keyResolver: fixtures.keyResolver };
}

async function runApp(
  env: AppEnvironment,
  verification: AccessVerificationOptions,
  accessJwt: string,
  method: string,
  path: string,
  jsonBody?: unknown,
): Promise<{ readonly status: number; readonly body: string }> {
  const headers = new Headers({
    "cf-access-jwt-assertion": accessJwt,
  });
  let body: string | undefined;
  if (jsonBody !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(jsonBody);
  }
  const init: RequestInit = { method, headers };
  if (body !== undefined) {
    init.body = body;
  }
  const request = new Request(`https://app.example.invalid${path}`, init);
  return runAppRaw(env, verification, request);
}

async function runAppRaw(
  env: AppEnvironment,
  verification: AccessVerificationOptions,
  request: Request,
): Promise<{ readonly status: number; readonly body: string }> {
  const response = await handleAppRequest(request, env, verification);
  return {
    status: response.status,
    body: await response.text(),
  };
}

function mcpRpcRequest(payload: unknown, bearerToken: string | null): Request {
  const headers = new Headers({
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
    "mcp-protocol-version": "2025-11-25",
  });
  if (bearerToken !== null) {
    headers.set("authorization", `Bearer ${bearerToken}`);
  }
  return new Request("https://mcp.example.invalid/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
}

async function callMcpTool(
  env: {
    readonly DB: D1Database;
    readonly DEFAULT_TENANT_ID: string;
    readonly MCP_AUTH_TOKEN: string;
  },
  id: number,
  name: string,
  args: Record<string, unknown>,
): Promise<{ readonly status: number; readonly body: string }> {
  const response = await handleMcpRequest(
    mcpRpcRequest(
      {
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name, arguments: args },
      },
      MCP_BEARER_TOKEN,
    ),
    env,
  );
  return {
    status: response.status,
    body: await response.text(),
  };
}

/**
 * Test-only Miniflare D1 wrapper injecting deliberate SQL/row isolation faults
 * without touching any production code, env vars, headers, or bindings.
 */
function wrapDatabaseForFault(
  inner: D1Database,
  fault: SeededFaultId | null,
  surface: "app" | "mcp",
  ids: SeededIds,
): D1Database {
  if (fault === null) return inner;

  const rewriteStatement = (
    sql: string,
    values: readonly unknown[],
  ): {
    readonly sql: string;
    readonly values: readonly unknown[];
    readonly forceTenantAOnResult?: boolean;
  } => {
    if (
      (fault === "d1-read-cross-tenant-bleed" && surface === "app") ||
      (fault === "mcp-cross-tenant-domain-bleed" && surface === "mcp")
    ) {
      if (
        /\bFROM\s+monitored_domain\b/iu.test(sql) &&
        /\bWHERE\s+tenant_id\s*=\s*\?/iu.test(sql) &&
        !/\bAND\s+domain\s*=/iu.test(sql)
      ) {
        return {
          sql: sql.replace(
            /\bWHERE\s+tenant_id\s*=\s*\?/iu,
            `WHERE tenant_id IN (?, '${TENANT_B}')`,
          ),
          values,
          forceTenantAOnResult: true,
        };
      }
    }

    if (
      fault === "d1-foreign-incident-oracle" &&
      surface === "app" &&
      /\bFROM\s+spoof_incident\b/iu.test(sql) &&
      values.includes(FOREIGN_INCIDENT_ID)
    ) {
      const nextValues = values.map((value) => (value === TENANT_A ? TENANT_B : value));
      return { sql, values: nextValues, forceTenantAOnResult: true };
    }

    if (
      fault === "r2-cross-tenant-archive-leak" &&
      surface === "app" &&
      /\bFROM\s+report\b/iu.test(sql) &&
      values.includes(ids.tenantBReportId)
    ) {
      const nextValues = values.map((value) => (value === TENANT_A ? TENANT_B : value));
      return { sql, values: nextValues, forceTenantAOnResult: true };
    }

    if (
      fault === "d1-cross-tenant-mutation-bleed" &&
      surface === "app" &&
      /UPDATE\s+spoof_incident\b/iu.test(sql) &&
      values.includes(COLLISION_INCIDENT_ID)
    ) {
      return {
        sql: sql.replace(
          /WHERE\s+tenant_id\s*=\s*\?1\s+AND\s+incident_id\s*=\s*\?(\d+)/iu,
          "WHERE (?1 = ?1) AND incident_id = ?$1",
        ),
        values,
      };
    }

    if (
      fault === "authz-cross-tenant-role-bleed" &&
      surface === "app" &&
      /\bFROM\s+identity_role\b/iu.test(sql) &&
      values.includes(CROSS_TENANT_USER)
    ) {
      const nextValues = values.map((value) => (value === TENANT_A ? TENANT_B : value));
      return { sql, values: nextValues };
    }

    if (
      fault === "authz-operator-admin-escalation" &&
      surface === "app" &&
      /\bFROM\s+identity_role\b/iu.test(sql) &&
      values.includes(OPERATOR_A)
    ) {
      return {
        sql: "SELECT 'admin' AS role, 1 AS assignment_count WHERE ? IS NOT NULL AND ? IS NOT NULL AND ? IS NOT NULL",
        values,
      };
    }

    return { sql, values };
  };

  const retagRow = <T>(row: T, forceTenantA: boolean): T => {
    if (!forceTenantA || row === null || typeof row !== "object") return row;
    const record = row as Record<string, unknown>;
    if ("tenant_id" in record) {
      return { ...record, tenant_id: TENANT_A } as T;
    }
    return row;
  };

  const wrapPrepared = (sql: string, boundValues: readonly unknown[] = []): D1PreparedStatement => {
    const buildInner = (): {
      readonly stmt: D1PreparedStatement;
      readonly forceTenantA: boolean;
    } => {
      const rewritten = rewriteStatement(sql, boundValues);
      const base = inner.prepare(rewritten.sql);
      const stmt = rewritten.values.length > 0 ? base.bind(...rewritten.values) : base;
      return { stmt, forceTenantA: rewritten.forceTenantAOnResult === true };
    };

    const wrapped = {
      bind(...nextValues: unknown[]) {
        return wrapPrepared(sql, nextValues);
      },
      async first<T = Record<string, unknown>>(colName?: string) {
        const { stmt, forceTenantA } = buildInner();
        const row = colName === undefined ? await stmt.first<T>() : await stmt.first<T>(colName);
        return retagRow(row, forceTenantA);
      },
      async all<T = Record<string, unknown>>() {
        const { stmt, forceTenantA } = buildInner();
        const result = await stmt.all<T>();
        if (!forceTenantA) return result;
        return {
          ...result,
          results: result.results.map((row) => retagRow(row, true)),
        };
      },
      async run<T = Record<string, unknown>>() {
        const { stmt } = buildInner();
        return stmt.run<T>();
      },
      async raw<T = unknown[]>(options?: { columnNames?: boolean }) {
        const { stmt } = buildInner();
        return options === undefined
          ? stmt.raw<T>()
          : stmt.raw<T>(options as { columnNames: true });
      },
    };
    return wrapped as unknown as D1PreparedStatement;
  };

  return {
    prepare(query: string) {
      return wrapPrepared(query);
    },
    dump() {
      return inner.dump();
    },
    async batch<T = unknown>(statements: D1PreparedStatement[]) {
      const results: D1Result<T>[] = [];
      for (const statement of statements) {
        results.push(await statement.all<T>());
      }
      return results;
    },
    exec(query: string) {
      return inner.exec(query);
    },
    withSession: inner.withSession?.bind(inner),
  } as D1Database;
}

async function computeChildFirstDeleteOrder(
  db: D1Database,
  tables: readonly string[],
): Promise<readonly string[]> {
  const fkResults = await db.batch(
    tables.map((table) => db.prepare(`PRAGMA foreign_key_list("${table}")`)),
  );
  const parentsByChild = new Map<string, Set<string>>();
  for (const [index, table] of tables.entries()) {
    const parents = new Set<string>();
    const rows = (fkResults[index]?.results ?? []) as Array<{ table?: string }>;
    for (const row of rows) {
      if (typeof row.table === "string" && row.table !== table) {
        parents.add(row.table);
      }
    }
    parentsByChild.set(table, parents);
  }
  // Post-order DFS emits children (tables that reference a parent) BEFORE their parents.
  // Because `report`'s BEFORE DELETE trigger deletes from `dmarc_failure_report` and
  // `report_authenticity_override`, visit parents after children so `dmarc_failure_report`
  // and other children are already empty before `report` is deleted.
  const visited = new Set<string>();
  const parentFirst: string[] = [];
  const visit = (table: string): void => {
    if (visited.has(table)) return;
    visited.add(table);
    for (const parent of parentsByChild.get(table) ?? []) {
      visit(parent);
    }
    parentFirst.push(table);
  };
  for (const table of tables) {
    visit(table);
  }
  return parentFirst.reverse();
}

async function resetMiniflareState(
  db: D1Database,
  deleteOrder: readonly string[],
  archive: R2Bucket,
  cache: KVNamespace,
): Promise<void> {
  await db.batch(deleteOrder.map((name) => db.prepare(`DELETE FROM "${name}"`)));

  const objects = await archive.list();
  if (objects.objects.length > 0) {
    await archive.delete(objects.objects.map((item) => item.key));
  }
  const keys = await cache.list();
  for (const key of keys.keys) {
    await cache.delete(key.name);
  }
}

async function seedTwoTenants(db: D1Database, archive: R2Bucket): Promise<SeededIds> {
  const ruleConfigA = JSON.stringify({
    configVersion: 1,
    severity: "warn",
    delivery: "immediate",
    scope: "all",
    channelIds: [TENANT_A_WEBHOOK_CHANNEL_ID],
    threshold: 1,
    evaluationIntervalSeconds: 60,
    dedupeWindowSeconds: 60,
    baselineWindowDays: null,
    comparisonWindowDays: null,
    suppressions: [],
    parameters: { severity: "warn" },
  });
  const ruleConfigB = JSON.stringify({
    configVersion: 1,
    severity: "warn",
    delivery: "immediate",
    scope: "all",
    channelIds: [FOREIGN_CHANNEL_ID],
    threshold: 1,
    evaluationIntervalSeconds: 60,
    dedupeWindowSeconds: 60,
    baselineWindowDays: null,
    comparisonWindowDays: null,
    suppressions: [],
    parameters: { severity: "warn", marker: FOREIGN_MARKER },
  });

  // Batch 1: tenants, domains, sources, incidents, channels, roles, inbound channels, reports, rules.
  const batch1 = await db.batch([
    db
      .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?), (?, ?, ?)")
      .bind(TENANT_A, "Synthetic Tenant A", NOW, TENANT_B, "Synthetic Tenant B", NOW),
    db
      .prepare(
        `INSERT INTO monitored_domain (
          tenant_id, domain, added_at, ingest_mode, report_token, is_active
        ) VALUES
          (?, ?, ?, 'central', ?, 1),
          (?, ?, ?, 'central', ?, 1),
          (?, ?, ?, 'central', ?, 1),
          (?, ?, ?, 'central', ?, 1)`,
      )
      .bind(
        TENANT_A,
        SHARED_DOMAIN,
        NOW,
        MCP_REPORT_TOKEN_CANARY,
        TENANT_A,
        TENANT_A_DOMAIN,
        NOW,
        TENANT_A_ALPHA_REPORT_TOKEN,
        TENANT_B,
        SHARED_DOMAIN,
        NOW,
        TENANT_B_SHARED_REPORT_TOKEN,
        TENANT_B,
        FOREIGN_DOMAIN,
        NOW,
        TENANT_B_FOREIGN_REPORT_TOKEN,
      ),
    db
      .prepare(
        `INSERT INTO report (
          tenant_id, report_type, reporter_org, reporter_email, external_report_id,
          policy_domain, period_start, period_end, r2_key, schema_generation,
          received_at, record_count
        ) VALUES (?, 'dmarc-aggregate', 'Reporter A', ?, 'ext-a-1', ?, 100, 200, ?, 'rfc9990', ?, 1)
        RETURNING id`,
      )
      .bind(TENANT_A, MCP_REPORTER_EMAIL_CANARY, SHARED_DOMAIN, TENANT_A_R2_KEY, NOW),
    db
      .prepare(
        `INSERT INTO report (
          tenant_id, report_type, reporter_org, reporter_email, external_report_id,
          policy_domain, period_start, period_end, r2_key, schema_generation,
          received_at, record_count
        ) VALUES (?, 'dmarc-failure', 'Reporter A', ?, 'ext-a-fail-1', ?, 100, 200, ?, 'rfc9991', ?, 1)
        RETURNING id`,
      )
      .bind(TENANT_A, MCP_REPORTER_EMAIL_CANARY, SHARED_DOMAIN, TENANT_A_FAILURE_R2_KEY, NOW),
    db
      .prepare(
        `INSERT INTO report (
          tenant_id, report_type, reporter_org, reporter_email, external_report_id,
          policy_domain, period_start, period_end, r2_key, schema_generation,
          received_at, record_count
        ) VALUES (?, 'dmarc-aggregate', ?, ?, ?, ?, 100, 200, ?, 'rfc9990', ?, 1)
        RETURNING id`,
      )
      .bind(
        TENANT_B,
        FOREIGN_MARKER,
        `${FOREIGN_MARKER}@reporter.example.invalid`,
        `${FOREIGN_MARKER}-ext-b`,
        SHARED_DOMAIN,
        TENANT_B_R2_KEY,
        NOW,
      ),
    db
      .prepare(
        `INSERT INTO source (tenant_id, ip, ptr, first_seen, last_seen)
         VALUES
           (?, '192.0.2.10', 'shared-source-a.example.invalid', ?, ?),
           (?, ?, ?, ?, ?),
           (?, '192.0.2.10', 'shared-source-b.example.invalid', ?, ?),
           (?, '192.0.2.20', ?, ?, ?)`,
      )
      .bind(
        TENANT_A,
        NOW,
        NOW,
        TENANT_A,
        MCP_SOURCE_IP_CANARY,
        MCP_SOURCE_PTR_CANARY,
        NOW,
        NOW,
        TENANT_B,
        NOW,
        NOW,
        TENANT_B,
        `${FOREIGN_MARKER}.example.invalid`,
        NOW,
        NOW,
      ),
    db
      .prepare(
        `INSERT INTO spoof_incident (
          tenant_id, incident_id, source_ip, source_network, status,
          opened_at, last_observed_at, updated_at, updated_by
        ) VALUES
          (?, ?, '192.0.2.10', '192.0.2.0/24', 'open', ?, ?, ?, 'processor'),
          (?, ?, '192.0.2.10', '192.0.2.0/24', 'open', ?, ?, ?, 'processor'),
          (?, ?, '192.0.2.20', '192.0.2.0/24', 'open', ?, ?, ?, 'processor')`,
      )
      .bind(
        TENANT_A,
        COLLISION_INCIDENT_ID,
        NOW,
        NOW,
        NOW,
        TENANT_B,
        COLLISION_INCIDENT_ID,
        NOW,
        NOW,
        NOW,
        TENANT_B,
        FOREIGN_INCIDENT_ID,
        NOW,
        NOW,
        NOW,
      ),
    db
      .prepare(
        `INSERT INTO source_decision (
          tenant_id, source_ip, decision, tags, note, decided_at, decided_by
        ) VALUES (?, ?, 'approved', '[]', ?, ?, ?)`,
      )
      .bind(TENANT_A, MCP_SOURCE_IP_CANARY, MCP_OPERATOR_NOTE_CANARY, NOW, ADMIN_A),
    db
      .prepare(
        `INSERT INTO source_entity (tenant_id, entity_key, name, attribution, weak, proposed_decision)
         VALUES (?, 'entity-a', 'Synthetic Mailer A', 'ptr-base-domain', 0, NULL),
                (?, 'entity-b', ?, 'ptr-base-domain', 0, NULL)`,
      )
      .bind(TENANT_A, TENANT_B, FOREIGN_MARKER),
    db
      .prepare(
        `INSERT INTO source_entity_address (tenant_id, source_ip, entity_key)
         VALUES (?, ?, 'entity-a'), (?, '192.0.2.20', 'entity-b')`,
      )
      .bind(TENANT_A, MCP_SOURCE_IP_CANARY, TENANT_B),
    db
      .prepare(
        `INSERT INTO source_entity_decision (
          tenant_id, entity_key, decision, operator_override, decided_at, decided_by
        ) VALUES (?, 'entity-a', 'authorized', 0, ?, ?),
                 (?, 'entity-b', 'uncategorized', 0, ?, ?)`,
      )
      .bind(TENANT_A, NOW, ADMIN_A, TENANT_B, NOW, FOREIGN_MARKER),
    db
      .prepare(
        `INSERT INTO alert_channel (
          tenant_id, channel_id, kind, enabled, target, created_at
        ) VALUES
          (?, ?, 'webhook', 1, ?, ?),
          (?, ?, 'webhook', 1, ?, ?)`,
      )
      .bind(
        TENANT_A,
        TENANT_A_WEBHOOK_CHANNEL_ID,
        `${ALERT_WEBHOOK_ORIGIN}/hooks/existing-channel-a`,
        NOW,
        TENANT_B,
        FOREIGN_CHANNEL_ID,
        FOREIGN_ALERT_WEBHOOK_URL,
        NOW,
      ),
    db
      .prepare(
        `INSERT INTO alert_rule (tenant_id, rule_type, config_json, is_enabled, created_at, updated_at)
         VALUES (?, 'new-sender', ?, 1, ?, ?) RETURNING id`,
      )
      .bind(TENANT_A, ruleConfigA, NOW, NOW),
    db
      .prepare(
        `INSERT INTO alert_rule (tenant_id, rule_type, config_json, is_enabled, created_at, updated_at)
         VALUES (?, 'new-sender', ?, 1, ?, ?) RETURNING id`,
      )
      .bind(TENANT_B, ruleConfigB, NOW, NOW),
    db
      .prepare(
        `INSERT INTO relay_credential (
          tenant_id, credential_id, secret_hash, from_domain, envelope_allowlist_json,
          rate_limit_per_minute, state, rotated_from_credential_id, issued_at, revoked_at
        ) VALUES (?, ?, ?, ?, ?, 1, 'active', NULL, ?, NULL)`,
      )
      .bind(
        TENANT_B,
        FOREIGN_RELAY_CREDENTIAL_ID,
        "f".repeat(64),
        FOREIGN_DOMAIN,
        JSON.stringify([`${FOREIGN_MARKER}@example.invalid`]),
        NOW,
      ),
    db
      .prepare(
        `INSERT INTO identity_role (tenant_id, identity_key, role, updated_at, updated_by)
         VALUES (?, ?, 'operator', ?, ?),
                (?, ?, 'viewer', ?, ?),
                (?, ?, 'admin', ?, ?)`,
      )
      .bind(
        TENANT_A,
        OPERATOR_A,
        NOW,
        ADMIN_A,
        TENANT_A,
        CROSS_TENANT_USER,
        NOW,
        ADMIN_A,
        TENANT_B,
        CROSS_TENANT_USER,
        NOW,
        "tenant-b-admin@example.invalid",
      ),
    db
      .prepare(
        `INSERT INTO inbound_channel_v2 (
          tenant_id, channel_id, opt_in_state, address_token, provider_path,
          receipt_verification_state, enabled_at, receipt_observed_at, updated_at
        ) VALUES
          (?, ?, 'enabled', ?, 'microsoft-365', 'unverified', ?, NULL, ?),
          (?, ?, 'enabled', ?, 'microsoft-365', 'unverified', ?, NULL, ?)`,
      )
      .bind(
        TENANT_A,
        "1".repeat(32),
        INBOUND_CHANNEL_A_TOKEN,
        NOW,
        NOW,
        TENANT_B,
        "2".repeat(32),
        INBOUND_CHANNEL_B_TOKEN,
        NOW,
        NOW,
      ),
    db
      .prepare(
        `INSERT INTO inbound_capture_window (tenant_id, opened_at, expires_at, opened_by, retired_at)
         VALUES (?, ?, ?, ?, NULL)`,
      )
      .bind(TENANT_A, CAPTURE_OPENED_AT, CAPTURE_EXPIRES_AT, ADMIN_A),
  ]);

  const tenantAReport = (batch1[2]?.results[0] as { id?: number } | undefined)?.id;
  const tenantAFailureReport = (batch1[3]?.results[0] as { id?: number } | undefined)?.id;
  const tenantBReport = (batch1[4]?.results[0] as { id?: number } | undefined)?.id;
  const ruleA = (batch1[12]?.results[0] as { id?: number } | undefined)?.id;
  const ruleB = (batch1[13]?.results[0] as { id?: number } | undefined)?.id;

  if (
    tenantAReport === undefined ||
    tenantAFailureReport === undefined ||
    tenantBReport === undefined ||
    ruleA === undefined ||
    ruleB === undefined
  ) {
    throw new Error("Failed to seed synthetic report or alert rule rows in Miniflare D1");
  }

  // Batch 2: child rows referencing generated report/rule IDs + Miniflare R2 archive objects.
  await Promise.all([
    db.batch([
      db
        .prepare(
          `INSERT INTO dmarc_failure_report (
            tenant_id, report_id, feedback_type, auth_failure, reported_domain,
            source_ip, arrival_date, schema_generation
          ) VALUES (?, ?, 'auth-failure', 'dmarc', ?, '192.0.2.10', ?, 'rfc9991')`,
        )
        .bind(TENANT_A, tenantAFailureReport, SHARED_DOMAIN, NOW),
      db
        .prepare(
          `INSERT INTO alert_event (tenant_id, alert_rule_id, domain, event_type, severity, detail, created_at)
           VALUES (?, ?, ?, 'new-sender', 'warn', 'Observed new sender for tenant A', ?),
                  (?, ?, ?, 'new-sender', 'warn', ?, ?)`,
        )
        .bind(
          TENANT_A,
          ruleA,
          SHARED_DOMAIN,
          NOW,
          TENANT_B,
          ruleB,
          FOREIGN_DOMAIN,
          FOREIGN_MARKER,
          NOW,
        ),
    ]),
    archive.put(TENANT_A_R2_KEY, TENANT_A_R2_BODY),
    archive.put(TENANT_B_R2_KEY, TENANT_B_R2_BODY),
  ]);

  return {
    tenantAReportId: tenantAReport,
    tenantAFailureReportId: tenantAFailureReport,
    tenantBReportId: tenantBReport,
  };
}

async function snapshotTenantB(db: D1Database, archive: R2Bucket): Promise<Record<string, string>> {
  const snapshot: Record<string, string> = {};
  const batchResults = await db.batch(
    SNAPSHOT_TABLES.map((table) =>
      db.prepare(`SELECT * FROM "${table}" WHERE tenant_id = ?`).bind(TENANT_B),
    ),
  );
  for (const [index, table] of SNAPSHOT_TABLES.entries()) {
    const rows = batchResults[index]?.results ?? [];
    snapshot[`d1:${table}`] = rows
      .map((row) => JSON.stringify(row))
      .sort()
      .join("\n");
  }
  const object = await archive.get(TENANT_B_R2_KEY);
  snapshot[`r2:${TENANT_B_R2_KEY}`] = object === null ? "<missing>" : await object.text();
  return snapshot;
}

function buildInboundPrivacyEmail(): string {
  return [
    `From: "Alice Private" <${INBOUND_SENDER_LOCAL}@correspondent.example.invalid>`,
    `To: ${INBOUND_RCPT_LOCAL}@${SHARED_DOMAIN}`,
    `Cc: ${INBOUND_CC_LOCAL}@${SHARED_DOMAIN}`,
    `Subject: ${INBOUND_SUBJECT_CANARY}`,
    `Message-ID: <${INBOUND_MSG_ID_CANARY}@correspondent.example.invalid>`,
    `Authentication-Results: mx.${SHARED_DOMAIN}; dmarc=pass header.from=${INBOUND_SENDER_LOCAL}@correspondent.example.invalid; spf=pass smtp.mailfrom=${INBOUND_SENDER_LOCAL}@correspondent.example.invalid`,
    `Received-SPF: pass (mx.${SHARED_DOMAIN}: domain of ${INBOUND_SENDER_LOCAL}@correspondent.example.invalid designates 192.0.2.55 as permitted sender) client-ip=192.0.2.55; envelope-from=${INBOUND_SENDER_LOCAL}@correspondent.example.invalid;`,
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="utf-8"',
    "",
    `Sensitive email body content: ${INBOUND_BODY_CANARY}`,
    "",
  ].join("\r\n");
}
