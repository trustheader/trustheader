import { prepareTenantScoped, type TenantDatabase } from "../../data/tenant";
import { MAX_INBOUND_QUALITY_CHANNELS } from "../../shared/inbound-quality";
import { createD1InboundAssessabilityStore } from "./verdict-quality";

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
  channel_id?: string;
}

/** A present-time route invalidates evidence from an older route; no latest-state relabelling. */
export async function loadInboundQuality(
  database: TenantDatabase,
  tenantId: string,
): Promise<InboundQuality> {
  const channelsResult = await prepareTenantScoped(
    database,
    tenantId,
    `SELECT tenant_id, channel_id FROM inbound_channel_v2 WHERE tenant_id = ? AND opt_in_state = 'enabled' ORDER BY channel_id LIMIT ?`,
    [MAX_INBOUND_QUALITY_CHANNELS],
  ).all();
  const store = createD1InboundAssessabilityStore(database);
  const channels: InboundChannelQuality[] = [];
  for (const row of channelsResult.results) {
    if (
      row === null ||
      typeof row !== "object" ||
      (row as QualityRow).tenant_id !== tenantId ||
      typeof (row as QualityRow).channel_id !== "string"
    )
      throw new Error("inbound channel crossed tenant boundary");
    const channelId = (row as QualityRow).channel_id as string;
    const state = await store.loadChannel(tenantId, channelId);
    const excluded = state.status !== "assessable";
    channels.push({
      channelId,
      status: state.status,
      assessedAt:
        excluded && state.assessedAt === new Date(0).toISOString() ? null : state.assessedAt,
      reason: state.reason,
      remediation: state.remediation,
      exclusion: { fromScores: excluded, fromRates: excluded, visible: true },
    });
  }
  // Only the displayed details are capped. Count every enabled channel, including
  // those without evidence or a current assessment on an active receiving route.
  const totals = await prepareTenantScoped(
    database,
    tenantId,
    `WITH enabled AS (
       SELECT channel.tenant_id, channel.channel_id,
              CASE WHEN state.status = 'assessable' AND domain.is_active = 1
                     AND julianday(state.assessed_at) >= julianday(route.updated_at)
                   THEN route.updated_at END AS eligible_since
       FROM inbound_channel_v2 AS channel
       LEFT JOIN inbound_channel_assessability AS state
         ON state.tenant_id = channel.tenant_id AND state.channel_id = channel.channel_id
       LEFT JOIN inbound_receiving_route_v2 AS route
         ON route.tenant_id = channel.tenant_id AND route.channel_id = channel.channel_id
       LEFT JOIN monitored_domain AS domain
         ON domain.tenant_id = route.tenant_id AND domain.domain = route.receiving_domain
       WHERE channel.tenant_id = ?1 AND channel.opt_in_state = 'enabled'
     ), observations AS (
       SELECT evidence.tenant_id,
              CASE WHEN julianday(evidence.received_at) >= julianday(enabled.eligible_since)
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
     SELECT tenant_id, outcome, count(*) AS copies, NULL AS assessable
     FROM observations GROUP BY tenant_id, outcome
     UNION ALL
     SELECT tenant_id, 'channels', count(*), count(eligible_since)
     FROM enabled GROUP BY tenant_id`,
  ).all();
  let enabledCount = 0;
  let assessableCount = 0;
  let eligiblePass = 0;
  let eligibleFail = 0;
  let excludedCount = 0;
  for (const entry of totals.results) {
    const row = entry as {
      tenant_id: string;
      outcome: number | null | "channels";
      copies: number;
      assessable: number | null;
    };
    if (row?.tenant_id !== tenantId) throw new Error("inbound evidence crossed tenant boundary");
    if (row.outcome === "channels") {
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
