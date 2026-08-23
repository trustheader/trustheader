import { describe, expect, it, vi } from "vitest";

import {
  type ReconciliationCandidate,
  type ReconciliationDependencies,
  type ResolvedReconciliationReference,
  reconcileRetainedBatch,
} from "../../src/maintenance/reconcile/retained";
import { PermanentQueueFailure } from "../../src/storage/queue-consumer";

const candidate: ReconciliationCandidate = { tenantId: "tenant-a", triageId: 41 };

describe("retained report reconciliation", () => {
  it("resolves tenant ownership before any shared read or write", async () => {
    const calls: string[] = [];
    const dependencies = harness({
      resolve(candidateInput) {
        calls.push("resolve-owner");
        expect(candidateInput).toEqual(candidate);
        return Promise.resolve(reference({ reportTypeHint: "dmarc-failure" }));
      },
      upsert(message, provenance) {
        calls.push("upsert-receipt");
        expect(message.envelopeFrom).toBe("sender.example");
        expect(message.envelopeTo).toBe("receiver.example");
        expect(message.messageId).toBeNull();
        expect(provenance).toBe("unavailable");
        return Promise.resolve();
      },
      process(message) {
        calls.push("load-and-parse");
        expect(message.tenantId).toBe("tenant-a");
        return Promise.resolve("dmarc-failure" as const);
      },
      parsed() {
        calls.push("mark-parsed-if-stored");
        return Promise.resolve();
      },
      unresolved() {
        calls.push("confirm-resolved");
        return Promise.resolve(false);
      },
      screen() {
        calls.push("record-resolved-screening");
        return Promise.resolve();
      },
    });

    const summary = await reconcileRetainedBatch([candidate], dependencies, { maxItems: 10 });

    expect(calls).toEqual([
      "resolve-owner",
      "upsert-receipt",
      "load-and-parse",
      "mark-parsed-if-stored",
      "confirm-resolved",
      "record-resolved-screening",
    ]);
    expect(summary).toEqual({
      selected: 1,
      resolved: 1,
      rejected: 0,
      unresolved: 0,
      unavailable: 0,
      failed: 0,
    });
  });

  it("does not touch shared storage for an absent or foreign triage identity", async () => {
    const dependencies = harness({ resolve: () => Promise.resolve(null) });

    const summary = await reconcileRetainedBatch([candidate], dependencies, { maxItems: 1 });

    expect(summary.unavailable).toBe(1);
    expect(dependencies.receipts.upsertPreservingFirst).not.toHaveBeenCalled();
    expect(dependencies.processor.process).not.toHaveBeenCalled();
    expect(dependencies.receipts.markParsedIfStoredPreservingFirst).not.toHaveBeenCalled();
  });

  it("fails closed on a tenant mismatch before touching shared storage", async () => {
    const dependencies = harness({
      resolve: () => Promise.resolve(reference({ tenantId: "tenant-b" })),
    });

    const summary = await reconcileRetainedBatch([candidate], dependencies, { maxItems: 1 });

    expect(summary.failed).toBe(1);
    expect(dependencies.receipts.upsertPreservingFirst).not.toHaveBeenCalled();
    expect(dependencies.processor.process).not.toHaveBeenCalled();
  });

  it("counts a parser rejection as received and continues without deleting lifecycle evidence", async () => {
    const dependencies = harness({
      process: () =>
        Promise.reject(new PermanentQueueFailure("mime-budget-exceeded", "private detail")),
    });

    const summary = await reconcileRetainedBatch([candidate], dependencies, { maxItems: 1 });

    expect(dependencies.receipts.upsertPreservingFirst).toHaveBeenCalledOnce();
    expect(dependencies.receipts.markParsedIfStoredPreservingFirst).toHaveBeenCalledOnce();
    expect(summary).toEqual({
      selected: 1,
      resolved: 0,
      rejected: 1,
      unresolved: 0,
      unavailable: 0,
      failed: 0,
    });
  });

  it("passes explicit trusted provenance without deriving it from payload content", async () => {
    const dependencies = harness({
      resolve: () =>
        Promise.resolve(reference({ provenance: "standards-shaped-parser-routing-gap" })),
    });

    await reconcileRetainedBatch([candidate], dependencies, { maxItems: 1 });

    expect(dependencies.receipts.upsertPreservingFirst).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: "tenant-a" }),
      "standards-shaped-parser-routing-gap",
      "2026-08-23T01:00:00.000Z",
    );
  });

  it("does not call a successful processor return a resolved classification", async () => {
    const dependencies = harness({ unresolved: () => Promise.resolve(true) });

    const summary = await reconcileRetainedBatch([candidate], dependencies, { maxItems: 1 });

    expect(summary.resolved).toBe(0);
    expect(summary.unresolved).toBe(1);
    expect(dependencies.screening.recordResolved).not.toHaveBeenCalled();
  });

  it("is bounded and continues after an unexpected item failure", async () => {
    const candidates = [
      candidate,
      { tenantId: "tenant-a", triageId: 42 },
      { tenantId: "tenant-a", triageId: 43 },
    ];
    let processed = 0;
    const dependencies = harness({
      resolve(input) {
        return Promise.resolve(reference({ r2Key: `raw/unknown/${String(input.triageId)}.eml` }));
      },
      process() {
        processed += 1;
        return processed === 1
          ? Promise.reject(new Error("dependency unavailable"))
          : Promise.resolve("tlsrpt" as const);
      },
    });

    const summary = await reconcileRetainedBatch(candidates, dependencies, { maxItems: 2 });

    expect(dependencies.ownership.resolveOwnedUnresolved).toHaveBeenCalledTimes(2);
    expect(summary).toEqual({
      selected: 2,
      resolved: 1,
      rejected: 0,
      unresolved: 0,
      unavailable: 0,
      failed: 1,
    });
  });

  it("fails before selection when the unattended batch ceiling is invalid", async () => {
    const dependencies = harness();

    await expect(
      reconcileRetainedBatch([candidate], dependencies, { maxItems: 101 }),
    ).rejects.toThrow("maxItems");
    expect(dependencies.ownership.resolveOwnedUnresolved).not.toHaveBeenCalled();
  });

  it("makes a rerun zero-change once ownership lookup no longer finds unresolved state", async () => {
    let unresolved = true;
    const dependencies = harness({
      resolve() {
        if (!unresolved) return Promise.resolve(null);
        unresolved = false;
        return Promise.resolve(reference());
      },
    });

    const first = await reconcileRetainedBatch([candidate], dependencies, { maxItems: 1 });
    const rerun = await reconcileRetainedBatch([candidate], dependencies, { maxItems: 1 });

    expect(first.resolved).toBe(1);
    expect(rerun).toEqual({
      selected: 1,
      resolved: 0,
      rejected: 0,
      unresolved: 0,
      unavailable: 1,
      failed: 0,
    });
    expect(dependencies.processor.process).toHaveBeenCalledOnce();
  });
});

function harness(
  overrides: {
    resolve?: ReconciliationDependencies["ownership"]["resolveOwnedUnresolved"];
    unresolved?: ReconciliationDependencies["ownership"]["isStillUnresolved"];
    upsert?: ReconciliationDependencies["receipts"]["upsertPreservingFirst"];
    parsed?: ReconciliationDependencies["receipts"]["markParsedIfStoredPreservingFirst"];
    process?: ReconciliationDependencies["processor"]["process"];
    screen?: ReconciliationDependencies["screening"]["recordResolved"];
  } = {},
): ReconciliationDependencies {
  return {
    ownership: {
      resolveOwnedUnresolved: vi.fn(overrides.resolve ?? (() => Promise.resolve(reference()))),
      isStillUnresolved: vi.fn(overrides.unresolved ?? (() => Promise.resolve(false))),
    },
    receipts: {
      upsertPreservingFirst: vi.fn(overrides.upsert ?? (() => Promise.resolve())),
      markParsedIfStoredPreservingFirst: vi.fn(overrides.parsed ?? (() => Promise.resolve())),
    },
    processor: {
      process: vi.fn(overrides.process ?? (() => Promise.resolve("tlsrpt" as const))),
    },
    screening: {
      recordResolved: vi.fn(overrides.screen ?? (() => Promise.resolve())),
    },
    now: () => new Date("2026-08-23T01:00:00.000Z"),
  };
}

function reference(
  overrides: Partial<ResolvedReconciliationReference["message"]> &
    Pick<Partial<ResolvedReconciliationReference>, "provenance"> = {},
): ResolvedReconciliationReference {
  const { provenance = null, ...messageOverrides } = overrides;
  return {
    provenance,
    message: {
      tenantId: "tenant-a",
      r2Key: "raw/unknown/synthetic.eml",
      reportTypeHint: "unknown",
      envelopeFrom: "local-part@sender.example",
      envelopeTo: "reports@receiver.example",
      messageId: "<private@sender.example>",
      receivedAt: "2026-08-01T00:00:00.000Z",
      rawSize: 1024,
      sha256: "a".repeat(64),
      ...messageOverrides,
    },
  };
}
