import { describe, expect, it, vi } from "vitest";

import { handle } from "../../src/api/modules/subdomains";
import type { SubdomainObservationRepository } from "../../src/features/subdomains/repository";
import type { Resolver } from "../../src/shared/resolver";
import type { ApiHandlerDependencies } from "../../src/api/contract";
import type { MonitoredDomainStore } from "../../src/data/domains";
import type { MonitoredDomainRow } from "../../src/shared/types";

const accessEnvironment = {
  ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
  ACCESS_POLICY_AUD: "a".repeat(32),
};

describe("subdomain inventory API module", () => {
  it("reports tenant-scoped monitoring alongside report, CT and DNS evidence", async () => {
    const listObserved = vi.fn<SubdomainObservationRepository["listObserved"]>(() =>
      Promise.resolve([
        {
          subdomain: "mail.example.invalid",
          provenance: "report" as const,
          firstObservedAt: "2026-08-23T10:00:00.000Z",
          lastObservedAt: "2026-08-23T10:00:00.000Z",
        },
        {
          subdomain: "mail.example.invalid",
          provenance: "certificate-transparency" as const,
          firstObservedAt: "2026-08-24T10:00:00.000Z",
          lastObservedAt: "2026-08-24T10:00:00.000Z",
        },
        {
          subdomain: "unused.example.invalid",
          provenance: "certificate-transparency" as const,
          firstObservedAt: "2026-08-24T11:00:00.000Z",
          lastObservedAt: "2026-08-24T11:00:00.000Z",
        },
      ]).then((observations) => ({ observations, truncated: false })),
    );
    const resolver = mappedResolver({
      "_dmarc.example.invalid": ["v=DMARC1; p=reject; psd=n"],
    });

    const response = await handle(
      request("/api/v1/subdomains?policyDomain=EXAMPLE.INVALID"),
      dependencies({
        subdomains: { listObserved },
        subdomainResolver: resolver,
        domains: domainStore([
          monitoredDomain("tenant-a", "mail.example.invalid", 0),
          monitoredDomain("tenant-b", "unused.example.invalid", 1),
        ]),
      }),
    );

    expect(response?.status).toBe(200);
    await expect(response?.json()).resolves.toMatchObject({
      status: "ok",
      data: {
        policyDomain: "example.invalid",
        certificateTransparencyCoverage: "persisted-observations-only",
        inventoryTruncated: false,
        inventory: [
          {
            subdomain: "mail.example.invalid",
            monitored: true,
            provenance: ["report", "certificate-transparency"],
            coverage: {
              status: "ancestor-policy",
              policyDomain: "example.invalid",
            },
          },
          {
            subdomain: "unused.example.invalid",
            monitored: false,
            provenance: ["certificate-transparency"],
            coverage: {
              status: "ancestor-policy",
              policyDomain: "example.invalid",
            },
          },
        ],
      },
    });
    expect(listObserved).toHaveBeenCalledWith("tenant-a", "example.invalid");
    expect(resolver.query).toHaveBeenCalledWith("_dmarc.mail.example.invalid", "TXT");
    expect(resolver.query).toHaveBeenCalledWith("_dmarc.unused.example.invalid", "TXT");
  });

  it("keeps an inconclusive DNS walk distinct from uncovered policy", async () => {
    const response = await handle(
      request("/api/v1/subdomains?policyDomain=example.invalid"),
      dependencies({
        subdomains: {
          listObserved: () =>
            Promise.resolve({
              truncated: false,
              observations: [
                {
                  subdomain: "mail.example.invalid",
                  provenance: "report",
                  firstObservedAt: "2026-08-24T10:00:00.000Z",
                  lastObservedAt: "2026-08-24T10:00:00.000Z",
                },
              ],
            }),
        },
        subdomainResolver: {
          query: () => Promise.reject(new Error("resolver unavailable")),
        },
      }),
    );

    await expect(response?.json()).resolves.toMatchObject({
      data: {
        inventory: [
          {
            subdomain: "mail.example.invalid",
            coverage: { status: "unverified", policyDomain: null },
          },
        ],
      },
    });
  });

  it("rejects malformed input before reading observations", async () => {
    const listObserved = vi.fn<SubdomainObservationRepository["listObserved"]>(() =>
      Promise.resolve({ observations: [], truncated: false }),
    );
    const context = dependencies({
      subdomains: { listObserved },
      subdomainResolver: mappedResolver({}),
    });

    for (const path of [
      "/api/v1/subdomains",
      "/api/v1/subdomains?policyDomain=example.invalid&policyDomain=other.invalid",
      "/api/v1/subdomains?policyDomain=example.invalid&unexpected=true",
      "/api/v1/subdomains?policyDomain=not a domain",
    ]) {
      expect((await handle(request(path), context))?.status).toBe(400);
    }
    expect(listObserved).not.toHaveBeenCalled();
  });

  it("returns standard method and configuration errors and ignores another path", async () => {
    const configuration = await handle(
      request("/api/v1/subdomains?policyDomain=example.invalid"),
      dependencies(),
    );
    const method = await handle(
      request("/api/v1/subdomains?policyDomain=example.invalid", "POST"),
      dependencies(),
    );

    expect(configuration?.status).toBe(500);
    expect(method?.status).toBe(405);
    expect(method?.headers.get("allow")).toBe("GET");
    await expect(
      handle(request("/api/v1/subdomains-extra?policyDomain=example.invalid"), dependencies()),
    ).resolves.toBeNull();
  });
});

function request(path: string, method = "GET"): Request {
  return new Request(`https://dashboard.example.invalid${path}`, {
    method,
    headers: { "cf-access-jwt-assertion": "synthetic-access-token" },
  });
}

function dependencies(overrides: Partial<ApiHandlerDependencies> = {}): ApiHandlerDependencies {
  return {
    accessEnvironment,
    accessVerification: {
      verifyToken: vi.fn(() => Promise.resolve({ sub: "operator" })),
    },
    tenantId: "tenant-a",
    domains: domainStore([]),
    reports: {
      listReports: () => Promise.resolve([]),
      findReport: () => Promise.resolve(null),
    },
    ...overrides,
  } as ApiHandlerDependencies;
}

function monitoredDomain(tenant: string, domain: string, active: 0 | 1): MonitoredDomainRow {
  return {
    tenant_id: tenant,
    domain,
    added_at: "2026-08-23T10:00:00.000Z",
    report_expectation_started_at: "2026-08-23T10:00:00.000Z",
    ingest_mode: "central",
    report_token: "synthetic-token",
    is_active: active,
  };
}

function domainStore(rows: readonly MonitoredDomainRow[]): MonitoredDomainStore {
  async function unexpected(): Promise<never> {
    throw new Error("Unexpected monitored domain operation");
  }
  return {
    find: async (tenant, domain) =>
      rows.find((row) => row.tenant_id === tenant && row.domain === domain) ?? null,
    list: unexpected,
    insert: unexpected,
    update: unexpected,
    remove: unexpected,
    retainedCounts: unexpected,
  };
}

function mappedResolver(records: Readonly<Record<string, readonly string[]>>): Resolver {
  return {
    query: vi.fn((name, _type) =>
      Promise.resolve({
        transport: "json" as const,
        resolver: "primary" as const,
        message: {
          Status: 0,
          Answer: (records[name] ?? []).map((data) => ({
            name,
            type: 16,
            TTL: 300,
            data,
          })),
        },
      }),
    ),
  };
}
