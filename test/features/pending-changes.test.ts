import { describe, expect, it, vi } from "vitest";

import {
  createD1PendingChangeStore,
  createPendingChangeService,
  type PendingChange,
  type PendingChangeStore,
} from "../../src/features/pending-changes";

const changeId = "01J00000000000000000000000";

describe("pending changes", () => {
  it("batches creation with its initial transition when the database supports transactions", async () => {
    const run = vi.fn(() => Promise.resolve());
    const statements: unknown[] = [];
    const database = {
      prepare: vi.fn(() => {
        const statement = {
          bind: vi.fn(() => statement),
          first: vi.fn(() => Promise.resolve(null)),
          all: vi.fn(() => Promise.resolve({ results: [] })),
          run,
        };
        statements.push(statement);
        return statement;
      }),
      batch: vi.fn(() => Promise.reject(new Error("synthetic batch failure"))),
    };
    const store = createD1PendingChangeStore(database);

    await expect(store.create(pendingChange())).resolves.toBe(false);
    expect(database.batch).toHaveBeenCalledWith(statements);
    expect(statements).toHaveLength(2);
    expect(run).not.toHaveBeenCalled();
  });

  it("detects exact managed drift without applying it, then applies only after approval and verifies", async () => {
    const store = memoryStore();
    const apply = vi.fn(() =>
      Promise.resolve({ status: "verified" as const, observedValues: ["good"] }),
    );
    const list = vi
      .fn()
      .mockResolvedValueOnce([record("bad")])
      .mockResolvedValueOnce([record("good")]);
    const workflow = {
      create: vi.fn(() => Promise.resolve()),
      get: vi.fn(() => Promise.resolve({ sendEvent: vi.fn(() => Promise.resolve()) })),
    };
    const audit = { record: vi.fn(() => Promise.resolve()) };
    const service = createPendingChangeService({
      store,
      managedRecords: { list, restore: vi.fn(), apply },
      audit,
      workflow,
      now: () => new Date("2026-08-25T00:00:00.000Z"),
    });

    const [change] = await service.detect("tenant-a", "example.invalid", "operator");
    expect(change).toMatchObject({
      currentValues: ["bad"],
      proposedValues: ["good"],
      state: "pending",
      evidence: { heuristic: "managed-record-drift" },
    });
    expect(apply).not.toHaveBeenCalled();
    await service.approve("tenant-a", change?.id ?? changeId, "operator");
    await service.applyApproved("tenant-a", change?.id ?? changeId);
    expect(apply).toHaveBeenCalledWith(
      expect.objectContaining({ expectedCurrentValues: ["bad"], proposedValues: ["good"] }),
    );
    expect((await service.list("tenant-a", null))[0]).toMatchObject({ state: "verified" });
    expect(audit.record).toHaveBeenCalledTimes(4);
  });

  it("declines and expires without invoking the managed-record path, preserving tenant boundaries", async () => {
    const store = memoryStore();
    const restore = vi.fn();
    const service = createPendingChangeService({
      store,
      managedRecords: {
        list: vi.fn(() => Promise.resolve([record("bad")])),
        restore,
        apply: vi.fn(),
      },
      audit: { record: vi.fn(() => Promise.resolve()) },
      workflow: {
        create: vi.fn(() => Promise.resolve()),
        get: vi.fn(() => Promise.resolve({ sendEvent: vi.fn(() => Promise.resolve()) })),
      },
      now: () => new Date("2026-08-25T00:00:00.000Z"),
      expiresInMs: 1,
    });
    const [declined] = await service.detect("tenant-a", "example.invalid", "operator");
    await service.decline("tenant-a", declined?.id ?? changeId, "operator");
    const [expiring] = await service.detect("tenant-b", "other.invalid", "operator");
    await service.expire(
      "tenant-a",
      expiring?.id ?? changeId,
      new Date("2026-08-26T00:00:00.000Z"),
    );
    await service.expire(
      "tenant-b",
      expiring?.id ?? changeId,
      new Date("2026-08-26T00:00:00.000Z"),
    );
    expect((await service.list("tenant-a", null))[0]).toMatchObject({ state: "declined" });
    expect((await service.list("tenant-b", null))[0]).toMatchObject({ state: "expired" });
    expect(restore).not.toHaveBeenCalled();
  });
});

function pendingChange(): PendingChange {
  return {
    id: changeId,
    tenantId: "tenant-a",
    policyDomain: "example.invalid",
    recordKey: "dmarc:TXT:_dmarc.example.invalid",
    recordKind: "dmarc",
    recordName: "_dmarc.example.invalid",
    recordType: "TXT",
    currentValues: ["old"],
    proposedValues: ["new"],
    evidence: {
      previousObservedAt: "2026-08-23T00:00:00.000Z",
      currentObservedAt: "2026-08-24T00:00:00.000Z",
      heuristic: "managed-record-drift",
    },
    state: "pending",
    detectedAt: "2026-08-25T00:00:00.000Z",
    expiresAt: "2026-08-26T00:00:00.000Z",
    decidedAt: null,
    decidedBy: null,
    appliedAt: null,
    verifiedAt: null,
    failureDetail: null,
    workflowId: "01J00000000000000000000001",
  };
}

function record(current: string) {
  return {
    recordKey: "external-authorization:TXT:example.invalid",
    recordKind: "external-authorization",
    recordName: "example.invalid",
    recordType: "TXT",
    management: "managed" as const,
    previous: {
      state: "present" as const,
      values: ["good"],
      observedAt: "2026-08-23T00:00:00.000Z",
    },
    current: {
      state: "present" as const,
      values: [current],
      observedAt: "2026-08-24T00:00:00.000Z",
    },
    restore: { available: true, value: "good" },
  };
}

function memoryStore(): PendingChangeStore {
  const changes = new Map<string, PendingChange>();
  const transitions: Array<{
    tenantId: string;
    id: string;
    fromState: PendingChange["state"] | null;
    toState: PendingChange["state"];
    actor: string;
    at: string;
  }> = [];
  return {
    list: async (tenantId, domain) =>
      [...changes.values()].filter(
        (change) =>
          change.tenantId === tenantId && (domain === null || change.policyDomain === domain),
      ),
    create: async (change) => {
      if (
        [...changes.values()].some(
          (existing) =>
            existing.tenantId === change.tenantId &&
            existing.recordKey === change.recordKey &&
            ["pending", "approved", "applying"].includes(existing.state),
        )
      )
        return false;
      changes.set(change.id, change);
      transitions.push({
        tenantId: change.tenantId,
        id: change.id,
        fromState: null,
        toState: "pending",
        actor: "detector",
        at: change.detectedAt,
      });
      return true;
    },
    get: async (tenantId, id) => {
      const change = changes.get(id);
      return change?.tenantId === tenantId ? change : null;
    },
    transition: async ({ tenantId, id, from, to, actor, at, failureDetail }) => {
      const change = changes.get(id);
      if (change === undefined || change.tenantId !== tenantId || !from.includes(change.state))
        return null;
      const next = {
        ...change,
        state: to,
        decidedAt: to === "approved" || to === "declined" ? at : change.decidedAt,
        decidedBy: to === "approved" || to === "declined" ? actor : change.decidedBy,
        appliedAt: to === "applying" ? at : change.appliedAt,
        verifiedAt: to === "verified" ? at : change.verifiedAt,
        failureDetail: to === "failed" ? (failureDetail ?? null) : change.failureDetail,
      };
      changes.set(id, next);
      transitions.push({ tenantId, id, fromState: change.state, toState: to, actor, at });
      return next;
    },
    transitions: async (tenantId, id) =>
      transitions
        .filter((transition) => transition.tenantId === tenantId && transition.id === id)
        .map(({ fromState, toState, actor, at }) => ({ fromState, toState, actor, at })),
  };
}
