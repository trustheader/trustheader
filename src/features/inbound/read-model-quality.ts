import { prepareTenantScoped, type TenantDatabase } from "../../data/tenant";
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
  readonly eligiblePass: number;
  readonly eligibleFail: number;
  readonly excludedCount: number;
  readonly eligibleObservationRate: number | null;
  readonly tenantScore: number | null;
}

interface QualityRow {
  tenant_id: string;
  channel_id?: string;
  received_at?: string;
  quality_status?: string | null;
  verdicts_json?: string;
  dimensions_json?: string;
  route_updated_at?: string | null;
}

/** A present-time route invalidates evidence from an older route; no latest-state relabelling. */
export async function loadInboundQuality(
  database: TenantDatabase,
  tenantId: string,
): Promise<InboundQuality> {
  const channelsResult = await prepareTenantScoped(
    database,
    tenantId,
    `SELECT tenant_id, channel_id FROM inbound_channel_v2 WHERE tenant_id = ? AND opt_in_state = 'enabled' ORDER BY channel_id`,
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
  const evidence = await prepareTenantScoped(
    database,
    tenantId,
    `SELECT evidence.tenant_id, evidence.receiving_channel_id AS channel_id, evidence.received_at,
            evidence.quality_status, evidence.verdicts_json, evidence.dimensions_json,
            route.updated_at AS route_updated_at
       FROM inbound_evidence AS evidence
       LEFT JOIN inbound_receiving_route_v2 AS route
         ON route.tenant_id = evidence.tenant_id AND route.channel_id = evidence.receiving_channel_id
      WHERE evidence.tenant_id = ?`,
  ).all();
  const eligible = new Set(
    channels
      .filter((channel) => channel.status === "assessable")
      .map((channel) => channel.channelId),
  );
  let eligiblePass = 0;
  let eligibleFail = 0;
  let excludedCount = 0;
  for (const entry of evidence.results) {
    if (entry === null || typeof entry !== "object" || (entry as QualityRow).tenant_id !== tenantId)
      throw new Error("inbound evidence crossed tenant boundary");
    const row = entry as QualityRow;
    const dimensions = safeJson(row.dimensions_json);
    // Malformed metadata cannot prove absence of forwarding or list transit.
    const dimensionsValid =
      dimensions !== null && !Array.isArray(dimensions) && typeof dimensions === "object";
    const forwardedOrList =
      !dimensionsValid ||
      ["arcAuthenticationResults", "arcSeals", "listIdDomains"].some((key) => {
        const value = (dimensions as Record<string, unknown>)[key];
        return value !== undefined && (!Array.isArray(value) || value.length > 0);
      });
    const outcome = dmarcOutcome(row.verdicts_json);
    if (
      typeof row.channel_id === "string" &&
      eligible.has(row.channel_id) &&
      row.quality_status === "assessable" &&
      typeof row.received_at === "string" &&
      typeof row.route_updated_at === "string" &&
      Number.isFinite(Date.parse(row.route_updated_at)) &&
      Date.parse(row.received_at) >= Date.parse(row.route_updated_at) &&
      !forwardedOrList &&
      (outcome === "pass" || outcome === "fail")
    ) {
      if (outcome === "pass") eligiblePass++;
      else eligibleFail++;
    } else excludedCount++;
  }
  const status =
    channels.length === 0
      ? "unavailable"
      : channels.every((channel) => channel.status === "assessable")
        ? "assessable"
        : channels.some((channel) => channel.status === "assessable")
          ? "partial"
          : "unavailable";
  const denominator = eligiblePass + eligibleFail;
  const eligibleObservationRate = denominator === 0 ? null : eligiblePass / denominator;
  return {
    status,
    channels,
    eligiblePass,
    eligibleFail,
    excludedCount,
    eligibleObservationRate,
    tenantScore: status === "assessable" ? eligibleObservationRate : null,
  };
}

function safeJson(value: unknown): unknown {
  if (typeof value !== "string") return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function dmarcOutcome(value: unknown): "pass" | "fail" | "none" {
  const parsed = safeJson(value);
  if (!Array.isArray(parsed)) return "none";
  const results = parsed
    .filter(
      (entry): entry is Record<string, unknown> =>
        entry !== null && typeof entry === "object" && !Array.isArray(entry),
    )
    .filter((entry) => typeof entry.method === "string" && entry.method.toLowerCase() === "dmarc")
    .map((entry) => (typeof entry.result === "string" ? entry.result.toLowerCase() : ""));
  if (results.includes("fail")) return "fail";
  if (results.includes("pass")) return "pass";
  return "none";
}
