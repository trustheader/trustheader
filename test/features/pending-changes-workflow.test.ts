import type { WorkflowEvent } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";

import type { PendingChange, PendingChangeService } from "../../src/features/pending-changes";
import {
  type PendingChangeWorkflowStep,
  runPendingChangeWorkflow,
} from "../../src/features/pending-changes/workflow";

const changeId = "01K3C00000000000000000001";
const event = { payload: { tenantId: "tenant-a", changeId } } as WorkflowEvent<{
  tenantId: string;
  changeId: string;
}>;

describe("pending-change workflow", () => {
  it("uses the remaining lifetime as the approval timeout", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-08-25T00:00:00.000Z"));
    const service = workflowService(change({ expiresAt: "2026-08-25T00:01:00.000Z" }));
    const step = workflowStep({ approval: true });

    await expect(runPendingChangeWorkflow(service, event, step)).resolves.toBe("verified");
    expect(step.waitForEvent).toHaveBeenCalledWith("wait for explicit decision", {
      type: "decision",
      timeout: 60_000,
    });
  });

  it("expires an already-expired change without opening an event wait", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-08-25T00:02:00.000Z"));
    const expired = change({ state: "expired" });
    const service = workflowService(change({ expiresAt: "2026-08-25T00:01:00.000Z" }), {
      expire: vi.fn(() => Promise.resolve(expired)),
    });
    const step = workflowStep();

    await expect(runPendingChangeWorkflow(service, event, step)).resolves.toBe("expired");
    expect(step.waitForEvent).not.toHaveBeenCalled();
    expect(service.applyApproved).not.toHaveBeenCalled();
  });

  it("fails instead of reporting verified when apply does not transition", async () => {
    const service = workflowService(change({ state: "approved" }), {
      applyApproved: vi.fn(() => Promise.resolve(null)),
    });

    await expect(runPendingChangeWorkflow(service, event, workflowStep())).rejects.toThrow(
      "was not applied",
    );
  });

  it("fails instead of applying when a timed-out change cannot expire", async () => {
    vi.spyOn(Date, "now")
      .mockReturnValueOnce(Date.parse("2026-08-25T00:00:00.000Z"))
      .mockReturnValue(Date.parse("2026-08-25T01:00:00.000Z"));
    const service = workflowService(change(), { expire: vi.fn(() => Promise.resolve(null)) });
    const step = workflowStep({ waitError: new Error("timeout") });

    await expect(runPendingChangeWorkflow(service, event, step)).rejects.toThrow(
      "neither approved nor expired",
    );
    expect(service.applyApproved).not.toHaveBeenCalled();
  });

  it("propagates a premature event-wait failure without expiring the change", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-08-25T00:00:00.000Z"));
    const service = workflowService(change());
    const step = workflowStep({ waitError: new Error("workflow storage unavailable") });

    await expect(runPendingChangeWorkflow(service, event, step)).rejects.toThrow(
      "workflow storage unavailable",
    );
    expect(service.expire).not.toHaveBeenCalled();
    expect(service.applyApproved).not.toHaveBeenCalled();
  });

  it("fails fast without retrying on permanent DNS errors such as stale-current, denied, or conflict", async () => {
    for (const reason of ["stale-current", "denied", "conflict"] as const) {
      let applyCalls = 0;
      const failApplying = vi.fn(() => Promise.resolve(change({ state: "failed" })));
      const service = workflowService(change({ state: "approved" }), {
        applyApproved: vi.fn(async () => {
          applyCalls += 1;
          throw Object.assign(new Error(`Permanent DNS error: ${reason}`), { code: reason });
        }),
        failApplying,
      });
      const step: PendingChangeWorkflowStep = {
        do: async <T>(
          _name: string,
          optionsOrCallback: object | (() => Promise<T>),
          callback?: () => Promise<T>,
        ) => {
          const fn = typeof optionsOrCallback === "function" ? optionsOrCallback : callback;
          if (!fn) throw new Error("missing step callback");
          let lastError: unknown;
          for (let attempt = 0; attempt < 3; attempt += 1) {
            try {
              return await fn();
            } catch (error) {
              lastError = error;
            }
          }
          throw lastError;
        },
        waitForEvent: vi.fn(),
      };

      await expect(runPendingChangeWorkflow(service, event, step)).rejects.toThrow(reason);
      expect(applyCalls).toBe(1);
      expect(failApplying).toHaveBeenCalledWith("tenant-a", changeId, reason);
    }
  });
});

function change(overrides: Partial<PendingChange> = {}): PendingChange {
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
    detectedAt: "2026-08-24T00:00:00.000Z",
    expiresAt: "2026-08-25T01:00:00.000Z",
    decidedAt: null,
    decidedBy: null,
    appliedAt: null,
    verifiedAt: null,
    failureDetail: null,
    workflowId: "01K3C00000000000000000002",
    ...overrides,
  };
}

function workflowService(
  current: PendingChange,
  overrides: Partial<PendingChangeService> = {},
): PendingChangeService {
  return {
    detect: vi.fn(() => Promise.resolve([])),
    list: vi.fn(() => Promise.resolve([current])),
    approve: vi.fn(() => Promise.resolve(null)),
    decline: vi.fn(() => Promise.resolve(null)),
    expire: vi.fn(() => Promise.resolve(change({ state: "expired" }))),
    applyApproved: vi.fn(() => Promise.resolve(change({ state: "verified" }))),
    failApplying: vi.fn(() => Promise.resolve(change({ state: "failed" }))),
    transitions: vi.fn(() => Promise.resolve([])),
    ...overrides,
  };
}

function workflowStep(
  options: { approval?: boolean; waitError?: Error } = {},
): PendingChangeWorkflowStep {
  return {
    do: async <T>(
      _name: string,
      optionsOrCallback: object | (() => Promise<T>),
      callback?: () => Promise<T>,
    ) =>
      (typeof optionsOrCallback === "function" ? optionsOrCallback() : callback?.()) as Promise<T>,
    waitForEvent: vi.fn(async () => {
      if (options.waitError !== undefined) throw options.waitError;
      if (options.approval !== true) throw new Error("unexpected wait");
      return { payload: { changeId, decision: "approved" as const } };
    }),
  };
}
