import { describe, expect, it } from "vitest";

import type { TenantDatabase } from "../../../src/data/tenant";
import {
  type BimiReportingProjection,
  bimiReportingEvidenceInsertCommand,
  createD1BimiReportingRepository,
  serializeBimiReportingProjection,
} from "../../../src/features/bimi-reporting";

const availableProjection: BimiReportingProjection = {
  status: "available",
  draftVersion: "draft-adams-bimi-reporting-11",
  namespace: "urn:example:bimi-reporting:draft-11",
  issues: [],
  domains: [],
};

describe("BIMI reporting evidence repository", () => {
  it("loads the latest typed evidence only after confirming the active domain", async () => {
    const captures: Capture[] = [];
    const repository = createD1BimiReportingRepository(
      database(
        [
          [{ tenant_id: "tenant-a", domain: "example.invalid" }],
          [evidenceRow("tenant-a", availableProjection)],
        ],
        captures,
      ),
    );

    await expect(repository.load("tenant-a", "Example.Invalid")).resolves.toEqual({
      domainExists: true,
      evidence: {
        tenantId: "tenant-a",
        reportId: 42,
        policyDomain: "example.invalid",
        namespace: availableProjection.namespace,
        status: "available",
        projection: availableProjection,
        observedAt: "2026-08-26T00:00:00.000Z",
      },
    });
    expect(captures).toHaveLength(2);
    expect(captures[0]?.bindings).toEqual(["tenant-a", "example.invalid"]);
    expect(captures[1]?.bindings).toEqual(["tenant-a", "example.invalid"]);
    expect(captures[1]?.sql).toMatch(/report\.report_type\s*=\s*'dmarc-aggregate'/iu);
  });

  it("returns an honest absence for an active domain with no evidence", async () => {
    const captures: Capture[] = [];
    const repository = createD1BimiReportingRepository(database([[], []], captures));

    await expect(repository.load("tenant-a", "example.invalid")).resolves.toEqual({
      domainExists: false,
      evidence: null,
    });
    expect(captures).toHaveLength(1);
  });

  it("fails closed when a stored row crosses the requested tenant", async () => {
    const repository = createD1BimiReportingRepository(
      database([
        [{ tenant_id: "tenant-a", domain: "example.invalid" }],
        [evidenceRow("tenant-b", availableProjection)],
      ]),
    );

    await expect(repository.load("tenant-a", "example.invalid")).rejects.toThrow("tenant boundary");
  });

  it("turns malformed or tampered stored JSON into malformed evidence", async () => {
    const repository = createD1BimiReportingRepository(
      database([
        [{ tenant_id: "tenant-a", domain: "example.invalid" }],
        [
          {
            tenant_id: "tenant-a",
            report_id: 42,
            policy_domain: "example.invalid",
            namespace: availableProjection.namespace,
            status: "available",
            projection_json: "not-json",
            observed_at: "2026-08-26T00:00:00.000Z",
          },
        ],
      ]),
    );

    await expect(repository.load("tenant-a", "example.invalid")).resolves.toMatchObject({
      evidence: {
        status: "malformed",
        projection: {
          status: "malformed",
          namespace: availableProjection.namespace,
          issues: ["The stored BIMI reporting projection is malformed."],
        },
      },
    });

    const nestedTamper = createD1BimiReportingRepository(
      database([
        [{ tenant_id: "tenant-a", domain: "example.invalid" }],
        [
          evidenceRow("tenant-a", {
            ...availableProjection,
            domains: [{ alignedDomain: "example.invalid", assertions: ["not-an-assertion"] }],
          } as unknown as BimiReportingProjection),
        ],
      ]),
    );
    await expect(nestedTamper.load("tenant-a", "example.invalid")).resolves.toMatchObject({
      evidence: { status: "malformed" },
    });
  });

  it("bounds the UTF-8 namespace and typed projection before a writer can queue SQL", () => {
    expect(() =>
      bimiReportingEvidenceInsertCommand({
        tenantId: "tenant-a",
        reportId: 42,
        policyDomain: "example.invalid",
        projection: {
          ...availableProjection,
          namespace: "😀".repeat(600),
        },
        observedAt: "2026-08-26T00:00:00.000Z",
      }),
    ).toThrow("namespace exceeds");

    expect(() =>
      serializeBimiReportingProjection({
        ...availableProjection,
        issues: ["😀".repeat(5_000)],
      }),
    ).toThrow("projection exceeds");

    const command = bimiReportingEvidenceInsertCommand({
      tenantId: "tenant-a",
      reportId: 42,
      policyDomain: "Example.Invalid.",
      projection: availableProjection,
      observedAt: "2026-08-26T00:00:00.000Z",
    });
    expect(command.params).toEqual([
      "tenant-a",
      42,
      "example.invalid",
      availableProjection.namespace,
      "available",
      JSON.stringify(availableProjection),
      "2026-08-26T00:00:00.000Z",
    ]);
  });
});

interface Capture {
  readonly sql: string;
  readonly bindings: readonly unknown[];
}

function evidenceRow(tenantId: string, projection: BimiReportingProjection) {
  return {
    tenant_id: tenantId,
    report_id: 42,
    policy_domain: "example.invalid",
    namespace: projection.namespace,
    status: projection.status,
    projection_json: JSON.stringify(projection),
    observed_at: "2026-08-26T00:00:00.000Z",
  };
}

function database(
  resultSets: readonly (readonly Record<string, unknown>[])[],
  captures: Capture[] = [],
): TenantDatabase {
  let queryIndex = 0;
  return {
    prepare(sql) {
      let bindings: readonly unknown[] = [];
      const statement = {
        bind(...values: unknown[]) {
          bindings = values;
          return statement;
        },
        first() {
          captures.push({ sql, bindings });
          const rows = resultSets[queryIndex++] ?? [];
          return Promise.resolve(rows[0] ?? null);
        },
        all() {
          captures.push({ sql, bindings });
          const rows = resultSets[queryIndex++] ?? [];
          return Promise.resolve({ results: [...rows] });
        },
        run() {
          captures.push({ sql, bindings });
          return Promise.resolve({});
        },
      };
      return statement;
    },
  };
}
