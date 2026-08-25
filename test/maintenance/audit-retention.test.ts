import { describe, expect, it, vi } from "vitest";

import {
  type AuditRetentionCommand,
  type AuditRetentionDatabase,
  DEFAULT_AUDIT_RETENTION_DAYS,
  MAX_AUDIT_RETENTION_DELETES_PER_RUN,
  maintainAuditRetention,
} from "../../src/maintenance/audit-retention";

describe("audit retention", () => {
  it("deletes only an expired bounded batch and reports deferred work", async () => {
    const ids = Array.from({ length: MAX_AUDIT_RETENTION_DELETES_PER_RUN + 1 }, (_, index) => ({
      id: index + 1,
    }));
    const commands: AuditRetentionCommand[] = [];
    const database: AuditRetentionDatabase = {
      async all<T>(command: AuditRetentionCommand): Promise<readonly T[]> {
        commands.push(command);
        return ids as unknown as readonly T[];
      },
      async run(command: AuditRetentionCommand) {
        commands.push(command);
        return { changes: MAX_AUDIT_RETENTION_DELETES_PER_RUN };
      },
    };

    await expect(
      maintainAuditRetention({
        database,
        now: new Date("2026-08-24T00:00:00.000Z"),
      }),
    ).resolves.toEqual({
      retentionDays: DEFAULT_AUDIT_RETENTION_DAYS,
      deleted: MAX_AUDIT_RETENTION_DELETES_PER_RUN,
      deferred: true,
    });
    expect(commands[0]?.params).toEqual([
      "2025-08-24T00:00:00.000Z",
      MAX_AUDIT_RETENTION_DELETES_PER_RUN + 1,
    ]);
    expect(commands[1]?.sql).toContain("DELETE FROM audit_event");
    expect(commands[1]?.params.at(-1)).toBe("2025-08-24T00:00:00.000Z");
  });

  it("rejects an invalid retention window without deleting", async () => {
    const database: AuditRetentionDatabase = {
      all: vi.fn(async () => []),
      run: vi.fn(async () => ({ changes: 0 })),
    };

    await expect(
      maintainAuditRetention({ database, now: new Date(), retentionDays: "0" }),
    ).rejects.toThrow("AUDIT_RETENTION_DAYS");
    expect(database.all).not.toHaveBeenCalled();
    expect(database.run).not.toHaveBeenCalled();
  });
});
