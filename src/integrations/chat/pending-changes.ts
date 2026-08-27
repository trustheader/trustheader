import type { PendingChangeService } from "../../features/pending-changes";
import type { ChatProductCapabilities } from "./types";

type PendingChangeDecisionService = Pick<PendingChangeService, "approve" | "decline">;

/**
 * Adapts the frozen MSS-0316 capability without exposing its store, workflow,
 * managed-record publisher, or caller-selected implementation details.
 */
export function pendingChangeDecisionCapability(
  service: PendingChangeDecisionService,
): ChatProductCapabilities["decidePendingChange"] {
  return async (input) => {
    if (input.decision !== "approve" && input.decision !== "decline") {
      return { status: "unavailable" };
    }
    try {
      const change =
        input.decision === "approve"
          ? await service.approve(input.tenantId, input.changeId, input.actor)
          : await service.decline(input.tenantId, input.changeId, input.actor);
      return { status: change === null ? "not-found" : "ok" };
    } catch {
      return { status: "unavailable" };
    }
  };
}
