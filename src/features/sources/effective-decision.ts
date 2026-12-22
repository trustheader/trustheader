import type { SourceDecision } from "./model";

/**
 * The words source_decision and its history hold. Only this file knows them:
 * every other part of the product uses SourceDecision.
 */
export type StoredSourceDecision = "unreviewed" | "approved" | "third-party" | "unauthorized";

const DECISION_BY_STORED_WORD: Readonly<Record<StoredSourceDecision, SourceDecision>> = {
  unreviewed: "uncategorized",
  approved: "authorized",
  "third-party": "forwarder",
  unauthorized: "unauthorized",
};

const STORED_WORD_BY_DECISION: Readonly<Record<SourceDecision, StoredSourceDecision>> = {
  uncategorized: "unreviewed",
  authorized: "approved",
  forwarder: "third-party",
  unauthorized: "unauthorized",
};

export function sourceDecisionFromStored(value: string): SourceDecision {
  if (!Object.hasOwn(DECISION_BY_STORED_WORD, value)) {
    throw new Error("Source decision contains an unknown decision.");
  }
  return DECISION_BY_STORED_WORD[value as StoredSourceDecision];
}

export function storedSourceDecision(decision: SourceDecision): StoredSourceDecision {
  return STORED_WORD_BY_DECISION[decision];
}

/** Reads a decision from a request. Callers may still send the older stored words. */
export function parseSourceDecision(value: unknown): SourceDecision | null {
  if (typeof value !== "string") return null;
  if (Object.hasOwn(STORED_WORD_BY_DECISION, value)) return value as SourceDecision;
  return Object.hasOwn(DECISION_BY_STORED_WORD, value) ? sourceDecisionFromStored(value) : null;
}

/**
 * The one answer to "what did the operator decide about this address?".
 *
 * A decision can be stored for the address (source_decision) or for the named
 * source it belongs to (source_entity_decision). The address decision wins
 * because it is more specific. An uncategorized address is not a decision,
 * so the named source's decision then applies. A named source that is
 * uncategorized or suspicious has not been resolved, so it reads as uncategorized.
 *
 * A source named only by its network (weak = 1) gains unrelated addresses as
 * they appear, so its authorisation is not passed on to them.
 *
 * The fragments use the aliases `decision` (the address row, which also owns
 * the mute, tags and note), `decision_address`, `decision_entity` and
 * `named_decision`.
 */
export function sourceDecisionJoins(tenantColumn: string, addressColumn: string): string {
  return `LEFT JOIN source_decision AS decision
        ON decision.tenant_id = ${tenantColumn}
       AND decision.source_ip = ${addressColumn}
      LEFT JOIN source_entity_address AS decision_address
        ON decision_address.tenant_id = ${tenantColumn}
       AND decision_address.source_ip = ${addressColumn}
      LEFT JOIN source_entity AS decision_entity
        ON decision_entity.tenant_id = decision_address.tenant_id
       AND decision_entity.entity_key = decision_address.entity_key
      LEFT JOIN source_entity_decision AS named_decision
        ON named_decision.tenant_id = decision_entity.tenant_id
       AND named_decision.entity_key = decision_entity.entity_key
       AND (named_decision.decision <> 'authorized' OR decision_entity.weak = 0)`;
}

const DECIDED_DIRECTLY = "COALESCE(decision.decision, 'unreviewed') <> 'unreviewed'";
const DECIDED_BY_NAMED_SOURCE =
  "named_decision.decision IN ('authorized', 'forwarder', 'unauthorized')";

export const EFFECTIVE_SOURCE_DECISION = `CASE
        WHEN decision.decision = 'approved' THEN 'authorized'
        WHEN decision.decision = 'third-party' THEN 'forwarder'
        WHEN ${DECIDED_DIRECTLY} THEN decision.decision
        WHEN ${DECIDED_BY_NAMED_SOURCE} THEN named_decision.decision
        ELSE 'uncategorized'
      END`;

export const EFFECTIVE_SOURCE_DECIDED_AT = effectiveColumn("decided_at");
export const EFFECTIVE_SOURCE_DECIDED_BY = effectiveColumn("decided_by");

function effectiveColumn(column: "decided_at" | "decided_by"): string {
  return `CASE
        WHEN ${DECIDED_DIRECTLY} THEN decision.${column}
        WHEN ${DECIDED_BY_NAMED_SOURCE} THEN named_decision.${column}
        ELSE decision.${column}
      END`;
}
