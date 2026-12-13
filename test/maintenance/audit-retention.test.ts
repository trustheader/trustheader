import { describe, expect, it, vi } from "vitest";

import {
  type AuditRetentionCommand,
  type AuditRetentionDatabase,
  CHAT_SECURITY_RETENTION_DAYS,
  DEFAULT_AUDIT_RETENTION_DAYS,
  MAX_AUDIT_RETENTION_DELETES_PER_RUN,
  MAX_CHAT_SECURITY_RETENTION_DELETES_PER_RUN,
  maintainAuditRetention,
  maintainChatSecurityRetention,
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
        return { changes: command.params.length - 1 };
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
    const deletes = commands.slice(1);
    expect(deletes.length).toBeGreaterThan(1);
    for (const command of deletes) {
      expect(command.sql).toContain("DELETE FROM audit_event");
      expect(command.sql).toContain("AND occurred_at < ?");
      expect(command.params.length).toBeLessThanOrEqual(90);
      expect(command.params.at(-1)).toBe("2025-08-24T00:00:00.000Z");
    }
    expect(deletes.flatMap(({ params }) => params.slice(0, -1))).toEqual(
      ids.slice(0, MAX_AUDIT_RETENTION_DELETES_PER_RUN).map(({ id }) => id),
    );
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

  it("runs the bounded 30-day chat security purge independently", async () => {
    const now = new Date("2026-09-03T12:00:00.000Z");
    const purgeExpired = vi.fn(async () => MAX_CHAT_SECURITY_RETENTION_DELETES_PER_RUN);

    await expect(maintainChatSecurityRetention({ store: { purgeExpired }, now })).resolves.toEqual({
      retentionDays: CHAT_SECURITY_RETENTION_DAYS,
      deleted: MAX_CHAT_SECURITY_RETENTION_DELETES_PER_RUN,
      deferred: true,
    });
    expect(purgeExpired).toHaveBeenCalledWith(now, MAX_CHAT_SECURITY_RETENTION_DELETES_PER_RUN);
  });
});
