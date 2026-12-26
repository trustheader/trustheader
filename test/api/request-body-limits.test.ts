import { describe, expect, it, vi } from "vitest";

import { type AlertApiDependencies, handleAlertsRequest } from "../../src/api/alerts";
import type { ApiHandlerDependencies } from "../../src/api/contract";
import { type DomainHandlerDependencies, handleDomainsRequest } from "../../src/api/domains";
import { handle as channelDeliveries } from "../../src/api/modules/channel-deliveries";
import { handle as hostedBimi } from "../../src/api/modules/hosted-bimi";
import { handle as hostedSpf } from "../../src/api/modules/hosted-spf";
import { handle as inboundCapture } from "../../src/api/modules/inbound-capture";
import { handle as inboundSetup } from "../../src/api/modules/inbound-setup";
import { handle as incidents } from "../../src/api/modules/incidents";
import { handle as managedRecords } from "../../src/api/modules/managed-records";
import { handle as initialMtaSts } from "../../src/api/modules/mta-sts-initial";
import { handle as pendingChanges } from "../../src/api/modules/pending-changes";
import { handle as probe } from "../../src/api/modules/probe";
import { handle as proofDns } from "../../src/api/modules/proof-dns";
import { handle as relay } from "../../src/api/modules/relay";
import { handle as roles } from "../../src/api/modules/roles";
import { handle as sourceEntities } from "../../src/api/modules/source-entities";
import { handle as spamCheck } from "../../src/api/modules/spam-check";
import {
  handleReportAuthenticityRequest,
  type ReportAuthenticityDependencies,
} from "../../src/api/report-authenticity";
import {
  handleReportImportRequest,
  type ReportImportDependencies,
} from "../../src/api/report-import";
import { handleAssessmentCollection } from "../../src/api/routes";
import {
  handleScheduledExportsRequest,
  type ScheduledExportsApiDependencies,
} from "../../src/api/scheduled-exports";
import {
  handleSourceDecisionRequest,
  type SourceDecisionDependencies,
} from "../../src/api/source-decisions";
import {
  handleSyntheticTriageControlRequest,
  type SyntheticTriageControlHandlerDependencies,
} from "../../src/api/synthetic-triage-control";
import {
  handleTemplateTriggerRequest,
  type TemplateTriggerDependencies,
} from "../../src/api/template-trigger";
import { attachAccessAuthorization } from "../../src/security/roles";

type Handler = (request: Request, context: ApiHandlerDependencies) => Promise<Response | null>;

const IMPORT_LIMIT_BYTES = 1_024;

const routes: readonly {
  readonly name: string;
  readonly method: "POST" | "PUT";
  readonly path: string;
  readonly limitBytes: number;
  readonly handle: Handler;
}[] = [
  {
    name: "hosted SPF",
    method: "PUT",
    path: "/api/v1/domains/example.invalid/hosted-spf",
    limitBytes: 64 * 1_024,
    handle: hostedSpf,
  },
  {
    name: "proof DNS",
    method: "POST",
    path: "/api/v1/proof-dns/scratch",
    limitBytes: 4_608,
    handle: proofDns,
  },
  {
    name: "relay",
    method: "POST",
    path: "/api/v1/relay",
    limitBytes: 256 * 1_024,
    handle: relay,
  },
  {
    name: "initial MTA-STS",
    method: "PUT",
    path: "/api/v1/domains/example.invalid/mta-sts",
    limitBytes: 512,
    handle: initialMtaSts,
  },
  {
    name: "roles",
    method: "PUT",
    path: "/api/v1/roles/automation-client",
    limitBytes: 1_024,
    handle: roles,
  },
  {
    name: "inbound capture",
    method: "POST",
    path: "/api/v1/inbound/capture-window",
    limitBytes: 1_024,
    handle: inboundCapture,
  },
  {
    name: "spam check",
    method: "POST",
    path: "/api/v1/spam-check",
    limitBytes: 10 * 1_024 * 1_024,
    handle: spamCheck,
  },
  {
    name: "report import",
    method: "POST",
    path: "/api/v1/reports/import?policyDomain=example.invalid",
    limitBytes: IMPORT_LIMIT_BYTES,
    handle: (request, context) =>
      handleReportImportRequest(request, context as unknown as ReportImportDependencies),
  },
];

const DOMAIN = [63, 63, 63, 61].map((length) => "a".repeat(length)).join(".");
const KIB = 1_024;

/** JSON with every letter of every string sent as a six-byte escape, the longest form of a value. */
function escapedJson(value: unknown): string {
  return JSON.stringify(value).replace(
    /"([^"\\]*)"/gu,
    (_match, text: string) =>
      `"${[...text].map((letter) => `\\u${letter.charCodeAt(0).toString(16).padStart(4, "0")}`).join("")}"`,
  );
}

function domains(count: number): string[] {
  return Array.from({ length: count }, (_, index) => {
    const label = String(index).padStart(4, "0");
    return `${label}${DOMAIN.slice(label.length)}`;
  });
}

const alerts: Handler = (request, context) =>
  handleAlertsRequest(request, context as unknown as AlertApiDependencies);
const monitoredDomains: Handler = (request, context) =>
  handleDomainsRequest(request, {
    ...context,
    domains: { find: async () => null },
  } as unknown as DomainHandlerDependencies);
const scheduledExports: Handler = (request, context) =>
  handleScheduledExportsRequest(request, context as unknown as ScheduledExportsApiDependencies);
const sourceDecisions: Handler = (request, context) =>
  handleSourceDecisionRequest(request, context as unknown as SourceDecisionDependencies);

const SCHEDULE = {
  scope: { kind: "policy-domain", policyDomain: DOMAIN },
  cadence: { unit: "month", interval: 12, dayOfMonth: 1, atUtc: "06:00" },
  anchorAt: "2026-01-01T06:00:00.000Z",
  enabled: true,
  emailChannelId: "c".repeat(64),
};

/** Each `largest` is the longest request the route's own field rules allow, or a generous one. */
const jsonRoutes: readonly {
  readonly name: string;
  readonly method: "PATCH" | "POST" | "PUT";
  readonly path: string;
  readonly limitBytes: number;
  readonly largest: string;
  readonly handle: Handler;
}[] = [
  {
    name: "alert rule",
    method: "PATCH",
    path: "/api/v1/alerts/rules/1",
    limitBytes: 512 * KIB,
    largest: JSON.stringify({ scope: domains(1_000), channelIds: ["c".repeat(64)] }),
    handle: alerts,
  },
  {
    name: "alert channel",
    method: "POST",
    path: "/api/v1/alerts/channels",
    limitBytes: 16 * KIB,
    largest: escapedJson({
      channelId: "c".repeat(64),
      kind: "webhook",
      target: "https://hooks.example.com/".padEnd(2_048, "a"),
    }),
    handle: alerts,
  },
  {
    name: "alert delivery channel update",
    method: "PATCH",
    path: "/api/v1/alerts/channels/primary",
    limitBytes: 48 * KIB,
    largest: escapedJson({
      enabled: true,
      target: "https://hooks.example.com/".padEnd(2_048, "a"),
      headers: Array.from({ length: 4 }, (_, index) => ({
        name: `x-test-${index}`,
        value: "a".repeat(1_015),
      })),
    }),
    handle: alerts,
  },
  {
    name: "alert template trigger",
    method: "POST",
    path: "/api/v1/alerts/template-trigger",
    limitBytes: KIB,
    largest: escapedJson({ template: "compliance-regression" }),
    handle: (request, context) =>
      handleTemplateTriggerRequest(request, context as unknown as TemplateTriggerDependencies),
  },
  {
    name: "add domain",
    method: "POST",
    path: "/api/v1/domains",
    limitBytes: 2 * KIB,
    largest: escapedJson({ domain: DOMAIN, ingestMode: "per-zone" }),
    handle: monitoredDomains,
  },
  {
    name: "change domain",
    method: "PATCH",
    path: "/api/v1/domains/example.invalid",
    limitBytes: KIB,
    largest: escapedJson({
      ingestMode: "per-zone",
      isActive: false,
      preview: false,
      acknowledgeAddressChange: false,
      intentionallyNonSending: false,
    }),
    handle: monitoredDomains,
  },
  {
    name: "report authenticity",
    method: "PUT",
    path: "/api/v1/reports/1/authenticity-override",
    limitBytes: 8 * KIB,
    largest: escapedJson({ decision: "include", reason: "r".repeat(1_000) }),
    handle: (request, context) =>
      handleReportAuthenticityRequest(
        request,
        context as unknown as ReportAuthenticityDependencies,
      ),
  },
  {
    name: "report reprocess",
    method: "POST",
    path: "/api/v1/reports/reprocess",
    limitBytes: KIB,
    largest: escapedJson({ reportId: Number.MAX_SAFE_INTEGER }),
    handle: (request, context) =>
      handleReportImportRequest(request, context as unknown as ReportImportDependencies),
  },
  {
    name: "synthetic control",
    method: "POST",
    path: "/api/v1/reports/synthetic-control/resolve",
    limitBytes: KIB,
    largest: escapedJson({
      objectKey: "raw/dmarc-aggregate/2026-08-25/01J00000000000000000000000.json",
    }),
    handle: (request, context) =>
      handleSyntheticTriageControlRequest(
        request,
        context as unknown as SyntheticTriageControlHandlerDependencies,
      ),
  },
  {
    name: "assessment",
    method: "POST",
    path: "/api/v1/assessments",
    limitBytes: 2 * KIB,
    largest: escapedJson({ policyDomain: DOMAIN }),
    handle: handleAssessmentCollection,
  },
  {
    name: "add export schedule",
    method: "POST",
    path: "/api/v1/scheduled-exports",
    limitBytes: 4 * KIB,
    largest: escapedJson({ ...SCHEDULE, outputFormat: "json" }),
    handle: scheduledExports,
  },
  {
    name: "change export schedule",
    method: "PATCH",
    path: "/api/v1/scheduled-exports/schedule-a",
    limitBytes: 4 * KIB,
    largest: escapedJson(SCHEDULE),
    handle: scheduledExports,
  },
  {
    name: "source decision",
    method: "PATCH",
    path: "/api/v1/sources/192.0.2.1",
    limitBytes: 64 * KIB,
    largest: escapedJson({
      decision: "authorized",
      note: "n".repeat(1_000),
      tags: domains(16).map((domain) => domain.slice(0, 200)),
      mutedUntil: "2026-08-25T00:00:00.000Z",
      forwardingVerdict: "confirmed",
    }),
    handle: sourceDecisions,
  },
  {
    name: "bulk source decision",
    method: "POST",
    path: "/api/v1/sources/decisions",
    limitBytes: 64 * KIB,
    largest: escapedJson({
      decision: "authorized",
      sourceIps: Array.from(
        { length: 100 },
        (_, index) => `2001:0db8:0000:0000:0000:0000:0000:${String(index).padStart(4, "0")}`,
      ),
      tags: domains(16).map((domain) => domain.slice(0, 200)),
      mutedUntil: "2026-08-25T00:00:00.000Z",
    }),
    handle: sourceDecisions,
  },
  {
    name: "sender onboarding",
    method: "PATCH",
    path: "/api/v1/sources/192.0.2.1/onboarding",
    limitBytes: 2 * KIB,
    largest: escapedJson({ kind: "authorized", spfInclude: DOMAIN }),
    handle: sourceDecisions,
  },
  {
    name: "webhook headers",
    method: "PUT",
    path: "/api/v1/channel-deliveries/channel-a/headers",
    limitBytes: 32 * KIB,
    largest: escapedJson({
      headers: Array.from({ length: 8 }, (_, index) => ({
        name: `x-${String(index)}`.padEnd(64, "a"),
        value: "v".repeat(447),
      })),
    }),
    handle: channelDeliveries,
  },
  {
    name: "enable inbound channel",
    method: "POST",
    path: "/api/v1/inbound/setup",
    limitBytes: 64 * KIB,
    largest: escapedJson({ providerPath: "google-workspace", channelId: "a".repeat(32) }),
    handle: inboundSetup,
  },
  {
    name: "inbound receiving route",
    method: "PATCH",
    path: "/api/v1/inbound/setup",
    limitBytes: 64 * KIB,
    largest: escapedJson({
      channelId: "a".repeat(32),
      receivingDomain: DOMAIN,
      expectedMailboxDomains: domains(16),
      approvedGatewayDomains: domains(16),
    }),
    handle: inboundSetup,
  },
  {
    name: "change incident",
    method: "PATCH",
    path: "/api/v1/incidents/incident-a",
    limitBytes: 64 * KIB,
    largest: escapedJson({
      status: "investigating",
      note: "n".repeat(4_000),
      resolution: "r".repeat(4_000),
    }),
    handle: incidents,
  },
  {
    name: "resolve incident",
    method: "POST",
    path: "/api/v1/incidents/incident-a/resolve",
    limitBytes: 64 * KIB,
    largest: escapedJson({ note: "n".repeat(4_000), resolution: "r".repeat(4_000) }),
    handle: incidents,
  },
  {
    name: "managed record restore",
    method: "POST",
    path: "/api/v1/managed-records/record-a/restore?policyDomain=example.invalid",
    limitBytes: 128 * KIB,
    largest: JSON.stringify({
      confirm: true,
      expectedCurrentValues: ['"'.repeat(65_000)],
      operationId: "01J00000000000000000000000",
    }),
    handle: managedRecords,
  },
  {
    name: "pending change detection",
    method: "POST",
    path: "/api/v1/pending-changes/detect",
    limitBytes: 2 * KIB,
    largest: escapedJson({ policyDomain: DOMAIN }),
    handle: pendingChanges,
  },
  {
    name: "probe",
    method: "POST",
    path: "/api/v1/domains/example.invalid/probe",
    limitBytes: KIB,
    largest: escapedJson({ action: "revoke" }),
    handle: probe,
  },
  {
    name: "source entity decision",
    method: "PATCH",
    path: "/api/v1/source-entities/entity-a",
    limitBytes: KIB,
    largest: escapedJson({ decision: "uncategorized" }),
    handle: sourceEntities,
  },
  {
    name: "bulk source entity decision",
    method: "POST",
    path: "/api/v1/source-entities/decisions",
    limitBytes: 192 * KIB,
    largest: escapedJson({
      decision: "uncategorized",
      entityKeys: Array.from({ length: 100 }, (_, index) => String(index).padEnd(300, "k")),
    }),
    handle: sourceEntities,
  },
];

describe("API request body limits", () => {
  it.each(jsonRoutes)(
    "$name answers 413 and stops an upload that passes its limit",
    async ({ handle, limitBytes, method, path }) => {
      const cancel = vi.fn();
      // The last chunk is never due, so only a reader that ignores the limit ends the stream.
      const chunks = [limitBytes, 1, 1].map((length) => new Uint8Array(length).fill(0x20));
      const request = upload(
        method,
        path,
        { "content-length": "2" },
        {
          pull(controller) {
            const chunk = chunks.shift();
            if (chunk === undefined) controller.close();
            else controller.enqueue(chunk);
          },
          cancel,
        },
      );

      const response = await handle(request, dependencies());

      expect(response?.status).toBe(413);
      await expect(response?.json()).resolves.toMatchObject({ error: { code: "invalid-request" } });
      expect(cancel).toHaveBeenCalledOnce();
      expect(request.body?.locked).toBe(false);
    },
  );

  it.each(jsonRoutes)(
    "$name answers 413 to a declared length over its limit without reading",
    async ({ handle, largest, limitBytes, method, path }) => {
      const cancel = vi.fn();
      const request = upload(
        method,
        path,
        { "content-length": String(limitBytes + 1) },
        {
          start(controller) {
            controller.enqueue(new TextEncoder().encode(largest));
          },
          pull(controller) {
            controller.close();
          },
          cancel,
        },
      );

      const response = await handle(request, dependencies());

      expect(response?.status).toBe(413);
      expect(cancel).toHaveBeenCalledOnce();
    },
  );

  it.each(jsonRoutes)(
    "$name accepts its largest request, up to exactly the limit",
    async ({ handle, largest, limitBytes, method, path }) => {
      const request = upload(
        method,
        path,
        { "transfer-encoding": "chunked" },
        {
          start(controller) {
            controller.enqueue(new TextEncoder().encode(largest.padEnd(limitBytes)));
            controller.close();
          },
        },
      );

      const response = await handle(request, dependencies());

      // The stub services fail later on, so any other answer means the body was accepted.
      expect([400, 413]).not.toContain(response?.status);
    },
  );

  it.each(["logo", "certificate"])(
    "hosted BIMI %s keeps its answer to an oversized upload",
    async (kind) => {
      const limitBytes = kind === "logo" ? 32 * KIB : 256 * KIB;
      const cancel = vi.fn();
      const request = upload(
        "PUT",
        `/api/v1/domains/example.invalid/hosted-bimi/${kind}`,
        { "content-type": bimiContentType(kind) },
        {
          start(controller) {
            controller.enqueue(new Uint8Array(limitBytes + 1));
          },
          cancel,
        },
      );

      const response = await hostedBimi(request, dependencies());

      expect(response?.status).toBe(400);
      await expect(response?.json()).resolves.toMatchObject({
        error: {
          code: "invalid-request",
          message: `Asset exceeds the ${String(limitBytes)} byte limit.`,
        },
      });
      expect(cancel).toHaveBeenCalledOnce();
    },
  );

  it.each(["logo", "certificate"])(
    "hosted BIMI %s answers a broken upload as an invalid request",
    async (kind) => {
      const request = upload(
        "PUT",
        `/api/v1/domains/example.invalid/hosted-bimi/${kind}`,
        { "content-type": bimiContentType(kind) },
        brokenUpload(),
      );

      const response = await hostedBimi(request, dependencies());

      await expectInvalidRequest(response);
      expect(request.body?.locked).toBe(false);
    },
  );

  it.each(routes)(
    "$name stops an upload that passes its limit after declaring a small length",
    async ({ handle, limitBytes, method, path }) => {
      const cancel = vi.fn();
      // The stream stays open, so an answer also proves the rest was not waited for.
      const request = upload(
        method,
        path,
        { "content-length": "2" },
        {
          start(controller) {
            controller.enqueue(new Uint8Array(limitBytes));
            controller.enqueue(new Uint8Array(1));
          },
          cancel,
        },
      );

      const response = await handle(request, dependencies());

      await expectInvalidRequest(response);
      expect(cancel).toHaveBeenCalledOnce();
      expect(request.body?.locked).toBe(false);
    },
  );

  it.each([...routes, ...jsonRoutes])(
    "$name answers a broken upload as an invalid request",
    async ({ handle, method, path }) => {
      const request = upload(method, path, { "transfer-encoding": "chunked" }, brokenUpload());

      const response = await handle(request, dependencies());

      await expectInvalidRequest(response);
      expect(request.body?.locked).toBe(false);
    },
  );
});

async function expectInvalidRequest(response: Response | null): Promise<void> {
  expect(response?.status).toBe(400);
  await expect(response?.json()).resolves.toMatchObject({ error: { code: "invalid-request" } });
}

function bimiContentType(kind: string): string {
  return kind === "logo" ? "image/svg+xml" : "application/pem-certificate-chain";
}

function brokenUpload(): UnderlyingSource<Uint8Array> {
  return {
    start(controller) {
      controller.enqueue(new TextEncoder().encode("{"));
    },
    pull(controller) {
      controller.error(new Error("synthetic connection loss"));
    },
  };
}

function upload(
  method: string,
  path: string,
  framing: Record<string, string>,
  source: UnderlyingSource<Uint8Array>,
): Request {
  return new Request(`https://dashboard.example.invalid${path}`, {
    method,
    headers: {
      "cf-access-jwt-assertion": "verified-by-test-double",
      "content-type": "application/json",
      ...framing,
    },
    body: new ReadableStream(source),
    duplex: "half",
  } as RequestInit);
}

function dependencies(): ApiHandlerDependencies {
  const identityKey = "admin@example.invalid";
  return {
    accessEnvironment: {
      ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
      ACCESS_POLICY_AUD: "a".repeat(32),
    },
    accessVerification: {
      verifyToken: async () =>
        attachAccessAuthorization(
          { email: identityKey },
          { identityKey, role: "admin", source: "identity-role", bootstrapOpen: false },
        ),
    },
    tenantId: "tenant-a",
    maxRawBytes: IMPORT_LIMIT_BYTES,
    // Each route only checks that its service is present before it reads the body.
    hostedSpf: {},
    proofDns: {},
    relayCredentials: {},
    initialMtaSts: {},
    roles: {},
    captureWindow: {},
    domains: { find: async () => ({ tenant_id: "tenant-a", is_active: 1 }) },
    snapshots: {},
    reportingDomain: "reports.example.invalid",
    alerts: {},
    overrides: {},
    reports: {},
    triageControls: {},
    coordinator: {},
    exports: {},
    sourceSurfaces: {},
    channelDeliveries: {},
    inboundChannel: {},
    incidents: {},
    managedRecords: {},
    pendingChanges: {},
    probes: {},
    hostedBimiAssets: {},
    hostedBimiRepository: { find: async () => ({ logoKey: null, certificateKey: null }) },
  } as unknown as ApiHandlerDependencies;
}
