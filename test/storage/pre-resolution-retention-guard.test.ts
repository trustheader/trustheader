import { expect, it, vi } from "vitest";

import {
  claimPreResolutionProcessing,
  maintainPreResolutionArchives,
  type PreResolutionArchiveDatabase,
  type PreResolutionSqlCommand,
} from "../../src/storage/pre-resolution-retention";

const retainedKey = "raw/unknown/2026-06-01/retention-race.eml";

it("excludes a pre-resolution raw object once report ownership is committed", async () => {
  const queries: string[] = [];
  const database: PreResolutionArchiveDatabase = {
    all<T>(command: PreResolutionSqlCommand) {
      queries.push(command.sql);
      return Promise.resolve([] as T[]);
    },
    run: () => Promise.resolve({ changes: 0 }),
    batch: () => Promise.resolve(),
  };
  const inspect = (sql: string) => {
    expect(sql).toContain("NOT EXISTS (\n        SELECT 1 FROM report");
    expect(sql).toContain("SELECT 1 FROM pre_resolution_processing_lease");
    expect(sql).toContain("active_claim.expires_at > ?");
  };
  const remove = vi.fn();

  await expect(
    maintainPreResolutionArchives({
      database,
      archive: { delete: remove },
      now: new Date("2026-08-29T00:00:00.000Z"),
    }),
  ).resolves.toMatchObject({ rawDeleted: 0, lifecycleDeleted: 0 });
  expect(queries).toHaveLength(1);
  inspect(queries[0] ?? "");
  expect(remove).not.toHaveBeenCalled();
});

it("holds an atomic deletion claim across R2 deletion so processing cannot acquire the body", async () => {
  const state = raceDatabase();
  let processingResult: Awaited<ReturnType<typeof claimPreResolutionProcessing>> | undefined;

  await maintainPreResolutionArchives({
    database: state.binding,
    archive: {
      async delete() {
        processingResult = await claimPreResolutionProcessing(state.binding, {
          r2Key: retainedKey,
          now: Date.parse("2026-08-01T00:00:00.000Z"),
          claimToken: "processor-during-delete",
        });
      },
    },
    now: new Date("2026-08-01T00:00:00.000Z"),
  });

  expect(processingResult).toEqual({ status: "busy" });
  expect(state.currentLease()).toBeNull();
});

it("rechecks committed report ownership after claiming and before deleting from R2", async () => {
  let committed = false;
  const remove = vi.fn();
  const target = {
    r2_key: retainedKey,
    received_at: "2026-06-01T00:00:00.000Z",
    raw_present: 1,
    action: "delete-raw" as const,
  };
  const database: PreResolutionArchiveDatabase = {
    async all<T>(command: PreResolutionSqlCommand): Promise<readonly T[]> {
      if (command.sql.startsWith("UPDATE pre_resolution_processing_lease")) return [];
      if (command.sql.startsWith("SELECT\n      r2_key")) return [target] as T[];
      if (command.sql.includes("WITH claimed_retention")) {
        return (committed ? [] : [{ r2_key: retainedKey }]) as T[];
      }
      throw new Error(`unexpected all command: ${command.sql}`);
    },
    async run(command) {
      if (command.sql.includes("'retention'")) {
        committed = true;
        return { changes: 1 };
      }
      throw new Error(`unexpected run command: ${command.sql}`);
    },
    async batch(commands) {
      expect(commands).toHaveLength(1);
      expect(commands[0]?.sql).toContain("DELETE FROM pre_resolution_processing_lease");
    },
  };

  await expect(
    maintainPreResolutionArchives({
      database,
      archive: { delete: remove },
      now: new Date("2026-08-01T00:00:00.000Z"),
    }),
  ).resolves.toMatchObject({ rawDeleted: 0, lifecycleDeleted: 0 });
  expect(remove).not.toHaveBeenCalled();
});

it("recovers an expired deletion claim without allowing processing to steal it", async () => {
  const now = Date.parse("2026-08-01T00:00:00.000Z");
  const state = raceDatabase({ token: "stale-retention", kind: "retention", expiresAt: now - 1 });
  let processingResult: Awaited<ReturnType<typeof claimPreResolutionProcessing>> | undefined;

  await maintainPreResolutionArchives({
    database: state.binding,
    archive: {
      async delete() {
        processingResult = await claimPreResolutionProcessing(state.binding, {
          r2Key: retainedKey,
          now,
          claimToken: "processor-after-stale-retention",
        });
      },
    },
    now: new Date(now),
  });

  expect(processingResult).toEqual({ status: "busy" });
  expect(state.currentLease()).toBeNull();
});

it("releases the deletion claim when R2 deletion fails before any body is removed", async () => {
  const now = Date.parse("2026-08-01T00:00:00.000Z");
  const state = raceDatabase();

  await expect(
    maintainPreResolutionArchives({
      database: state.binding,
      archive: { delete: () => Promise.reject(new Error("R2 unavailable")) },
      now: new Date(now),
    }),
  ).rejects.toThrow("R2 unavailable");
  expect(state.currentLease()).toBeNull();
  await expect(
    claimPreResolutionProcessing(state.binding, {
      r2Key: retainedKey,
      now,
      claimToken: "processor-after-delete-failure",
    }),
  ).resolves.toMatchObject({ status: "claimed" });
});

type TestLease = {
  readonly token: string;
  readonly kind: "processing" | "retention";
  readonly expiresAt: number;
};

function raceDatabase(initialLease: TestLease | null = null) {
  let lease = initialLease;
  const target = {
    r2_key: retainedKey,
    received_at: "2026-06-01T00:00:00.000Z",
    raw_present: 1,
    action: "delete-raw" as const,
  };
  const binding: PreResolutionArchiveDatabase = {
    async all<T>(command: PreResolutionSqlCommand): Promise<readonly T[]> {
      if (command.sql.startsWith("UPDATE pre_resolution_processing_lease")) return [];
      if (command.sql.startsWith("SELECT\n      r2_key")) return [target] as T[];
      if (command.sql.startsWith("WITH claimed_retention")) {
        return lease?.kind === "retention" ? ([{ r2_key: retainedKey }] as T[]) : ([] as T[]);
      }
      if (command.sql.includes("INSERT INTO pre_resolution_processing_lease")) {
        const token = String(command.params[0]);
        const expiresAt = Number(command.params[2]);
        const now = Number(command.params.at(-1));
        if (lease !== null && (lease.expiresAt > now || lease.kind === "retention")) return [];
        lease = { token, kind: "processing", expiresAt };
        return [{ claim_token: token, expires_at: expiresAt }] as T[];
      }
      if (command.sql.includes("AS lease_count")) {
        return [{ lease_count: lease === null ? 0 : 1, lifecycle_count: 1 }] as T[];
      }
      throw new Error(`unexpected all command: ${command.sql}`);
    },
    run(command) {
      if (!command.sql.includes("'retention'")) return Promise.resolve({ changes: 0 });
      const token = String(command.params[0]);
      const expiresAt = Number(command.params[2]);
      const now = Number(command.params.at(-1));
      if (lease !== null && lease.expiresAt > now) return Promise.resolve({ changes: 0 });
      lease = { token, kind: "retention", expiresAt };
      return Promise.resolve({ changes: 1 });
    },
    async batch(commands) {
      for (const command of commands) {
        if (
          command.sql.includes("DELETE FROM pre_resolution_processing_lease") &&
          lease?.token === command.params[1]
        ) {
          lease = null;
        }
      }
    },
  };
  return { binding, currentLease: () => lease };
}
