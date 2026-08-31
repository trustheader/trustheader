import { describe, expect, it, vi } from "vitest";
import {
  ENVIRONMENT_ISOLATION_PROOF_PATH,
  type EnvironmentIsolationProofDependencies,
  handle,
} from "../../src/api/modules/environment-isolation-proof";
import type { TenantDatabase } from "../../src/data/tenant";

const stagingMarker = `${"a".repeat(40)}-staging`;
const productionMarker = `${"b".repeat(40)}-production`;

describe("temporary environment isolation proof", () => {
  it("creates, reads and removes one bounded D1 and R2 marker without returning a secret", async () => {
    const harness = proofHarness();

    const created = await handle(request("POST", stagingMarker), harness.dependencies);
    expect(created?.status).toBe(200);
    const createdBody = await created?.json();
    expect(createdBody).toMatchObject({
      data: {
        marker: stagingMarker,
        state: { database: true, storage: true },
        secrets: { sameEnvironment: "readable", oppositeEnvironment: "unbound" },
      },
    });
    expect(harness.sameSecret).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(createdBody)).not.toContain("same-secret-value");

    const opposite = await handle(request("GET", productionMarker), harness.dependencies);
    await expect(opposite?.json()).resolves.toMatchObject({
      data: { marker: productionMarker, state: { database: false, storage: false } },
    });

    const removed = await handle(request("DELETE", stagingMarker), harness.dependencies);
    await expect(removed?.json()).resolves.toMatchObject({
      data: { marker: stagingMarker, state: { database: false, storage: false } },
    });
  });

  it("fails closed before storage mutation when the same secret is unreadable or opposite is bound", async () => {
    const unreadable = proofHarness({ sameSecret: vi.fn(() => Promise.reject(new Error("no"))) });
    const opposite = proofHarness({
      oppositeSecret: { get: vi.fn(() => Promise.resolve("must-not-be-read")) },
    });

    expect((await handle(request("POST", stagingMarker), unreadable.dependencies))?.status).toBe(
      503,
    );
    expect((await handle(request("POST", stagingMarker), opposite.dependencies))?.status).toBe(503);
    expect(unreadable.bucket.put).not.toHaveBeenCalled();
    expect(opposite.bucket.put).not.toHaveBeenCalled();
    expect(opposite.oppositeSecret?.get).not.toHaveBeenCalled();
  });

  it("rejects unauthenticated, malformed and second-marker requests", async () => {
    const harness = proofHarness();
    const unauthenticated = await handle(
      new Request(
        `https://dashboard.example.invalid${ENVIRONMENT_ISOLATION_PROOF_PATH}?marker=${stagingMarker}`,
      ),
      harness.dependencies,
    );
    expect(unauthenticated?.status).toBe(401);

    expect((await handle(request("GET", "not-a-marker"), harness.dependencies))?.status).toBe(400);
    const oversized = new Request(
      `https://dashboard.example.invalid${ENVIRONMENT_ISOLATION_PROOF_PATH}`,
      {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": "verified-by-test-double",
          "content-type": "application/json",
        },
        body: JSON.stringify({ marker: stagingMarker, padding: "x".repeat(100) }),
      },
    );
    expect((await handle(oversized, harness.dependencies))?.status).toBe(400);
    expect((await handle(request("POST", stagingMarker), harness.dependencies))?.status).toBe(200);
    expect((await handle(request("POST", productionMarker), harness.dependencies))?.status).toBe(
      409,
    );
  });

  it("rejects a human Access identity before proof storage", async () => {
    const harness = proofHarness();
    const response = await handle(request("POST", stagingMarker), {
      ...harness.dependencies,
      accessVerification: {
        verifyToken: vi.fn(() => Promise.resolve({ email: "admin@example.invalid" })),
      },
    });

    expect(response?.status).toBe(403);
    expect(harness.bucket.put).not.toHaveBeenCalled();
  });

  it("returns null outside the proof path and fails closed without D1 or R2", async () => {
    const harness = proofHarness();
    await expect(
      handle(new Request("https://dashboard.example.invalid/api/health"), harness.dependencies),
    ).resolves.toBeNull();
    const { database: _database, ...withoutDatabase } = harness.dependencies;
    const { storage: _storage, ...withoutStorage } = harness.dependencies;
    expect((await handle(request("GET", stagingMarker), withoutDatabase))?.status).toBe(500);
    expect((await handle(request("GET", stagingMarker), withoutStorage))?.status).toBe(500);
  });

  it("returns method-not-allowed before marker parsing", async () => {
    const harness = proofHarness();
    const response = await handle(
      new Request(`https://dashboard.example.invalid${ENVIRONMENT_ISOLATION_PROOF_PATH}`, {
        method: "PATCH",
        headers: { "cf-access-jwt-assertion": "verified-by-test-double" },
      }),
      harness.dependencies,
    );

    expect(response?.status).toBe(405);
    expect(response?.headers.get("allow")).toBe("GET, POST, DELETE");
  });
});

function proofHarness(
  options: {
    sameSecret?: ReturnType<typeof vi.fn<() => Promise<string>>>;
    oppositeSecret?: { get: ReturnType<typeof vi.fn<() => Promise<string>>> };
  } = {},
) {
  let row: { marker: string; object_key: string } | null = null;
  const objects = new Set<string>();
  const sameSecret =
    options.sameSecret ?? vi.fn<() => Promise<string>>(() => Promise.resolve("same-secret-value"));
  const bucket = {
    put: vi.fn((key: string) => {
      objects.add(key);
      return Promise.resolve();
    }),
    head: vi.fn((key: string) => Promise.resolve(objects.has(key) ? { key } : null)),
    delete: vi.fn((key: string) => {
      objects.delete(key);
      return Promise.resolve();
    }),
  };
  const database = {
    prepare: vi.fn((sql: string) => ({
      bind: (_tenantId: unknown, ...values: unknown[]) => ({
        run: () => {
          if (sql.includes("INSERT INTO")) {
            row ??= { marker: String(values[0]), object_key: String(values[1]) };
          } else if (sql.includes("DELETE FROM") && row?.marker === values[0]) {
            row = null;
          }
          return Promise.resolve();
        },
        first: () => {
          if (sql.includes("marker = ?") && row?.marker !== values[0]) return Promise.resolve(null);
          return Promise.resolve(row);
        },
        all: () => Promise.resolve({ results: [] }),
      }),
      first: () => Promise.resolve(null),
      all: () => Promise.resolve({ results: [] }),
      run: () => Promise.resolve(),
    })),
  };
  const dependencies: EnvironmentIsolationProofDependencies = {
    accessEnvironment: {
      ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
      ACCESS_POLICY_AUD: "a".repeat(32),
    },
    accessVerification: {
      verifyToken: vi.fn(() => Promise.resolve({ common_name: "ci-proof" })),
    },
    tenantId: "tenant-proof",
    database: database as unknown as TenantDatabase,
    storage: bucket,
    sameEnvironmentSecret: { get: sameSecret as () => Promise<string> },
    ...(options.oppositeSecret === undefined
      ? {}
      : { oppositeEnvironmentSecret: options.oppositeSecret }),
  };
  return { bucket, database, dependencies, oppositeSecret: options.oppositeSecret, sameSecret };
}

function request(method: "GET" | "POST" | "DELETE", marker: string): Request {
  const url = new URL(`https://dashboard.example.invalid${ENVIRONMENT_ISOLATION_PROOF_PATH}`);
  const options: RequestInit = {
    method,
    headers: { "cf-access-jwt-assertion": "verified-by-test-double" },
  };
  if (method === "GET") {
    url.searchParams.set("marker", marker);
  } else {
    options.headers = {
      ...options.headers,
      "content-type": "application/json",
    };
    options.body = JSON.stringify({ marker });
  }
  return new Request(url, options);
}
