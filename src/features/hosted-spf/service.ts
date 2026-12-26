import { ulid } from "ulid";
import { parseDomain } from "../../shared/domain";
import type { Resolver } from "../../shared/resolver";
import { resolveHostedSpf } from "./resolve";
import {
  type HostedSpfGraphNode,
  type HostedSpfTailProposal,
  HostedSpfValidationError,
  packHostedSpfCidrs,
  proposeHostedSpfTail,
  proveHostedSpfGraph,
} from ".";

const OPERATION_ID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/u;
// Allow the exact-value publisher's operation lock to expire before reclaiming an interrupted refresh.
const REFRESH_LOCK_MS = 10 * 60 * 1000;
const EXIT_GRACE_MS = 30 * 24 * 60 * 60 * 1_000;

export interface HostedSpfExactValueRpc {
  applyExactValue(input: {
    readonly operationId: string;
    readonly tenantId: string;
    readonly name: string;
    readonly type: "TXT";
    readonly expectedCurrent: readonly string[];
    readonly proposed: readonly string[];
  }): Promise<{
    readonly status:
      | "verified"
      | "already-verified"
      | "denied"
      | "conflict"
      | "stale-current"
      | "unavailable";
  }>;
  /**
   * Re-read the tenant-fixed record after the apply RPC has returned.  The
   * apply result is not itself a substitute for an exact read-back at this
   * service boundary: activation must stay closed until the value currently
   * visible to the resolver is the desired single RR.
   */
  readBack(input: {
    readonly name: string;
    readonly type: "TXT";
  }): Promise<
    | { readonly status: "verified"; readonly values: readonly string[] }
    | { readonly status: "denied" | "unavailable" }
  >;
}

export interface HostedSpfStagedExit {
  readonly portableRecord: string;
  readonly stagedAt: string;
  readonly cleanupAfter: string;
}

export interface HostedSpfPreview {
  readonly policyDomain: string;
  readonly targetName: string;
  readonly txtValue: string;
  readonly parentSpfBefore: string;
  readonly parentSpfAfter: string;
  readonly sourceCidrs: readonly string[];
  readonly sourceCount: number;
  readonly packedLength: number;
  readonly ttl: 300;
  readonly lookupCountBefore: number | null;
  readonly lookupCountAfter: number | null;
  readonly voidLookupCount: number | null;
  readonly currentTxtValue: string | null;
  readonly txtChanged: boolean;
  readonly proposalDigest: string;
}

export interface HostedSpfView {
  readonly policyDomain: string;
  readonly targetName: string;
  readonly status: "pending" | "active" | "failed" | "stale" | "rollback";
  readonly failureCode: string | null;
  readonly activeRevisionId: string | null;
  readonly txtValue: string | null;
  readonly parentSpfAfter: string | null;
  readonly lastVerifiedAt: string | null;
  readonly pendingAgeSeconds: number | null;
  readonly sourceCount: number | null;
  readonly packedLength: number | null;
  readonly lookupCountBefore: number | null;
  readonly lookupCountAfter: number | null;
  readonly voidLookupCount: number | null;
  readonly stagedExit: HostedSpfStagedExit | null;
}

export interface HostedSpfService {
  load(tenantId: string, policyDomain: string): Promise<HostedSpfView | null>;
  preview(input: {
    readonly tenantId: string;
    readonly policyDomain: string;
    readonly automatic: true;
  }): Promise<HostedSpfPreview>;
  publish(input: {
    readonly tenantId: string;
    readonly policyDomain: string;
    readonly operationId: string;
    readonly automatic?: boolean;
    readonly expectedProposalDigest?: string;
    readonly sourceCidrs?: readonly string[];
    readonly parentSpfRecords?: readonly string[];
    readonly graphNodes?: readonly HostedSpfGraphNode[];
    readonly actor: string;
  }): Promise<HostedSpfView>;
  stageExit(
    tenantId: string,
    policyDomain: string,
    actor: string,
    now?: Date,
  ): Promise<{ readonly portableRecord: string; readonly cleanupAfter: string }>;
}

export class HostedSpfPublicationError extends Error {
  constructor(readonly code: string) {
    super(`Hosted SPF publication failed: ${code}`);
  }
}

export function createD1HostedSpfService(options: {
  readonly database: D1Database;
  readonly reportingDomain: string;
  readonly resolver?: Resolver;
  readonly publisher: HostedSpfExactValueRpc;
}): HostedSpfService {
  const reportingDomain = requiredDomain(options.reportingDomain);
  return {
    async load(tenantId, policyDomain) {
      const row = await loadView(
        options.database,
        requiredTenant(tenantId),
        requiredDomain(policyDomain),
      );
      return row === null ? null : viewFromRow(row, policyDomain);
    },
    async preview(input) {
      const { tenantId, policyDomain, persistedTarget, targetName, activeBeforeRequest } =
        await prepareTargetContext(
          options.database,
          input.tenantId,
          input.policyDomain,
          reportingDomain,
        );
      if (!options.resolver) throw new HostedSpfPublicationError("unavailable");
      if (activeBeforeRequest && activeBeforeRequest.automatic !== 1) {
        throw new HostedSpfValidationError("Manual target cannot refresh automatically");
      }
      if (persistedTarget) {
        const pending = await pendingAutomaticRevision(
          options.database,
          tenantId,
          targetName,
          null,
        );
        if (pending && pending.active_revision_id === null) {
          const sourceCidrs = sourceCidrsFromJson(pending.source_cidrs_json);
          const dynamic = pending.graph_lookup_count_before > 0;
          const proposalDigest = await proposalDigestFor({
            targetName,
            txtValue: pending.txt_value,
            before: pending.parent_spf_before,
            after: pending.parent_spf_after,
            graphProofSha256: pending.graph_proof_sha256,
          });
          return {
            policyDomain,
            targetName,
            txtValue: pending.txt_value,
            parentSpfBefore: pending.parent_spf_before,
            parentSpfAfter: pending.parent_spf_after,
            sourceCidrs,
            sourceCount: sourceCidrs.length,
            packedLength: new TextEncoder().encode(pending.txt_value).byteLength,
            ttl: 300,
            lookupCountBefore: dynamic
              ? null
              : nonNegativeIntegerOrNull(pending.graph_lookup_count_before),
            lookupCountAfter: dynamic
              ? null
              : nonNegativeIntegerOrNull(pending.graph_lookup_count_after),
            voidLookupCount: dynamic
              ? null
              : nonNegativeIntegerOrNull(pending.graph_void_lookup_count),
            currentTxtValue: activeBeforeRequest?.txt_value ?? null,
            txtChanged: activeBeforeRequest?.txt_value !== pending.txt_value,
            proposalDigest,
          };
        }
      }
      const { proposal, proof, packed } = await resolveHostedSpf(
        options.resolver,
        policyDomain,
        targetName,
        activeBeforeRequest,
      );
      const dynamic = proof.lookupCountBefore > 0;
      const proposalDigest = await proposalDigestFor({
        targetName,
        txtValue: packed.txtValue,
        before: proposal.before,
        after: proposal.after,
        graphProofSha256: proof.graphProofSha256,
      });
      return {
        policyDomain,
        targetName,
        txtValue: packed.txtValue,
        parentSpfBefore: proposal.before,
        parentSpfAfter: proposal.after,
        sourceCidrs: packed.sourceCidrs,
        sourceCount: packed.sourceCidrs.length,
        packedLength: new TextEncoder().encode(packed.txtValue).byteLength,
        ttl: packed.ttl,
        lookupCountBefore: dynamic ? null : proof.lookupCountBefore,
        lookupCountAfter: dynamic ? null : proof.lookupCountAfter,
        voidLookupCount: dynamic ? null : proof.voidLookupCount,
        currentTxtValue: activeBeforeRequest?.txt_value ?? null,
        txtChanged: activeBeforeRequest?.txt_value !== packed.txtValue,
        proposalDigest,
      };
    },
    async publish(input) {
      const operationId = requiredOperationId(input.operationId);
      const actor = requiredActor(input.actor);
      const { tenantId, policyDomain, persistedTarget, targetName, activeBeforeRequest } =
        await prepareTargetContext(
          options.database,
          input.tenantId,
          input.policyDomain,
          reportingDomain,
        );
      let resolved;
      if (input.automatic) {
        if (!options.resolver) throw new HostedSpfPublicationError("unavailable");
        if (activeBeforeRequest && activeBeforeRequest.automatic !== 1)
          throw new HostedSpfValidationError("Manual target cannot refresh automatically");
        // A published RPC may still be waiting for DNS verification. Resume its
        // exact fingerprint even if provider records changed in the meantime.
        // The first publication has no active revision and a UI retry supplies a new ID.
        if (persistedTarget) {
          const pending = await pendingAutomaticRevision(
            options.database,
            tenantId,
            targetName,
            operationId,
          );
          if (pending) {
            if (input.expectedProposalDigest !== undefined) {
              const digest = await proposalDigestFor({
                targetName,
                txtValue: pending.txt_value,
                before: pending.parent_spf_before,
                after: pending.parent_spf_after,
                graphProofSha256: pending.graph_proof_sha256,
              });
              if (input.expectedProposalDigest !== digest) {
                throw new HostedSpfPublicationError("preview-stale");
              }
            }
            return applyRevision(pending.revision_id, pending.txt_value);
          }
        }
        resolved = await resolveHostedSpf(
          options.resolver,
          policyDomain,
          targetName,
          activeBeforeRequest,
        );
      } else {
        const proposal = proposalForCurrentParent(
          input.parentSpfRecords ?? [],
          targetName,
          activeBeforeRequest,
        );
        const proof = await proveHostedSpfGraph({
          root: policyDomain,
          nodes: graphNodesForProposal(
            input.graphNodes ?? [],
            policyDomain,
            targetName,
            input.parentSpfRecords ?? [],
            proposal,
          ),
        });
        resolved = { proposal, proof, packed: packHostedSpfCidrs(input.sourceCidrs ?? []) };
      }
      const { proposal, proof, packed } = resolved;
      if (input.expectedProposalDigest !== undefined) {
        const digest = await proposalDigestFor({
          targetName,
          txtValue: packed.txtValue,
          before: proposal.before,
          after: proposal.after,
          graphProofSha256: proof.graphProofSha256,
        });
        if (input.expectedProposalDigest !== digest) {
          throw new HostedSpfPublicationError("preview-stale");
        }
      }
      if (input.automatic && activeBeforeRequest?.txt_value === packed.txtValue) {
        const view = await loadView(options.database, tenantId, policyDomain);
        if (view?.status === "active") return viewFromRow(view, policyDomain);
      }
      const txtSha256 = await sha256(packed.txtValue);
      const now = new Date().toISOString();

      const existing = await options.database
        .prepare(
          `SELECT target_id, txt_sha256, parent_spf_before, parent_spf_after, graph_proof_sha256
             FROM hosted_spf_revision WHERE tenant_id = ? AND revision_id = ?`,
        )
        .bind(tenantId, operationId)
        .first<ExistingRevisionRow>();
      if (existing === null) {
        const active = await activeRevision(options.database, tenantId, policyDomain);
        await options.database.batch([
          options.database
            .prepare(
              `INSERT INTO hosted_spf_target
                 (tenant_id, target_id, policy_domain, desired_revision_id, active_revision_id,
                  status, created_at, updated_at, last_verified_at, stale_at, failure_code)
               VALUES (?, ?, ?, ?, NULL, 'pending', ?, ?, NULL, NULL, NULL)
               ON CONFLICT (tenant_id, policy_domain) DO UPDATE SET
                 desired_revision_id = excluded.desired_revision_id,
                 status = 'pending', updated_at = excluded.updated_at,
                 stale_at = NULL, failure_code = NULL`,
            )
            .bind(tenantId, targetName, policyDomain, operationId, now, now),
          options.database
            .prepare(
              `INSERT INTO hosted_spf_revision
                 (tenant_id, revision_id, target_id, source_cidrs_json, txt_value, txt_sha256, ttl,
                  parent_spf_before, parent_spf_after, graph_proof_sha256,
                  graph_lookup_count_before, graph_lookup_count_after, graph_void_lookup_count,
                  previous_active_revision_id, requested_at, requested_by, automatic)
               VALUES (?, ?, ?, ?, ?, ?, 300, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .bind(
              tenantId,
              operationId,
              targetName,
              JSON.stringify(packed.sourceCidrs),
              packed.txtValue,
              txtSha256,
              proposal.before,
              proposal.after,
              proof.graphProofSha256,
              proof.lookupCountBefore,
              proof.lookupCountAfter,
              proof.voidLookupCount,
              active?.revision_id ?? null,
              now,
              actor,
              input.automatic ? 1 : 0,
            ),
          changeStatement(options.database, {
            tenantId,
            targetName,
            revisionId: operationId,
            action: "request",
            outcome: "accepted",
            actor,
            at: now,
            failureCode: null,
          }),
        ]);
      } else {
        if (
          existing.target_id !== targetName ||
          existing.txt_sha256 !== txtSha256 ||
          existing.parent_spf_before !== proposal.before ||
          existing.parent_spf_after !== proposal.after ||
          existing.graph_proof_sha256 !== proof.graphProofSha256
        ) {
          throw new HostedSpfPublicationError("conflicting-operation-reuse");
        }
        const existingView = await loadView(options.database, tenantId, policyDomain);
        if (
          existingView?.status === "active" &&
          existingView.active_revision_id === operationId &&
          existingView.txt_value === packed.txtValue
        ) {
          return viewFromRow(existingView, policyDomain);
        }
      }

      return applyRevision(operationId, packed.txtValue);

      async function applyRevision(operationId: string, txtValue: string): Promise<HostedSpfView> {
        const active = await activeRevision(options.database, tenantId, policyDomain);
        const result = await options.publisher
          .applyExactValue({
            operationId,
            tenantId,
            name: targetName,
            type: "TXT",
            expectedCurrent: active?.txt_value === undefined ? [] : [active.txt_value],
            proposed: [txtValue],
          })
          .catch(() => ({ status: "unavailable" as const }));
        if (result.status !== "verified" && result.status !== "already-verified") {
          await markPublicationFailure(options.database, {
            tenantId,
            targetName,
            revisionId: operationId,
            actor,
            failureCode: result.status,
            detail: "Exact-value publication did not verify.",
            retryable: result.status === "unavailable",
          });
          throw new HostedSpfPublicationError(result.status);
        }

        const readBack = await options.publisher
          .readBack({ name: targetName, type: "TXT" })
          .catch(() => ({ status: "unavailable" as const }));
        const readBackFailure =
          readBack.status !== "verified"
            ? `read-back-${readBack.status}`
            : sameValues(readBack.values, [txtValue])
              ? null
              : "read-back-mismatch";
        if (readBackFailure !== null) {
          const restore =
            input.automatic && active && active.txt_value !== txtValue ? active : null;
          await markPublicationFailure(options.database, {
            tenantId,
            targetName,
            revisionId: operationId,
            actor,
            failureCode: readBackFailure,
            detail:
              readBackFailure === "read-back-mismatch"
                ? "Exact-value DNS read-back did not match the proposed record."
                : "Exact-value DNS read-back did not verify.",
            retryable: restore !== null || readBackFailure === "read-back-unavailable",
          });
          if (restore) {
            // Compare against the exact attempted value so a concurrent edit cannot be overwritten.
            let restored = false;
            try {
              const rollback = await options.publisher.applyExactValue({
                operationId: ulid(),
                tenantId,
                name: targetName,
                type: "TXT",
                expectedCurrent: [txtValue],
                proposed: [restore.txt_value],
              });
              // A previous rollback may have restored DNS before its verification failed.
              if (
                rollback.status === "verified" ||
                rollback.status === "already-verified" ||
                rollback.status === "stale-current"
              ) {
                const verified = await options.publisher.readBack({
                  name: targetName,
                  type: "TXT",
                });
                restored =
                  verified.status === "verified" &&
                  sameValues(verified.values, [restore.txt_value]);
              }
            } catch {
              restored = false;
            }
            const at = new Date().toISOString();
            await options.database.batch([
              changeStatement(options.database, {
                tenantId,
                targetName,
                revisionId: operationId,
                action: "rollback",
                outcome: restored ? "succeeded" : "failed",
                actor,
                at,
                failureCode: restored ? null : "rollback-unverified",
              }),
              options.database
                .prepare(
                  "UPDATE hosted_spf_target SET status=?,failure_code=?,updated_at=?,desired_revision_id=CASE WHEN ? THEN active_revision_id ELSE desired_revision_id END WHERE tenant_id=? AND target_id=? AND desired_revision_id=?",
                )
                .bind(
                  restored ? "rollback" : "pending",
                  restored ? readBackFailure : "rollback-unverified",
                  at,
                  restored ? 1 : 0,
                  tenantId,
                  targetName,
                  operationId,
                ),
            ]);
          }
          throw new HostedSpfPublicationError(readBackFailure);
        }

        const completedAt = new Date().toISOString();
        await options.database.batch([
          options.database
            .prepare(
              `UPDATE hosted_spf_revision SET activated_at = ?, authoritative_verified_at = ?,
               recursive_verified_at = ?, provider_version = 'exact-value-rpc',
               failure_code = NULL, failure_detail = NULL
             WHERE tenant_id = ? AND revision_id = ?`,
            )
            .bind(completedAt, completedAt, completedAt, tenantId, operationId),
          options.database
            .prepare(
              `UPDATE hosted_spf_target SET active_revision_id = ?, status = 'active',
               failure_code = NULL, last_verified_at = ?, updated_at = ?
             WHERE tenant_id = ? AND target_id = ? AND desired_revision_id = ?`,
            )
            .bind(operationId, completedAt, completedAt, tenantId, targetName, operationId),
          changeStatement(options.database, {
            tenantId,
            targetName,
            revisionId: operationId,
            action: "activate",
            outcome: "succeeded",
            actor,
            at: completedAt,
            failureCode: null,
          }),
        ]);
        const view = await loadView(options.database, tenantId, policyDomain);
        if (view === null) throw new HostedSpfPublicationError("state-unavailable");
        return viewFromRow(view, policyDomain);
      }
    },
    async stageExit(tenantIdValue, policyDomainValue, actorValue, now = new Date()) {
      const tenantId = requiredTenant(tenantIdValue);
      const policyDomain = requiredDomain(policyDomainValue);
      const actor = requiredActor(actorValue);
      const active = await activeRevision(options.database, tenantId, policyDomain);
      if (active === null) throw new HostedSpfValidationError("Hosted SPF has no active record");
      const stagedAt = now.toISOString();
      const cleanupAfter = new Date(now.getTime() + EXIT_GRACE_MS).toISOString();
      await options.database.batch([
        options.database
          .prepare(
            `INSERT INTO hosted_spf_change
               (tenant_id, target_id, revision_id, action, outcome, actor, occurred_at)
             SELECT ?, ?, ?, 'freeze', 'accepted', ?, ?
             WHERE NOT EXISTS (
               SELECT 1 FROM hosted_spf_portability_bundle
               WHERE tenant_id = ? AND target_id = ?
             )`,
          )
          .bind(
            tenantId,
            active.target_id,
            active.revision_id,
            actor,
            stagedAt,
            tenantId,
            active.target_id,
          ),
        options.database
          .prepare(
            `INSERT INTO hosted_spf_portability_bundle
               (tenant_id, target_id, portable_record, staged_at, cleanup_after)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT (tenant_id, target_id) DO NOTHING`,
          )
          .bind(
            tenantId,
            active.target_id,
            active.automatic ? active.parent_spf_before : active.txt_value,
            stagedAt,
            cleanupAfter,
          ),
      ]);
      const row = await options.database
        .prepare(
          `SELECT portable_record, cleanup_after FROM hosted_spf_portability_bundle
           WHERE tenant_id = ? AND target_id = ?`,
        )
        .bind(tenantId, active.target_id)
        .first<{ portable_record: string; cleanup_after: string }>();
      if (row === null) throw new HostedSpfPublicationError("exit-state-unavailable");
      return { portableRecord: row.portable_record, cleanupAfter: row.cleanup_after };
    },
  };
}

interface HostedSpfViewRow {
  readonly automatic: number | null;
  readonly policy_domain: string;
  readonly target_id: string;
  readonly status: HostedSpfView["status"];
  readonly failure_code: string | null;
  readonly active_revision_id: string | null;
  readonly txt_value: string | null;
  readonly parent_spf_after: string | null;
  readonly last_verified_at: string | null;
  readonly updated_at: string;
  readonly source_cidrs_json: string | null;
  readonly graph_lookup_count_before: number | null;
  readonly graph_lookup_count_after: number | null;
  readonly graph_void_lookup_count: number | null;
  readonly exit_portable_record: string | null;
  readonly exit_staged_at: string | null;
  readonly exit_cleanup_after: string | null;
}

interface PendingAutomaticRevisionRow {
  readonly revision_id: string;
  readonly active_revision_id: string | null;
  readonly txt_value: string;
  readonly parent_spf_before: string;
  readonly parent_spf_after: string;
  readonly source_cidrs_json: string;
  readonly graph_proof_sha256: string;
  readonly graph_lookup_count_before: number;
  readonly graph_lookup_count_after: number;
  readonly graph_void_lookup_count: number;
}

interface ExistingRevisionRow {
  readonly target_id: string;
  readonly txt_sha256: string;
  readonly parent_spf_before: string;
  readonly parent_spf_after: string;
  readonly graph_proof_sha256: string;
}

interface ActiveRevisionRow {
  readonly automatic: number;
  readonly target_id: string;
  readonly revision_id: string;
  readonly txt_value: string;
  readonly parent_spf_before: string;
  readonly parent_spf_after: string;
}

async function prepareTargetContext(
  database: D1Database,
  tenantIdValue: string,
  policyDomainValue: string,
  reportingDomain: string,
) {
  const tenantId = requiredTenant(tenantIdValue);
  const policyDomain = requiredDomain(policyDomainValue);
  const monitored = await database
    .prepare(
      "SELECT 1 AS present FROM monitored_domain WHERE tenant_id = ? AND domain = ? AND is_active = 1",
    )
    .bind(tenantId, policyDomain)
    .first<{ present: number }>();
  if (monitored?.present !== 1) {
    throw new HostedSpfValidationError("Hosted SPF domain is not active");
  }
  const persistedTarget = await database
    .prepare("SELECT target_id FROM hosted_spf_target WHERE tenant_id = ? AND policy_domain = ?")
    .bind(tenantId, policyDomain)
    .first<{ target_id: string }>();
  if (persistedTarget !== null && !isHostedTargetName(persistedTarget.target_id, reportingDomain)) {
    throw new HostedSpfPublicationError("target-boundary");
  }
  if (persistedTarget !== null) {
    const exiting = await database
      .prepare(
        `SELECT 1 AS exiting
           FROM hosted_spf_portability_bundle
          WHERE tenant_id = ? AND target_id = ? AND cleaned_at IS NULL
          LIMIT 1`,
      )
      .bind(tenantId, persistedTarget.target_id)
      .first<{ exiting: number }>();
    if (exiting?.exiting === 1) {
      throw new HostedSpfValidationError("Hosted SPF target is exiting and edits are disabled");
    }
  }
  const targetName =
    persistedTarget?.target_id ??
    (await reserveTargetName(database, tenantId, policyDomain, reportingDomain));
  const activeBeforeRequest = await activeRevision(database, tenantId, policyDomain);
  return { tenantId, policyDomain, persistedTarget, targetName, activeBeforeRequest };
}

function pendingAutomaticRevision(
  database: D1Database,
  tenantId: string,
  targetName: string,
  operationId: string | null,
) {
  return database
    .prepare(
      `SELECT r.revision_id, t.active_revision_id, r.txt_value, r.parent_spf_before,
              r.parent_spf_after, r.source_cidrs_json, r.graph_proof_sha256,
              r.graph_lookup_count_before, r.graph_lookup_count_after, r.graph_void_lookup_count
       FROM hosted_spf_target t
       JOIN hosted_spf_revision r ON r.tenant_id = t.tenant_id AND r.target_id = t.target_id
         AND r.revision_id = t.desired_revision_id
       WHERE t.tenant_id = ? AND t.target_id = ? AND t.status = 'pending'
         AND r.automatic = 1 AND r.previous_active_revision_id IS t.active_revision_id
         AND (t.active_revision_id IS NULL OR r.revision_id = ?)`,
    )
    .bind(tenantId, targetName, operationId ?? "")
    .first<PendingAutomaticRevisionRow>();
}

function proposalDigestFor(input: {
  readonly targetName: string;
  readonly txtValue: string;
  readonly before: string;
  readonly after: string;
  readonly graphProofSha256: string;
}): Promise<string> {
  return sha256(
    JSON.stringify({
      targetName: input.targetName,
      txtValue: input.txtValue,
      before: input.before,
      after: input.after,
      graphProofSha256: input.graphProofSha256,
    }),
  );
}

function loadView(database: D1Database, tenantId: string, policyDomain: string) {
  return database
    .prepare(
      `SELECT target.policy_domain, target.target_id, target.status, target.failure_code,
              target.active_revision_id, revision.txt_value, revision.parent_spf_after,
              target.last_verified_at, target.updated_at, revision.source_cidrs_json,
              revision.automatic, revision.graph_lookup_count_before, revision.graph_lookup_count_after,
              revision.graph_void_lookup_count,
              bundle.portable_record AS exit_portable_record,
              bundle.staged_at AS exit_staged_at,
              bundle.cleanup_after AS exit_cleanup_after
       FROM hosted_spf_target AS target
       LEFT JOIN hosted_spf_revision AS revision
         ON revision.tenant_id = target.tenant_id
        AND revision.revision_id = target.active_revision_id
       LEFT JOIN hosted_spf_portability_bundle AS bundle
         ON bundle.tenant_id = target.tenant_id
        AND bundle.target_id = target.target_id
        AND bundle.cleaned_at IS NULL
       WHERE target.tenant_id = ? AND target.policy_domain = ?
         AND (target.desired_revision_id IS NOT NULL OR target.active_revision_id IS NOT NULL)`,
    )
    .bind(tenantId, policyDomain)
    .first<HostedSpfViewRow>();
}

function activeRevision(database: D1Database, tenantId: string, policyDomain: string) {
  return database
    .prepare(
      `SELECT target.target_id, revision.revision_id,revision.automatic, revision.txt_value,
              revision.parent_spf_before, revision.parent_spf_after
       FROM hosted_spf_target AS target
       INNER JOIN hosted_spf_revision AS revision
         ON revision.tenant_id = target.tenant_id
        AND revision.revision_id = target.active_revision_id
       WHERE target.tenant_id = ? AND target.policy_domain = ?`,
    )
    .bind(tenantId, policyDomain)
    .first<ActiveRevisionRow>();
}

function proposalForCurrentParent(
  records: readonly string[],
  targetName: string,
  active: ActiveRevisionRow | null,
): HostedSpfTailProposal {
  const currentParent = records.length === 1 ? records[0] : undefined;
  if (currentParent !== undefined && active?.parent_spf_after === currentParent) {
    return { before: active.parent_spf_before, after: active.parent_spf_after };
  }
  return proposeHostedSpfTail(records, targetName);
}

function graphNodesForProposal(
  nodes: readonly HostedSpfGraphNode[],
  policyDomain: string,
  targetName: string,
  parentRecords: readonly string[],
  proposal: HostedSpfTailProposal,
): readonly HostedSpfGraphNode[] {
  const currentParent = parentRecords.length === 1 ? parentRecords[0] : undefined;
  const customerGraphNodes = nodes.filter(
    (node) => node.domain.trim().toLowerCase().replace(/\.$/u, "") !== targetName,
  );
  const rootNodes = customerGraphNodes.filter(
    (node) => node.domain.trim().toLowerCase().replace(/\.$/u, "") === policyDomain,
  );
  const root = rootNodes[0];
  if (
    currentParent === undefined ||
    rootNodes.length !== 1 ||
    root === undefined ||
    root.records.length !== 1 ||
    root.records[0] !== currentParent
  ) {
    throw new HostedSpfValidationError("Hosted SPF graph does not match the current parent record");
  }
  return customerGraphNodes.map((node) =>
    node === root ? { ...node, records: [proposal.before] } : node,
  );
}

function viewFromRow(row: HostedSpfViewRow, expectedDomain: string): HostedSpfView {
  if (row.policy_domain !== requiredDomain(expectedDomain)) {
    throw new HostedSpfPublicationError("domain-boundary");
  }
  // Dynamic mechanisms left in the parent depend on the sender. Their
  // transitive DNS cost is unknown until evaluation.
  const dynamic = row.automatic === 1 && (row.graph_lookup_count_before ?? 0) > 0;
  const activeProjection =
    row.active_revision_id === null || row.source_cidrs_json === null || row.txt_value === null
      ? null
      : {
          sourceCount: sourceCountFromJson(row.source_cidrs_json),
          packedLength: new TextEncoder().encode(row.txt_value).byteLength,
          lookupCountBefore: dynamic
            ? null
            : nonNegativeIntegerOrNull(row.graph_lookup_count_before),
          lookupCountAfter: dynamic ? null : nonNegativeIntegerOrNull(row.graph_lookup_count_after),
          voidLookupCount: dynamic ? null : nonNegativeIntegerOrNull(row.graph_void_lookup_count),
        };
  return {
    policyDomain: row.policy_domain,
    targetName: row.target_id,
    status: row.status,
    failureCode: row.failure_code,
    activeRevisionId: row.active_revision_id,
    txtValue: row.txt_value,
    parentSpfAfter: row.parent_spf_after,
    lastVerifiedAt: row.last_verified_at,
    pendingAgeSeconds: pendingAgeSeconds(row.status, row.updated_at),
    sourceCount: activeProjection?.sourceCount ?? null,
    packedLength: activeProjection?.packedLength ?? null,
    lookupCountBefore: activeProjection?.lookupCountBefore ?? null,
    lookupCountAfter: activeProjection?.lookupCountAfter ?? null,
    voidLookupCount: activeProjection?.voidLookupCount ?? null,
    stagedExit:
      row.exit_portable_record !== null &&
      row.exit_staged_at !== null &&
      row.exit_cleanup_after !== null
        ? {
            portableRecord: row.exit_portable_record,
            stagedAt: row.exit_staged_at,
            cleanupAfter: row.exit_cleanup_after,
          }
        : null,
  };
}

function sourceCidrsFromJson(value: string): readonly string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) && parsed.every((item) => typeof item === "string") ? parsed : [];
  } catch {
    return [];
  }
}

function sourceCountFromJson(value: string): number | null {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) && parsed.every((item) => typeof item === "string")
      ? parsed.length
      : null;
  } catch {
    return null;
  }
}

function nonNegativeIntegerOrNull(value: number | null): number | null {
  return value !== null && Number.isInteger(value) && value >= 0 ? value : null;
}

function pendingAgeSeconds(status: HostedSpfView["status"], updatedAt: string): number | null {
  if (status !== "pending") return null;
  const updatedAtMs = Date.parse(updatedAt);
  if (!Number.isFinite(updatedAtMs)) return null;
  return Math.max(0, Math.floor((Date.now() - updatedAtMs) / 1_000));
}

function changeStatement(
  database: D1Database,
  input: {
    readonly tenantId: string;
    readonly targetName: string;
    readonly revisionId: string;
    readonly action: "request" | "publish" | "activate" | "rollback";
    readonly outcome: "accepted" | "failed" | "succeeded";
    readonly actor: string;
    readonly at: string;
    readonly failureCode: string | null;
  },
) {
  return database
    .prepare(
      `INSERT INTO hosted_spf_change
         (tenant_id, target_id, revision_id, action, outcome, actor, occurred_at, failure_code)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      input.tenantId,
      input.targetName,
      input.revisionId,
      input.action,
      input.outcome,
      input.actor,
      input.at,
      input.failureCode,
    );
}

async function markPublicationFailure(
  database: D1Database,
  input: {
    readonly tenantId: string;
    readonly targetName: string;
    readonly revisionId: string;
    readonly actor: string;
    readonly failureCode: string;
    readonly detail: string;
    readonly retryable: boolean;
  },
): Promise<void> {
  const completedAt = new Date().toISOString();
  await database.batch([
    database
      .prepare(
        `UPDATE hosted_spf_target SET status = ?, failure_code = ?, updated_at = ?
         WHERE tenant_id = ? AND target_id = ? AND desired_revision_id = ?`,
      )
      .bind(
        input.retryable ? "pending" : "failed",
        input.failureCode,
        completedAt,
        input.tenantId,
        input.targetName,
        input.revisionId,
      ),
    database
      .prepare(
        `UPDATE hosted_spf_revision SET failure_code = ?, failure_detail = ?
         WHERE tenant_id = ? AND revision_id = ?`,
      )
      .bind(input.failureCode, input.detail, input.tenantId, input.revisionId),
    changeStatement(database, {
      tenantId: input.tenantId,
      targetName: input.targetName,
      revisionId: input.revisionId,
      action: "publish",
      outcome: "failed",
      actor: input.actor,
      at: completedAt,
      failureCode: input.failureCode,
    }),
  ]);
}

function randomTargetName(reportingDomain: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  const label = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `h-${label}._spf.${reportingDomain}`;
}

async function reserveTargetName(
  database: D1Database,
  tenantId: string,
  policyDomain: string,
  reportingDomain: string,
): Promise<string> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const candidate = randomTargetName(reportingDomain);
    const now = new Date().toISOString();
    await database
      .prepare(
        `INSERT INTO hosted_spf_target
           (tenant_id, target_id, policy_domain, desired_revision_id, active_revision_id,
            status, created_at, updated_at, last_verified_at, stale_at, failure_code)
         VALUES (?, ?, ?, NULL, NULL, 'pending', ?, ?, NULL, NULL, NULL)
         ON CONFLICT DO NOTHING`,
      )
      .bind(tenantId, candidate, policyDomain, now, now)
      .run();
    const reserved = await database
      .prepare("SELECT target_id FROM hosted_spf_target WHERE tenant_id = ? AND policy_domain = ?")
      .bind(tenantId, policyDomain)
      .first<{ target_id: string }>();
    if (reserved !== null) {
      if (!isHostedTargetName(reserved.target_id, reportingDomain)) {
        throw new HostedSpfPublicationError("target-boundary");
      }
      return reserved.target_id;
    }
  }
  throw new HostedSpfPublicationError("target-allocation-conflict");
}

function isHostedTargetName(targetName: string, reportingDomain: string): boolean {
  return new RegExp(`^h-[0-9a-f]{24}\\._spf\\.${escapeRegExp(reportingDomain)}$`, "u").test(
    targetName,
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function sameValues(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function requiredTenant(value: string): string {
  const tenant = value.trim();
  if (tenant === "") throw new HostedSpfValidationError("Hosted SPF tenant is invalid");
  return tenant;
}

function requiredDomain(value: string): string {
  const domain = parseDomain(value, { minLabels: 2 });
  if (domain === null) throw new HostedSpfValidationError("Hosted SPF domain is invalid");
  return domain;
}

function requiredOperationId(value: string): string {
  if (!OPERATION_ID_PATTERN.test(value)) {
    throw new HostedSpfValidationError("Hosted SPF operation id is invalid");
  }
  return value;
}

function requiredActor(value: string): string {
  const actor = value.trim();
  if (actor === "" || actor.length > 253) {
    throw new HostedSpfValidationError("Hosted SPF actor is invalid");
  }
  return actor;
}

export async function refreshHostedSpf(
  database: D1Database,
  tenantId: string,
  service: HostedSpfService,
) {
  const cutoff = new Date(Date.now() - REFRESH_LOCK_MS).toISOString();
  const batchSize = 10;
  let failures = 0;
  // Publication changes updated_at and eligibility. Page on the stable tenant-local domain instead.
  let after: string = "";
  for (;;) {
    const rows = await database
      .prepare(
        `SELECT t.policy_domain, CASE WHEN t.status='pending' THEN t.desired_revision_id END AS resume_id
       FROM hosted_spf_target t
       JOIN hosted_spf_revision r ON t.tenant_id=r.tenant_id AND t.active_revision_id=r.revision_id
       JOIN monitored_domain d ON d.tenant_id=t.tenant_id AND d.domain=t.policy_domain
       WHERE t.tenant_id=? AND r.automatic=1 AND d.is_active=1
         AND (t.status IN ('active','failed','stale','rollback')
           OR (t.status='pending' AND (t.failure_code IS NOT NULL OR t.updated_at <= ?)
             AND EXISTS (
               SELECT 1 FROM hosted_spf_revision pending
               WHERE pending.tenant_id=t.tenant_id AND pending.target_id=t.target_id
                 AND pending.revision_id=t.desired_revision_id AND pending.automatic=1
             )))
         AND NOT EXISTS (
           SELECT 1 FROM hosted_spf_portability_bundle b
           WHERE b.tenant_id=t.tenant_id AND b.target_id=t.target_id AND b.cleaned_at IS NULL
         )
       AND t.policy_domain > ? ORDER BY t.policy_domain LIMIT ?`,
      )
      .bind(tenantId, cutoff, after, batchSize)
      .all<{ policy_domain: string; resume_id: string | null }>();
    for (const { policy_domain: policyDomain, resume_id } of rows.results) {
      try {
        await service.publish({
          tenantId,
          policyDomain,
          automatic: true,
          operationId: resume_id ?? ulid(),
          actor: "scheduled-refresh",
        });
      } catch {
        failures++;
      }
      after = policyDomain;
    }
    if (rows.results.length < batchSize) break;
  }
  if (failures) throw new HostedSpfPublicationError("refresh-failed");
}
