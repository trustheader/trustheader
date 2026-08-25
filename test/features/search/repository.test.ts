import { describe, expect, it } from "vitest";
import type { TenantDatabase, TenantStatement } from "../../../src/data/tenant";
import {
  createD1SearchRepository,
  ipMatchesSearch,
  SEARCH_RESULT_LIMIT,
} from "../../../src/features/search/repository";

describe("global search repository", () => {
  it("projects all five groups to owning surfaces without private report fields", async () => {
    const repository = createD1SearchRepository(
      database([
        [{ tenant_id: "tenant-a", domain: "mail.example.invalid" }],
        [{ tenant_id: "tenant-a", ip: "192.0.2.17" }],
        [{ tenant_id: "tenant-a", selector: "selector-2026", policy_domain: "example.invalid" }],
        [
          {
            tenant_id: "tenant-a",
            reporter_org: "Example Receiver",
            policy_domain: "example.invalid",
          },
        ],
        [{ tenant_id: "tenant-a", id: 42, policy_domain: "example.invalid" }],
      ]),
    );

    const result = await repository.search("tenant-a", "example");

    expect(result.groups.map((group) => [group.kind, group.results[0]?.href])).toEqual([
      ["domains", "/domains/mail.example.invalid"],
      ["sources", "/sources/192.0.2.17"],
      ["selectors", "/domains/example.invalid/dkim-keys"],
      ["reporters", "/reports?policyDomain=example.invalid&reporter=Example%20Receiver"],
      ["reports", "/reports?policyDomain=example.invalid"],
    ]);
    expect(JSON.stringify(result)).not.toMatch(
      /reporter_email|r2_key|external_report_id|evidence/iu,
    );
  });

  it("bounds each group and reports possible truncation", async () => {
    const domains = Array.from({ length: SEARCH_RESULT_LIMIT + 1 }, (_, index) => ({
      tenant_id: "tenant-a",
      domain: `domain-${index}.invalid`,
    }));
    const repository = createD1SearchRepository(database([domains, [], [], [], []]));

    const result = await repository.search("tenant-a", "domain");

    expect(result.groups[0]?.results).toHaveLength(SEARCH_RESULT_LIMIT);
    expect(result.truncated).toBe(true);
  });

  it("supports IPv4 and IPv6 address and CIDR matching", () => {
    expect(ipMatchesSearch("192.0.2.9", "192.0.2.0/24")).toBe(true);
    expect(ipMatchesSearch("192.0.3.9", "192.0.2.0/24")).toBe(false);
    expect(ipMatchesSearch("2001:db8::a", "2001:db8::/32")).toBe(true);
    expect(ipMatchesSearch("2001:db9::a", "2001:db8::/32")).toBe(false);
    expect(ipMatchesSearch("2001:0db8:0:0:0:0:0:a", "2001:db8::a")).toBe(true);
  });

  it("rejects a foreign tenant row", async () => {
    const repository = createD1SearchRepository(
      database([[{ tenant_id: "tenant-b", domain: "foreign.invalid" }], [], [], [], []]),
    );

    await expect(repository.search("tenant-a", "foreign")).rejects.toThrow("foreign tenant");
  });
});

function database(resultSets: unknown[][]): TenantDatabase {
  let call = 0;
  return {
    prepare: () => {
      const result = resultSets[call++] ?? [];
      const statement: TenantStatement = {
        bind: () => statement,
        first: async () => result[0] ?? null,
        all: async () => ({ results: result }),
        run: async () => ({}),
      };
      return statement;
    },
  };
}
