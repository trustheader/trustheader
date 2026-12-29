import { prepareTenantScoped, type TenantDatabase } from "../../data/tenant";
import { MAX_INBOUND_QUALITY_CHANNELS } from "../../shared/inbound-quality";
import { channelAssessabilityFromRow } from "./verdict-quality";

export interface InboundChannelQuality {
  readonly channelId: string;
  readonly status: "assessable" | "not-assessable" | "unavailable";
  readonly assessedAt: string | null;
  readonly reason: string | null;
  readonly remediation: string | null;
  readonly exclusion: {
    readonly fromScores: boolean;
    readonly fromRates: boolean;
    readonly visible: true;
  };
}

export interface InboundQuality {
  readonly status: "assessable" | "partial" | "unavailable";
  readonly channels: readonly InboundChannelQuality[];
  /** Enabled receiving channels counted in the aggregate but omitted from the detail list. */
  readonly omittedChannelCount?: number;
  readonly eligiblePass: number;
  readonly eligibleFail: number;
  readonly excludedCount: number;
  readonly eligibleObservationRate: number | null;
  readonly tenantScore: number | null;
}

interface QualityRow {
  tenant_id: string;
  channel_id: string | null;
  outcome: number | null | "channels";
  copies: number;
  assessable: number | null;
}

/** A present-time route invalidates evidence from an older route; no latest-state relabelling. */
export async function loadInboundQuality(
  database: TenantDatabase,
  tenantId: string,
): Promise<InboundQuality> {
  // One statement keeps the bounded details and the uncapped aggregate on the same snapshot.
  const snapshot = await prepareTenantScoped(
    database,
    tenantId,
    `WITH enabled AS (
       SELECT channel.tenant_id, channel.channel_id, state.status, state.assessed_at, state.reason,
              route.updated_at AS route_updated_at,
              julianday(state.assessed_at) >= julianday(route.updated_at) AS assessment_current
       FROM inbound_channel_v2 AS channel
       LEFT JOIN inbound_channel_assessability AS state
         ON state.tenant_id = channel.tenant_id AND state.channel_id = channel.channel_id
       LEFT JOIN inbound_receiving_route_v2 AS route
         ON route.tenant_id = channel.tenant_id AND route.channel_id = channel.channel_id
        AND EXISTS (SELECT 1 FROM monitored_domain AS domain
                     WHERE domain.tenant_id = route.tenant_id
                       AND domain.domain = route.receiving_domain AND domain.is_active = 1)
       WHERE channel.tenant_id = ?1 AND channel.opt_in_state = 'enabled'
     ), observations AS (
       SELECT evidence.tenant_id,
              CASE WHEN enabled.status = 'assessable' AND enabled.assessment_current = 1
                AND julianday(evidence.received_at) >= julianday(enabled.route_updated_at)
                AND evidence.quality_status = 'assessable'
                AND evidence.dimensions_json -> '$.arcAuthenticationResults' = '[]'
                AND evidence.dimensions_json -> '$.arcSeals' = '[]'
                AND evidence.dimensions_json -> '$.listIdDomains' = '[]'
                AND json_type(evidence.verdicts_json) = 'array'
              THEN (
                SELECT max(CASE lower(json_extract(v.value,'$.result'))
                  WHEN 'fail' THEN 2 WHEN 'pass' THEN 1 END)
                FROM json_each(evidence.verdicts_json) AS v
                WHERE v.type = 'object' AND lower(json_extract(v.value,'$.method')) = 'dmarc'
              ) END AS outcome
       FROM inbound_evidence AS evidence
       LEFT JOIN enabled
         ON enabled.tenant_id = evidence.tenant_id AND enabled.channel_id = evidence.receiving_channel_id
       WHERE evidence.tenant_id = ?1
     )
     SELECT tenant_id, channel_id, status, assessed_at, reason, route_updated_at, assessment_current,
            NULL AS outcome, NULL AS copies, NULL AS assessable
     FROM (SELECT * FROM enabled ORDER BY channel_id LIMIT ?2)
     UNION ALL
     SELECT tenant_id, NULL, NULL, NULL, NULL, NULL, NULL, outcome, count(*), NULL
     FROM observations GROUP BY tenant_id, outcome
     UNION ALL
     SELECT tenant_id, NULL, NULL, NULL, NULL, NULL, NULL, 'channels', count(*),
            count(CASE WHEN status = 'assessable' AND assessment_current = 1 THEN 1 END)
     FROM enabled GROUP BY tenant_id
     ORDER BY channel_id`,
    [MAX_INBOUND_QUALITY_CHANNELS],
  ).all();
  const channels: InboundChannelQuality[] = [];
  let enabledCount = 0;
  let assessableCount = 0;
  let eligiblePass = 0;
  let eligibleFail = 0;
  let excludedCount = 0;
  for (const entry of snapshot.results) {
    const row = entry as QualityRow;
    if (row?.tenant_id !== tenantId) throw new Error("inbound quality crossed tenant boundary");
    if (row.channel_id !== null) {
      if (typeof row.channel_id !== "string") throw new Error("inbound channel ID is invalid");
      const state = channelAssessabilityFromRow(row, tenantId);
      const excluded = state.status !== "assessable";
      channels.push({
        channelId: row.channel_id,
        status: state.status,
        assessedAt:
          excluded && state.assessedAt === new Date(0).toISOString() ? null : state.assessedAt,
        reason: state.reason,
        remediation: state.remediation,
        exclusion: { fromScores: excluded, fromRates: excluded, visible: true },
      });
    } else if (row.outcome === "channels") {
      enabledCount = row.copies;
      assessableCount = row.assessable ?? 0;
    } else if (row.outcome === 1) eligiblePass += row.copies;
    else if (row.outcome === 2) eligibleFail += row.copies;
    else excludedCount += row.copies;
  }
  const status =
    assessableCount === 0
      ? "unavailable"
      : assessableCount === enabledCount
        ? "assessable"
        : "partial";
  const denominator = eligiblePass + eligibleFail;
  const eligibleObservationRate = denominator === 0 ? null : eligiblePass / denominator;
  const omittedChannelCount = enabledCount - channels.length;
  return {
    status,
    channels,
    ...(channels.length === MAX_INBOUND_QUALITY_CHANNELS && omittedChannelCount > 0
      ? { omittedChannelCount }
      : {}),
    eligiblePass,
    eligibleFail,
    excludedCount,
    eligibleObservationRate,
    tenantScore: status === "assessable" ? eligibleObservationRate : null,
  };
}
