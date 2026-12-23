import { describe, expect, it } from "vitest";

import { API_V1_ROUTES, routeApiV1Request } from "../../src/api/routes";
import { attachAccessAuthorization } from "../../src/security/roles";
import type { AccessRole } from "../../src/security/roles";

// Who may use each route that changes something. Adding such a route means naming it here: the
// router lets an operator use any changing route that nothing else reserves for an admin.
const ACCESS: Readonly<Record<string, "operator" | "admin">> = {
  "POST /api/v1/inbound/capture-window": "operator",
  "POST /api/v1/inbound/capture-disposition": "operator",
  "POST /api/v1/inbound/setup": "operator",
  "PATCH /api/v1/inbound/setup": "operator",
  "POST /api/v1/domains/:domain/lookalikes/:id/dismiss": "operator",
  "PUT /api/v1/domains/:domain/hosted-spf": "operator",
  "DELETE /api/v1/domains/:domain/hosted-spf": "operator",
  "PUT /api/v1/domains/:domain/mta-sts": "operator",
  "POST /api/v1/relay": "admin",
  "POST /api/v1/domains/:domain/probe": "operator",
  "PUT /api/v1/roles/:identityKey": "admin",
  "DELETE /api/v1/roles/:identityKey": "admin",
  "PATCH /api/v1/source-entities/:entityKey": "operator",
  "POST /api/v1/source-entities/decisions": "operator",
  "POST /api/v1/lockdown/verify": "operator",
  "PUT /api/v1/domains/:domain/hosted-bimi/logo": "operator",
  "PUT /api/v1/domains/:domain/hosted-bimi/certificate": "operator",
  "POST /api/v1/managed-records/:recordKey/restore": "operator",
  "PATCH /api/v1/incidents/:incidentId": "operator",
  "POST /api/v1/incidents/:incidentId/acknowledge": "operator",
  "POST /api/v1/incidents/:incidentId/resolve": "operator",
  "PUT /api/v1/channel-deliveries/:channelId/headers": "operator",
  "POST /api/v1/spam-check": "operator",
  "POST /api/v1/pending-changes/detect": "operator",
  "POST /api/v1/pending-changes/:changeId/approve": "operator",
  "POST /api/v1/pending-changes/:changeId/decline": "operator",
  "POST /api/v1/proof-dns/scratch": "admin",
  "POST /api/v1/proof-dns/teardown": "admin",
  "POST /api/v1/proof-dns/hosted-spf-fixture-teardown": "admin",
  "PUT /api/v1/reports/:reportId/authenticity-override": "operator",
  "DELETE /api/v1/reports/:reportId/authenticity-override": "operator",
  "DELETE /api/v1/failure-reports": "admin",
  "DELETE /api/v1/failure-reports/:reportId": "admin",
  "POST /api/v1/reports/import": "operator",
  "POST /api/v1/reports/reprocess": "operator",
  "POST /api/v1/receipts/:receiptId/authenticity-refresh": "operator",
  "POST /api/v1/reports/synthetic-control/resolve": "operator",
  "POST /api/v1/assessments": "operator",
  "POST /api/v1/scheduled-exports": "operator",
  "PATCH /api/v1/scheduled-exports/:scheduleId": "operator",
  "DELETE /api/v1/scheduled-exports/:scheduleId": "operator",
  "PATCH /api/v1/sources/:sourceIp/onboarding": "operator",
  "PATCH /api/v1/sources/:sourceIp": "operator",
  "POST /api/v1/sources/decisions": "operator",
  "POST /api/v1/domains": "operator",
  "PATCH /api/v1/domains/:domain": "operator",
  "DELETE /api/v1/domains/:domain": "operator",
  "POST /api/v1/domains/:domain/verify": "operator",
  "POST /api/v1/domains/:domain/provider-dns": "operator",
  "POST /api/v1/domains/:domain/hosted-mta-sts": "operator",
  "PATCH /api/v1/alerts/rules/:ruleId": "operator",
  "POST /api/v1/alerts/channels": "operator",
  "DELETE /api/v1/alerts/channels/:channelId": "operator",
  "POST /api/v1/alerts/channels/:channelId/test": "operator",
  "POST /api/v1/alerts/template-trigger": "operator",
  "POST /api/v1/diagnostics/counters/rebuild": "admin",
};

const changingRoutes = API_V1_ROUTES.filter((route) => route.method !== "GET");

describe("who may use each changing API route", () => {
  it("names every changing route, and no route that does not exist", () => {
    expect(changingRoutes.map((route) => `${route.method} ${route.path}`).sort()).toEqual(
      Object.keys(ACCESS).sort(),
    );
  });

  it.each(Object.entries(ACCESS))("%s is for %s", async (key, access) => {
    expect(await refused(key, "viewer")).toBe(true);
    expect(await refused(key, "operator")).toBe(access === "admin");
    expect(await refused(key, "admin")).toBe(false);
  });
});

/** Sends the request through the router; only the role decides whether the answer is 403. */
async function refused(key: string, role: AccessRole): Promise<boolean> {
  const [method = "", path = ""] = key.split(" ");
  const url = `https://dashboard.example.invalid${path
    .replace(":domain", "example.invalid")
    .replace(":sourceIp", "192.0.2.1")
    .replace(/:\w+/gu, "1")}`;
  const identity = attachAccessAuthorization(
    { email: "person@example.invalid" },
    { identityKey: "person@example.invalid", role, source: "identity-role", bootstrapOpen: false },
  );
  const response = await routeApiV1Request(
    new Request(url, { method, headers: { "cf-access-jwt-assertion": "verified-by-test-double" } }),
    {
      accessEnvironment: {
        ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
        ACCESS_POLICY_AUD: "a".repeat(32),
        // Present so that no handler gives up on configuration before it has checked the role.
        DB: {} as never,
        DEFAULT_TENANT_ID: "tenant-a",
      },
      accessVerification: { verifyToken: () => Promise.resolve(identity) },
      tenantId: "tenant-a",
      reports: {} as never,
    },
  );
  return response.status === 403;
}
