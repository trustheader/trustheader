/**
 * The one answer to "what did the operator decide about this address?".
 *
 * A decision can be stored for the address (source_decision) or for the named
 * source it belongs to (source_entity_decision). The address decision wins
 * because it is more specific. An address marked unreviewed is not a decision,
 * so the named source's decision then applies. A named source that is
 * uncategorized or suspicious has not been resolved, so it reads as unreviewed.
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
        WHEN ${DECIDED_DIRECTLY} THEN decision.decision
        WHEN named_decision.decision = 'authorized' THEN 'approved'
        WHEN named_decision.decision = 'forwarder' THEN 'third-party'
        WHEN named_decision.decision = 'unauthorized' THEN 'unauthorized'
        ELSE 'unreviewed'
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
