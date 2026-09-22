import { describe, expect, it, vi } from "vitest";

import { loadDelegationExitBundle } from "../../src/workers/app";

const publishedPolicy = {
  id: 1,
  tenant_id: "tenant-a",
  domain: "example.invalid",
  policy_id: "policy1",
  mode: "enforce",
  mx_patterns: '["mx.example.invalid"]',
  max_age: 86400,
  body: "version: STSv1",
  created_at: "2026-08-25T00:00:00Z",
  published_at: "2026-08-25T00:01:00Z",
};

const completeHostedPair = {
  tenant_id: "tenant-a",
  domain: "example.invalid",
  logo_key: "hosted-bimi/tenant-a/example.invalid/logo.svg",
  certificate_key: "hosted-bimi/tenant-a/example.invalid/certificate.pem",
  logo_sha256: "logo-digest",
  certificate_sha256: "certificate-digest",
};

interface HostedRow {
  readonly tenant_id: string;
  readonly domain: string;
  readonly logo_key: string | null;
  readonly certificate_key: string | null;
  readonly logo_sha256: string | null;
  readonly certificate_sha256: string | null;
}

describe("app hosted BIMI delegation-exit composition", () => {
  it("exports a complete tenant-owned pair as a direct record and retained URLs", async () => {
    const database = delegationDatabase(publishedPolicy, [completeHostedPair]);

    const bundle = await loadDelegationExitBundle(
      database,
      "https://public.example.invalid",
      "tenant-a",
      "example.invalid",
      records(),
    );

    expect(bundle?.directRecords).toContainEqual({
      kind: "bimi",
      name: "default._bimi.example.invalid",
      type: "TXT",
      value:
        "v=BIMI1; l=https://public.example.invalid/bimi/example.invalid/logo.svg; a=https://public.example.invalid/bimi/example.invalid/certificate.pem",
    });
    expect(bundle?.retainedData.hostedBimi).toEqual({
      record:
        "v=BIMI1; l=https://public.example.invalid/bimi/example.invalid/logo.svg; a=https://public.example.invalid/bimi/example.invalid/certificate.pem",
      logoUrl: "https://public.example.invalid/bimi/example.invalid/logo.svg",
      certificateUrl: "https://public.example.invalid/bimi/example.invalid/certificate.pem",
    });
  });

  it.each([
    ["missing logo", { ...completeHostedPair, logo_key: null }],
    ["missing certificate", { ...completeHostedPair, certificate_key: null }],
  ])("omits an incomplete pair: %s", async (_case, hosted) => {
    const bundle = await loadDelegationExitBundle(
      delegationDatabase(publishedPolicy, [hosted]),
      "https://public.example.invalid",
      "tenant-a",
      "example.invalid",
      records(),
    );

    expect(bundle?.directRecords.some((record) => record.kind === "bimi")).toBe(false);
    expect(bundle?.retainedData.hostedBimi).toBeUndefined();
  });

  it("does not export another tenant's pair", async () => {
    const bundle = await loadDelegationExitBundle(
      delegationDatabase(publishedPolicy, [{ ...completeHostedPair, tenant_id: "tenant-b" }]),
      "https://public.example.invalid",
      "tenant-a",
      "example.invalid",
      records(),
    );

    expect(bundle?.directRecords.some((record) => record.kind === "bimi")).toBe(false);
    expect(bundle?.retainedData.hostedBimi).toBeUndefined();
  });

  it("fails visibly when the configured public origin is invalid", async () => {
    await expect(
      loadDelegationExitBundle(
        delegationDatabase(publishedPolicy, [completeHostedPair]),
        "not a URL",
        "tenant-a",
        "example.invalid",
        records(),
      ),
    ).rejects.toThrow();
  });
});

function records() {
  return {
    dmarcRecord: "v=DMARC1; p=reject",
    tlsRptRecord: "v=TLSRPTv1; rua=mailto:tls@example.invalid",
  };
}

function delegationDatabase(
  policy: typeof publishedPolicy,
  hostedRows: readonly HostedRow[],
): D1Database {
  const database = {
    prepare: vi.fn((sql: string) => {
      const bindings: unknown[] = [];
      return {
        bind(...values: unknown[]) {
          bindings.push(...values);
          return this;
        },
        first() {
          const [tenantId, domain] = bindings;
          return Promise.resolve(
            policy.tenant_id === tenantId && policy.domain === domain ? policy : null,
          );
        },
        all() {
          const [tenantId, domain] = bindings;
          const results = sql.includes("hosted_bimi_asset")
            ? hostedRows.filter((row) => row.tenant_id === tenantId && row.domain === domain)
            : [];
          return Promise.resolve({ results });
        },
      } as never;
    }),
    batch: vi.fn(),
  };
  return database as never;
}
