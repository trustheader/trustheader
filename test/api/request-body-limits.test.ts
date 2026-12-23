import { describe, expect, it, vi } from "vitest";

import type { ApiHandlerDependencies } from "../../src/api/contract";
import { handle as hostedSpf } from "../../src/api/modules/hosted-spf";
import { handle as inboundCapture } from "../../src/api/modules/inbound-capture";
import { handle as initialMtaSts } from "../../src/api/modules/mta-sts-initial";
import { handle as proofDns } from "../../src/api/modules/proof-dns";
import { handle as relay } from "../../src/api/modules/relay";
import { handle as roles } from "../../src/api/modules/roles";
import { handle as spamCheck } from "../../src/api/modules/spam-check";
import {
  handleReportImportRequest,
  type ReportImportDependencies,
} from "../../src/api/report-import";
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

describe("API request body limits", () => {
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

  it.each(routes)(
    "$name answers a broken upload as an invalid request",
    async ({ handle, method, path }) => {
      const request = upload(
        method,
        path,
        { "transfer-encoding": "chunked" },
        {
          start(controller) {
            controller.enqueue(new TextEncoder().encode("{"));
          },
          pull(controller) {
            controller.error(new Error("synthetic connection loss"));
          },
        },
      );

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
  } as unknown as ApiHandlerDependencies;
}
