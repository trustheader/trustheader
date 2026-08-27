import { describe, expect, it, vi } from "vitest";

import type { PendingChange } from "../../../src/features/pending-changes";
import { pendingChangeDecisionCapability } from "../../../src/integrations/chat/pending-changes";

const input = {
  tenantId: "tenant-synthetic",
  changeId: "01K3C000000000000000000001",
  actor: "operator@example.invalid",
} as const;

describe("pending-change chat capability", () => {
  it("delegates approve and decline with the mapped tenant and Access actor", async () => {
    const approve = vi.fn(async () => pendingChange());
    const decline = vi.fn(async () => null);
    const decide = pendingChangeDecisionCapability({ approve, decline });

    await expect(decide({ ...input, decision: "approve" })).resolves.toEqual({ status: "ok" });
    await expect(decide({ ...input, decision: "decline" })).resolves.toEqual({
      status: "not-found",
    });
    expect(approve).toHaveBeenCalledWith(input.tenantId, input.changeId, input.actor);
    expect(decline).toHaveBeenCalledWith(input.tenantId, input.changeId, input.actor);
  });

  it("returns an explicit unavailable result when the pending-change service fails", async () => {
    const decide = pendingChangeDecisionCapability({
      approve: vi.fn(async () => {
        throw new Error("pending-change-service-unavailable");
      }),
      decline: vi.fn(async () => null),
    });

    await expect(decide({ ...input, decision: "approve" })).resolves.toEqual({
      status: "unavailable",
    });
  });

  it("fails closed instead of routing an unsupported decision to decline", async () => {
    const decline = vi.fn(async () => pendingChange());
    const decide = pendingChangeDecisionCapability({
      approve: vi.fn(async () => pendingChange()),
      decline,
    });

    await expect(decide({ ...input, decision: "unsupported" } as never)).resolves.toEqual({
      status: "unavailable",
    });
    expect(decline).not.toHaveBeenCalled();
  });
});

function pendingChange(): PendingChange {
  return {
    id: input.changeId,
    tenantId: input.tenantId,
    policyDomain: "example.invalid",
    recordKey: "external-authorization:TXT:example.invalid",
    recordKind: "external-authorization",
    recordName: "example.invalid",
    recordType: "TXT",
    currentValues: ["old"],
    proposedValues: ["new"],
    evidence: {
      previousObservedAt: "2026-08-26T00:00:00.000Z",
      currentObservedAt: "2026-08-26T01:00:00.000Z",
      heuristic: "managed-record-drift",
    },
    state: "pending",
    detectedAt: "2026-08-26T01:00:00.000Z",
    expiresAt: "2026-09-02T01:00:00.000Z",
    decidedAt: null,
    decidedBy: null,
    appliedAt: null,
    verifiedAt: null,
    failureDetail: null,
    workflowId: "01K3C000000000000000000002",
  };
}
