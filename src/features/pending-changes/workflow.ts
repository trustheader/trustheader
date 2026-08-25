import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";

import type { PendingChangeService, PendingChangeWorkflowParams } from "./index";

export interface PendingChangeWorkflowEnvironment {
  readonly pendingChanges?: PendingChangeService;
}

interface ApprovalEvent {
  readonly payload: {
    readonly changeId: string;
    readonly decision: "approved";
  };
}

export interface PendingChangeWorkflowStep {
  do<T>(name: string, callback: () => Promise<T>): Promise<T>;
  waitForEvent(
    name: string,
    options: { readonly type: string; readonly timeout?: string | number },
  ): Promise<ApprovalEvent>;
}

/**
 * The app composition root supplies the tenant-scoped service.  The class has
 * no DNS client and cannot bypass the managed-record service's confirmation
 * and verification path.
 */
export class PendingChangeWorkflow extends WorkflowEntrypoint<
  PendingChangeWorkflowEnvironment,
  PendingChangeWorkflowParams
> {
  override async run(
    event: WorkflowEvent<PendingChangeWorkflowParams>,
    step: WorkflowStep,
  ): Promise<"verified" | "declined" | "expired"> {
    const service = this.env.pendingChanges;
    if (service === undefined) throw new Error("pending change workflow is not configured");
    return runPendingChangeWorkflow(service, event, step);
  }
}

export async function runPendingChangeWorkflow(
  service: PendingChangeService,
  event: WorkflowEvent<PendingChangeWorkflowParams>,
  step: PendingChangeWorkflowStep,
): Promise<"verified" | "declined" | "expired"> {
  const change = await step.do("load pending change", () =>
    service
      .list(event.payload.tenantId, null)
      .then(
        (changes) => changes.find((candidate) => candidate.id === event.payload.changeId) ?? null,
      ),
  );
  if (change === null) throw new Error("pending change was not found");
  if (change.state === "declined") return "declined";
  if (change.state === "verified") return "verified";
  if (change.state !== "pending" && change.state !== "approved")
    throw new Error("pending change is not actionable");
  if (change.state === "pending") {
    const expiresAt = new Date(change.expiresAt).valueOf();
    const remainingLifetime = expiresAt - Date.now();
    if (remainingLifetime <= 0) {
      await expirePendingChange(service, event, step);
      return "expired";
    }
    let approval: {
      readonly payload: { readonly changeId: string; readonly decision: "approved" };
    };
    try {
      approval = await step.waitForEvent("wait for explicit approval", {
        type: "approval",
        timeout: remainingLifetime,
      });
    } catch (error) {
      if (Date.now() < expiresAt) throw error;
      await expirePendingChange(service, event, step);
      return "expired";
    }
    if (approval.payload.changeId !== change.id || approval.payload.decision !== "approved") {
      throw new Error("pending change approval event was invalid");
    }
  }
  const applied = await step.do("apply approved managed record", () =>
    service.applyApproved(event.payload.tenantId, event.payload.changeId),
  );
  if (applied === null) throw new Error("approved pending change was not applied");
  return "verified";
}

async function expirePendingChange(
  service: PendingChangeService,
  event: WorkflowEvent<PendingChangeWorkflowParams>,
  step: PendingChangeWorkflowStep,
): Promise<void> {
  const expired = await step.do("expire unapproved change", () =>
    service.expire(event.payload.tenantId, event.payload.changeId),
  );
  if (expired === null) throw new Error("pending change was neither approved nor expired");
}
