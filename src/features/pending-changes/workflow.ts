import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";

import {
  ManagedRecordNotFoundError,
  ManagedRecordValidationError,
} from "../../dns/managed-records";
import type { PendingChangeService, PendingChangeWorkflowParams } from "./index";

export interface PendingChangeWorkflowEnvironment {
  readonly pendingChanges?: PendingChangeService;
}

interface ApprovalEvent {
  readonly payload: {
    readonly changeId: string;
    readonly decision: "approved" | "declined";
  };
}

export interface PendingChangeWorkflowStep {
  do<T>(name: string, callback: () => Promise<T>): Promise<T>;
  do<T>(name: string, options: object, callback: () => Promise<T>): Promise<T>;
  waitForEvent(
    name: string,
    options: { readonly type: string; readonly timeout?: string | number },
  ): Promise<ApprovalEvent>;
}

/**
 * The app composition root supplies the tenant-scoped service.  The class has
 * no DNS client and cannot bypass the managed-record service's confirmation
 * and verification path.
 * @public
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
  if (change.state !== "pending" && change.state !== "approved" && change.state !== "applying")
    throw new Error("pending change is not actionable");
  if (change.state === "pending") {
    const expiresAt = new Date(change.expiresAt).valueOf();
    const remainingLifetime = expiresAt - Date.now();
    if (remainingLifetime <= 0) {
      await expirePendingChange(service, event, step);
      return "expired";
    }
    let approval: ApprovalEvent;
    try {
      approval = await step.waitForEvent("wait for explicit decision", {
        type: "decision",
        timeout: remainingLifetime,
      });
    } catch (error) {
      const persisted = await step.do("reload pending change after decision wait failure", () =>
        service
          .list(event.payload.tenantId, null)
          .then(
            (changes) =>
              changes.find((candidate) => candidate.id === event.payload.changeId) ?? null,
          ),
      );
      if (persisted?.state === "declined") return "declined";
      if (persisted?.state === "approved" || persisted?.state === "applying")
        approval = { payload: { changeId: persisted.id, decision: "approved" } };
      else if (Date.now() < expiresAt) throw error;
      else {
        await expirePendingChange(service, event, step);
        return "expired";
      }
    }
    if (approval.payload.changeId !== change.id) {
      throw new Error("pending change approval event was invalid");
    }
    if (approval.payload.decision === "declined") return "declined";
  }
  let failure = "managed-record-apply-retries-exhausted";
  try {
    const applied = await step.do(
      "apply approved managed record",
      { retries: { limit: 5, delay: "10 seconds", backoff: "exponential" }, timeout: "2 minutes" },
      async () => {
        try {
          return await service.applyApproved(event.payload.tenantId, event.payload.changeId);
        } catch (error) {
          // Return a serialisable result so the workflow step will not retry a rejected proposal.
          if (
            error instanceof ManagedRecordValidationError ||
            error instanceof ManagedRecordNotFoundError
          )
            return "denied";
          if (error instanceof Error) {
            const code =
              "code" in error
                ? error.code
                : error.message.replace(/^exact-value DNS publication /u, "");
            if (code === "stale-current" || code === "denied" || code === "conflict") return code;
          }
          throw error;
        }
      },
    );
    if (typeof applied === "string") {
      failure = applied;
      throw new Error(applied);
    }
    if (applied === null) throw new Error("approved pending change was not applied");
    return "verified";
  } catch (error) {
    await step.do("record exhausted apply failure", () =>
      service
        .failApplying(event.payload.tenantId, event.payload.changeId, failure)
        .then(() => undefined),
    );
    throw error;
  }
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
