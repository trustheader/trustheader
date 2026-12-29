import {
  HostedSpfValidationError,
  type PackedHostedSpfRecord,
} from "../../src/features/hosted-spf";

const EXIT_GRACE_MS = 30 * 24 * 60 * 60 * 1_000;

type HostedSpfStatus = "pending" | "active" | "failed" | "stale" | "rollback";

interface MutableTarget {
  readonly tenantId: string;
  readonly targetId: string;
  readonly policyDomain: string;
  desiredRevisionId: string | null;
  activeRevisionId: string | null;
  appliedRevisionId: string | null;
  status: HostedSpfStatus;
  failureCode: string | null;
}

interface Revision {
  readonly tenantId: string;
  readonly revisionId: string;
  readonly targetId: string;
  readonly packed: PackedHostedSpfRecord;
  readonly previousActiveRevisionId: string | null;
}

interface HostedSpfPublisher {
  apply(input: {
    readonly targetId: string;
    readonly revisionId: string;
    readonly expectedCurrentValues: readonly string[];
    readonly proposedValues: readonly string[];
    readonly ttl: 300;
  }): Promise<void>;
  readAuthoritative(
    targetId: string,
  ): Promise<{ readonly values: readonly string[]; readonly ttl: number }>;
  readRecursive(
    targetId: string,
  ): Promise<{ readonly values: readonly string[]; readonly ttl: number }>;
  remove(targetId: string): Promise<void>;
}

export class FakeHostedSpfPublisher implements HostedSpfPublisher {
  readonly calls: Array<{
    readonly targetId: string;
    readonly revisionId: string;
    readonly expectedCurrentValues: readonly string[];
    readonly proposedValues: readonly string[];
  }> = [];
  readonly removedTargets: string[] = [];
  recursiveOverride: { readonly values: readonly string[]; readonly ttl: number } | null = null;
  authoritativeOverride: { readonly values: readonly string[]; readonly ttl: number } | null = null;
  failure: string | null = null;
  readonly #records = new Map<
    string,
    { readonly values: readonly string[]; readonly ttl: number }
  >();

  async apply(input: Parameters<HostedSpfPublisher["apply"]>[0]): Promise<void> {
    this.calls.push({
      targetId: input.targetId,
      revisionId: input.revisionId,
      expectedCurrentValues: [...input.expectedCurrentValues],
      proposedValues: [...input.proposedValues],
    });
    if (this.failure !== null) throw new Error(this.failure);
    const current = this.#records.get(input.targetId)?.values ?? [];
    if (
      !sameValues(current, input.proposedValues) &&
      !sameValues(current, input.expectedCurrentValues)
    ) {
      throw new Error("unexpected-record-state");
    }
    this.#records.set(input.targetId, { values: [...input.proposedValues], ttl: input.ttl });
  }

  async readAuthoritative(targetId: string) {
    return this.authoritativeOverride ?? this.#records.get(targetId) ?? { values: [], ttl: 0 };
  }

  async readRecursive(targetId: string) {
    return this.recursiveOverride ?? this.#records.get(targetId) ?? { values: [], ttl: 0 };
  }

  async remove(targetId: string): Promise<void> {
    if (this.failure !== null) throw new Error(this.failure);
    this.removedTargets.push(targetId);
    this.#records.delete(targetId);
  }
}

interface ExitState {
  readonly portableRecord: string;
  readonly cleanupAfter: string;
  confirmed: boolean;
}

export function createInMemoryHostedSpfControlPlane(
  tenantId: string,
  publisher: HostedSpfPublisher,
) {
  const targets = new Map<string, MutableTarget>();
  const revisions = new Map<string, Revision>();
  const exits = new Map<string, ExitState>();
  return {
    createTarget(input: { readonly targetId: string; readonly policyDomain: string }) {
      if (!/^[a-z0-9-]{8,63}$/u.test(input.targetId) || targets.has(input.targetId)) {
        throw new HostedSpfValidationError("Hosted SPF target is invalid or already exists");
      }
      targets.set(input.targetId, {
        tenantId,
        targetId: input.targetId,
        policyDomain: input.policyDomain.trim().toLowerCase().replace(/\.$/u, ""),
        desiredRevisionId: null,
        activeRevisionId: null,
        appliedRevisionId: null,
        status: "pending",
        failureCode: null,
      });
    },
    requestRevision(input: {
      readonly revisionId: string;
      readonly targetId: string;
      readonly packed: PackedHostedSpfRecord;
    }) {
      const target = requiredTarget(targets, input.targetId);
      if (exits.has(input.targetId))
        throw new HostedSpfValidationError("Hosted SPF target is exiting and edits are disabled");
      if (revisions.has(input.revisionId))
        throw new HostedSpfValidationError("Hosted SPF revision already exists");
      revisions.set(input.revisionId, {
        tenantId,
        revisionId: input.revisionId,
        targetId: input.targetId,
        packed: input.packed,
        previousActiveRevisionId: target.activeRevisionId,
      });
      target.desiredRevisionId = input.revisionId;
      target.status = "pending";
      target.failureCode = null;
    },
    requestRollback(targetId: string, previousRevisionId: string, rollbackRevisionId: string) {
      const target = requiredTarget(targets, targetId);
      if (exits.has(targetId))
        throw new HostedSpfValidationError("Hosted SPF target is exiting and edits are disabled");
      if (revisions.has(rollbackRevisionId))
        throw new HostedSpfValidationError("Hosted SPF revision already exists");
      const previous = requiredRevision(revisions, previousRevisionId, targetId);
      revisions.set(rollbackRevisionId, {
        ...previous,
        revisionId: rollbackRevisionId,
        previousActiveRevisionId: target.activeRevisionId,
      });
      target.desiredRevisionId = rollbackRevisionId;
      target.status = "rollback";
      target.failureCode = null;
    },
    async reconcile(targetId: string, revisionId: string): Promise<void> {
      const target = requiredTarget(targets, targetId);
      const revision = requiredRevision(revisions, revisionId, targetId);
      if (target.desiredRevisionId !== revisionId)
        throw new HostedSpfValidationError("Revision is no longer desired");
      const previous =
        target.appliedRevisionId === null ? null : revisions.get(target.appliedRevisionId);
      try {
        await publisher.apply({
          targetId,
          revisionId,
          expectedCurrentValues:
            previous === undefined || previous === null ? [] : [previous.packed.txtValue],
          proposedValues: [revision.packed.txtValue],
          ttl: revision.packed.ttl,
        });
        target.appliedRevisionId = revisionId;
        const authoritative = await publisher.readAuthoritative(targetId);
        assertReadBack("authoritative", authoritative, revision.packed);
        const recursive = await publisher.readRecursive(targetId);
        assertReadBack("recursive", recursive, revision.packed);
        target.activeRevisionId = revisionId;
        target.status = "active";
        target.failureCode = null;
      } catch (error) {
        target.status = "failed";
        target.failureCode = error instanceof Error ? error.message : "reconciliation-failed";
        throw error;
      }
    },
    getTarget(targetId: string) {
      const target = targets.get(targetId);
      return target === undefined ? null : Object.freeze({ ...target });
    },
    stageExit(targetId: string, now: Date) {
      const target = requiredTarget(targets, targetId);
      if (target.activeRevisionId === null)
        throw new HostedSpfValidationError("Hosted SPF target has no portable active record");
      const active = requiredRevision(revisions, target.activeRevisionId, targetId);
      const state: ExitState = {
        portableRecord: active.packed.txtValue,
        cleanupAfter: new Date(now.valueOf() + EXIT_GRACE_MS).toISOString(),
        confirmed: false,
      };
      exits.set(targetId, state);
      return Object.freeze({ ...state, cleanupExplicitlyRequired: true as const });
    },
    confirmPortableRecord(targetId: string) {
      const state = exits.get(targetId);
      if (state === undefined) throw new HostedSpfValidationError("Hosted SPF exit is not staged");
      state.confirmed = true;
    },
    async cleanup(targetId: string, now: Date): Promise<void> {
      const state = exits.get(targetId);
      if (state === undefined) throw new HostedSpfValidationError("Hosted SPF exit is not staged");
      if (!state.confirmed)
        throw new HostedSpfValidationError("Portable SPF record is not confirmed");
      if (now.valueOf() < new Date(state.cleanupAfter).valueOf())
        throw new HostedSpfValidationError("Hosted SPF grace period is active");
      await publisher.remove(targetId);
      exits.delete(targetId);
    },
  };
}

function requiredTarget(
  targets: ReadonlyMap<string, MutableTarget>,
  targetId: string,
): MutableTarget {
  const target = targets.get(targetId);
  if (target === undefined) throw new HostedSpfValidationError("Hosted SPF target was not found");
  return target;
}

function requiredRevision(
  revisions: ReadonlyMap<string, Revision>,
  revisionId: string,
  targetId: string,
): Revision {
  const revision = revisions.get(revisionId);
  if (revision === undefined || revision.targetId !== targetId)
    throw new HostedSpfValidationError("Hosted SPF revision was not found");
  return revision;
}

function assertReadBack(
  source: "authoritative" | "recursive",
  observed: { readonly values: readonly string[]; readonly ttl: number },
  expected: PackedHostedSpfRecord,
): void {
  if (observed.ttl !== expected.ttl || !sameValues(observed.values, [expected.txtValue])) {
    throw new Error(`${source}-read-back-mismatch`);
  }
}

function sameValues(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}
