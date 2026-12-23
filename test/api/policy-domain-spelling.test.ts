import { describe, expect, it, vi } from "vitest";

import { handleDataExport } from "../../src/api/export";
import { handle as handleDkimKeys } from "../../src/api/modules/dkim-keys";
import { handle as handleCorrespondents } from "../../src/api/modules/inbound-correspondents";
import { handle as handleTlsPolicy } from "../../src/api/modules/tls-policy-effectiveness";
import { routeApiV1Request } from "../../src/api/routes";
import { validateExportScope } from "../../src/features/exports/cadence";
import { inboundAddressFor } from "../../src/features/inbound/channel";
import { executeMcpTool } from "../../src/mcp/tools";

const CANONICAL = "example.invalid";

/** Asks one surface about a domain and returns the name that reached the code behind it. */
type Surface = (domain: string) => Promise<unknown>;

const surfaces: readonly (readonly [string, Surface])[] = [
  [
    "report list",
    async (domain) => {
      const listReports = vi.fn(() => Promise.resolve([]));
      const response = await routeApiV1Request(
        request(`/api/v1/reports?policyDomain=${encodeURIComponent(domain)}`),
        dependencies({ reports: { listReports, findReport: () => Promise.resolve(null) } }),
      );
      expect(response.status).toBe(200);
      return lastArgument(listReports, "policyDomain");
    },
  ],
  [
    "data export",
    async (domain) => {
      const streamExportRows = vi.fn(() => Promise.resolve(noRows()));
      const response = await handleDataExport(
        request(
          `/api/v1/export?resource=reports&format=csv&policyDomain=${encodeURIComponent(domain)}`,
        ),
        dependencies({ exports: { streamExportRows } }),
      );
      expect(response.status).toBe(200);
      return lastArgument(streamExportRows, "policyDomain");
    },
  ],
  [
    "DKIM keys",
    async (domain) => {
      const list = vi.fn(() => Promise.resolve([]));
      const response = await handleDkimKeys(
        request(`/api/v1/dkim-keys?policyDomain=${encodeURIComponent(domain)}`),
        dependencies({ dkimKeys: { list } }),
      );
      expect(response?.status).toBe(200);
      return lastArgument(list);
    },
  ],
  [
    "TLS policy effectiveness",
    async (domain) => {
      const get = vi.fn(() => Promise.resolve({}));
      const response = await handleTlsPolicy(
        request(`/api/v1/tls-policy-effectiveness?policyDomain=${encodeURIComponent(domain)}`),
        dependencies({ tlsPolicyEffectiveness: { get } }),
      );
      expect(response?.status).toBe(200);
      return lastArgument(get);
    },
  ],
  [
    "inbound correspondent",
    async (domain) => {
      const all = vi.fn(() => Promise.resolve([]));
      const response = await handleCorrespondents(
        request(`/api/v1/inbound/correspondents/${encodeURIComponent(domain)}`),
        dependencies({ sourceSurfaces: { all } }),
      );
      // The store is empty, so a name that was understood is reported as not found.
      expect(response?.status).toBe(404);
      const [, correspondent] = lastArgument(all, "params") as readonly unknown[];
      return correspondent;
    },
  ],
  [
    "MCP domain posture",
    async (domain) => {
      const getDomainPosture = vi.fn(() => Promise.resolve(null));
      const result = await executeMcpTool(
        { name: "get_domain_posture", arguments: { policyDomain: domain } } as never,
        "tenant-a",
        { getDomainPosture } as never,
      );
      expect(result).not.toHaveProperty("error");
      return lastArgument(getDomainPosture);
    },
  ],
  [
    "scheduled export scope",
    async (domain) => {
      const scope = validateExportScope({ kind: "policy-domain", policyDomain: domain });
      return "policyDomain" in scope ? scope.policyDomain : null;
    },
  ],
  [
    "inbound receiving address",
    async (domain) => inboundAddressFor("a".repeat(48), domain).split("@")[1],
  ],
];

describe.each(surfaces)("policy domain given to the %s", (_name, ask) => {
  it.each([
    ["the plain name", "example.invalid"],
    ["the full DNS form with a last dot", "example.invalid."],
    ["capitals and a last dot", "Example.INVALID."],
    ["spaces around the name", " example.invalid "],
  ])("understands %s as the same domain", async (_spelling, domain) => {
    await expect(ask(domain)).resolves.toBe(CANONICAL);
  });

  it.each(["example.invalid..", "-example.invalid", "example_a.invalid", ".", ""])(
    "refuses %j",
    async (domain) => {
      await expect(ask(domain)).rejects.toThrow();
    },
  );
});

function request(path: string): Request {
  return new Request(`https://dashboard.example.invalid${path}`, {
    headers: { "cf-access-jwt-assertion": "synthetic-access-token" },
  });
}

function dependencies(overrides: object): never {
  return {
    accessEnvironment: {
      ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
      ACCESS_POLICY_AUD: "a".repeat(32),
      ACCESS_ADMIN_IDENTITIES: "user@example.invalid",
    },
    accessVerification: {
      verifyToken: () => Promise.resolve({ sub: "user-1", email: "user@example.invalid" }),
    },
    tenantId: "tenant-a",
    ...overrides,
  } as never;
}

/** The last argument of the only call, or one field of it. */
function lastArgument(store: { readonly mock: { readonly calls: unknown[][] } }, field?: string) {
  expect(store.mock.calls).toHaveLength(1);
  const argument = store.mock.calls[0]?.at(-1);
  return field === undefined ? argument : (argument as Record<string, unknown>)[field];
}

async function* noRows(): AsyncGenerator<never> {}
