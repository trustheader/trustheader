import { describe, expect, it } from "vitest";

import {
  claimPreResolutionProcessing,
  PRE_RESOLUTION_PROCESSING_LEASE_MS,
  type PreResolutionArchiveDatabase,
  type PreResolutionSqlCommand,
  releasePreResolutionProcessing,
} from "../../src/storage/pre-resolution-retention";

const r2Key = "raw/unknown/2026-08-20/processing-lease.eml";

describe("pre-resolution processing lease", () => {
  it("claims atomically, fails closed while live, and allows retry after expiry", async () => {
    const database = leaseDatabase();

    await expect(
      claimPreResolutionProcessing(database.binding, { r2Key, now: 1_000, claimToken: "claim-a" }),
    ).resolves.toEqual({
      status: "claimed",
      claimToken: "claim-a",
      expiresAt: 1_000 + PRE_RESOLUTION_PROCESSING_LEASE_MS,
    });
    await expect(
      claimPreResolutionProcessing(database.binding, { r2Key, now: 2_000, claimToken: "claim-b" }),
    ).resolves.toEqual({ status: "busy" });
    await expect(
      claimPreResolutionProcessing(database.binding, {
        r2Key,
        now: 1_000 + PRE_RESOLUTION_PROCESSING_LEASE_MS,
        claimToken: "claim-c",
      }),
    ).resolves.toMatchObject({ status: "claimed", claimToken: "claim-c" });
    await expect(
      releasePreResolutionProcessing(database.binding, { r2Key, claimToken: "claim-a" }),
    ).resolves.toBe(false);
    await expect(
      releasePreResolutionProcessing(database.binding, { r2Key, claimToken: "claim-c" }),
    ).resolves.toBe(true);
  });

  it("does not create a lease when no global lifecycle row exists", async () => {
    const database = leaseDatabase(false);
    await expect(
      claimPreResolutionProcessing(database.binding, { r2Key, now: 1_000, claimToken: "claim-a" }),
    ).resolves.toEqual({ status: "absent" });
  });

  it("takes over an expired retention lease", async () => {
    const database = leaseDatabase(true, {
      claimToken: "expired-retention",
      claimKind: "retention",
      expiresAt: 999,
    });

    await expect(
      claimPreResolutionProcessing(database.binding, {
        r2Key,
        now: 1_000,
        claimToken: "processing-after-retention",
      }),
    ).resolves.toMatchObject({
      status: "claimed",
      claimToken: "processing-after-retention",
    });
  });
});

function leaseDatabase(
  lifecycleExists = true,
  initialLease: {
    readonly claimToken: string;
    readonly claimKind: "processing" | "retention";
    readonly expiresAt: number;
  } | null = null,
): {
  readonly binding: PreResolutionArchiveDatabase;
} {
  let lease = initialLease;
  return {
    binding: {
      async all<T>(command: PreResolutionSqlCommand): Promise<readonly T[]> {
        if (command.sql.startsWith("UPDATE pre_resolution_processing_lease")) return [];
        if (command.sql.includes("INSERT INTO pre_resolution_processing_lease")) {
          const claimToken = String(command.params[0]);
          const expiresAt = Number(command.params[2]);
          const now = Number(command.params[4]);
          if (!lifecycleExists || (lease !== null && lease.expiresAt > now)) return [];
          lease = { claimToken, claimKind: "processing" as const, expiresAt };
          return [{ claim_token: claimToken, expires_at: expiresAt }] as T[];
        }
        if (command.sql.includes("AS lease_count")) {
          return [
            {
              lease_count: lease === null ? 0 : 1,
              lifecycle_count: lifecycleExists ? 1 : 0,
            },
          ] as T[];
        }
        throw new Error(`unexpected all command: ${command.sql}`);
      },
      run(command) {
        if (!command.sql.includes("DELETE FROM pre_resolution_processing_lease")) {
          throw new Error(`unexpected run command: ${command.sql}`);
        }
        const claimToken = String(command.params[1]);
        const changes = lease?.claimToken === claimToken ? 1 : 0;
        if (changes === 1) lease = null;
        return Promise.resolve({ changes });
      },
      batch: () => Promise.resolve(),
    },
  };
}
