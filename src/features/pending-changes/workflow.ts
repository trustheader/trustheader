import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";

import type { PendingChangeService, PendingChangeWorkflowParams } from "./index";

export interface PendingChangeWorkflowEnvironment {
  readonly pendingChanges?: PendingChangeService;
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
  step: WorkflowStep,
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
    try {
      const approval = await step.waitForEvent<{
        readonly changeId: string;
        readonly decision: "approved";
      }>("wait for explicit approval", {
        type: "approval",
        timeout: new Date(change.expiresAt).valueOf(),
      });
      if (approval.payload.changeId !== change.id || approval.payload.decision !== "approved") {
        throw new Error("pending change approval event was invalid");
      }
    } catch {
      const expired = await step.do("expire unapproved change", () =>
        service.expire(event.payload.tenantId, event.payload.changeId),
      );
      if (expired !== null) return "expired";
    }
  }
  await step.do("apply approved managed record", () =>
    service.applyApproved(event.payload.tenantId, event.payload.changeId),
  );
  return "verified";
}
