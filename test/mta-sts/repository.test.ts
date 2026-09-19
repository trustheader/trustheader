import { describe, expect, it } from "vitest";
import type { MtaStsPolicyVersion } from "../../src/mta-sts/publication";
import { createD1MtaStsPolicyRepository } from "../../src/mta-sts/repository";

describe("D1 MTA-STS publication coordination", () => {
  it("translates an identical pending policy unique conflict into an already-pending claim", async () => {
    const queries: string[] = [];
    const database: Pick<D1Database, "prepare" | "batch"> = {
      prepare(query: string) {
        queries.push(query);
        return new PendingStatement();
      },
      batch() {
        return Promise.reject(
          new Error(
            "UNIQUE constraint failed: mta_sts_policy_version.tenant_id, mta_sts_policy_version.domain, mta_sts_policy_version.policy_id",
          ),
        );
      },
    };
    const repository = createD1MtaStsPolicyRepository(database);

    await expect(repository.writeCandidate(pendingVersion())).resolves.toBe(false);
    expect(queries.some((query) => query.includes("published_at = ?"))).toBe(true);
  });

  it("claims the projection before conditionally stamping its version", async () => {
    const queries: string[] = [];
    const database: Pick<D1Database, "prepare" | "batch"> = {
      prepare(query: string) {
        queries.push(query);
        return new PendingStatement();
      },
      batch<T>() {
        return Promise.resolve([successResult<T>(), successResult<T>()]);
      },
    };
    const repository = createD1MtaStsPolicyRepository(database);

    await expect(
      repository.markPublished(
        "tenant-a",
        "example.invalid",
        "Version2",
        1,
        "2026-08-20T00:00:00.000Z",
      ),
    ).resolves.toBe(true);
    expect(queries[0]).toContain("UPDATE mta_sts_policy");
    expect(queries[1]).toContain("UPDATE mta_sts_policy_version");
    expect(queries[1]).toContain("EXISTS");
  });

  it("fails closed when a scoped read returns a foreign current identity", async () => {
    const database = rowDatabase([currentRow({ tenant_id: "tenant-b" })]);
    const repository = createD1MtaStsPolicyRepository(database);

    await expect(repository.inspectInitial("tenant-a", "example.invalid")).resolves.toEqual({
      status: "corrupt",
      reason: "current",
    });
  });

  it("fails closed when a scoped read returns a foreign history identity", async () => {
    const database = rowDatabase([currentRow(), versionRow({ tenant_id: "tenant-b" })]);
    const repository = createD1MtaStsPolicyRepository(database);

    await expect(repository.inspectInitial("tenant-a", "example.invalid")).resolves.toEqual({
      status: "corrupt",
      reason: "history",
    });
  });

  it("reads current and history from one consistent batch snapshot", async () => {
    let batches = 0;
    const database: Pick<D1Database, "prepare" | "batch"> = {
      prepare() {
        return new PendingStatement();
      },
      batch<T>() {
        batches += 1;
        return Promise.resolve([
          rowsResult<T>([currentRow()]),
          rowsResult<T>([versionRow()]),
          rowsResult<T>([{ policy_id: "Version2" }]),
        ]);
      },
    };
    const repository = createD1MtaStsPolicyRepository(database);

    await expect(repository.inspectInitial("tenant-a", "example.invalid")).resolves.toMatchObject({
      status: "present",
      version: {
        tenantId: "tenant-a",
        document: { domain: "example.invalid" },
      },
    });
    expect(batches).toBe(1);
  });

  it("exposes whether any retained revision was published", async () => {
    const database: Pick<D1Database, "prepare" | "batch"> = {
      prepare() {
        return new PendingStatement();
      },
      batch<T>() {
        return Promise.resolve([
          rowsResult<T>([currentRow()]),
          rowsResult<T>([versionRow()]),
          rowsResult<T>([{ policy_id: "Version2" }]),
          rowsResult<T>([{ published: 1 }]),
        ]);
      },
    };
    const repository = createD1MtaStsPolicyRepository(database);

    await expect(repository.inspectInitial("tenant-a", "example.invalid")).resolves.toMatchObject({
      status: "present",
      everPublished: true,
    });
  });

  it("includes the history-wide published predicate in an atomic pre-publication refresh", async () => {
    const queries: string[] = [];
    const database: Pick<D1Database, "prepare" | "batch"> = {
      prepare(query) {
        queries.push(query);
        return new PendingStatement();
      },
      batch<T>() {
        return Promise.resolve([successResult<T>(), successResult<T>()]);
      },
    };
    const current = {
      status: "present" as const,
      version: pendingVersion(),
      discovery: "pending" as const,
      publicationMarker: "pending:Version2",
      everPublished: false,
    };
    const repository = createD1MtaStsPolicyRepository(database);

    await expect(
      repository.refreshInitialWithCommittedVersion(
        current,
        { ...pendingVersion(), document: { ...pendingVersion().document, policyId: "Version3" } },
        { requireNeverPublished: true },
      ),
    ).resolves.toMatchObject({ status: "refreshed", version: { revision: 1 } });
    expect(queries[0]).toContain("published_at IS NOT NULL");
  });
});

function currentRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    tenant_id: "tenant-a",
    domain: "example.invalid",
    policy_id: "Version2",
    mode: "testing",
    mx_patterns: '["mx.example.invalid"]',
    max_age: 86400,
    published_at: "pending:Version2",
    ...overrides,
  };
}

function versionRow(overrides: Record<string, unknown> = {}) {
  return {
    ...currentRow(),
    body: "version: STSv1\r\nmode: testing\r\nmx: mx.example.invalid\r\nmax_age: 86400\r\n",
    created_at: "2026-08-20T00:00:00.000Z",
    published_at: null,
    ...overrides,
  };
}

function rowDatabase(rows: unknown[]): Pick<D1Database, "prepare" | "batch"> {
  return {
    prepare() {
      return new PendingStatement();
    },
    batch<T>() {
      return Promise.resolve([
        rowsResult<T>(rows[0] === undefined ? [] : [rows[0]]),
        rowsResult<T>(rows[1] === undefined ? [] : [rows[1]]),
        rowsResult<T>(rows[1] === undefined ? [] : [{ policy_id: "Version2" }]),
      ]);
    },
  };
}

function pendingVersion(): MtaStsPolicyVersion {
  return {
    revision: 1,
    tenantId: "tenant-a",
    document: {
      domain: "example.invalid",
      policyId: "Version2",
      mode: "enforce",
      mxPatterns: ["mx.example.invalid"],
      maxAge: 86400,
      body: "version: STSv1\r\nmode: enforce\r\nmx: mx.example.invalid\r\nmax_age: 86400\r\n",
    },
    createdAt: "2026-08-20T00:00:00.000Z",
    publishedAt: null,
  };
}

class PendingStatement implements D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement {
    void values;
    return this;
  }

  first<T = unknown>(colName?: string): Promise<T | null> {
    void colName;
    return Promise.resolve({ policy_id: "Version2" } as T);
  }

  run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return Promise.reject(new Error("not used by this test"));
  }

  all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return Promise.reject(new Error("not used by this test"));
  }

  raw<T = unknown[]>(options: { columnNames: true }): Promise<[string[], ...T[]]>;
  raw<T = unknown[]>(options?: { columnNames?: false }): Promise<T[]>;
  raw<T = unknown[]>(options?: { columnNames?: boolean }): Promise<T[] | [string[], ...T[]]> {
    void options;
    return Promise.reject(new Error("not used by this test"));
  }
}

function successResult<T>(lastRowId = 1): D1Result<T> {
  return {
    success: true,
    meta: {
      duration: 0,
      size_after: 0,
      rows_read: 0,
      rows_written: 0,
      last_row_id: lastRowId,
      changed_db: true,
      changes: 1,
    },
    results: [],
  };
}

function rowsResult<T>(results: unknown[]): D1Result<T> {
  return { ...successResult<T>(), results: results as T[] };
}
