import type { SourceEntityDecision } from "../sources/entities";

export type IncidentStatus = "open" | "investigating" | "mitigated" | "resolved";
export type VerdictQuality = "observed" | "inferred" | "unknown";

export interface IncidentSummary {
  readonly incidentId: string;
  readonly sourceIp: string;
  readonly sourceNetwork: string;
  readonly sourceEntity?: {
    readonly key: string;
    readonly name: string;
    readonly decision: SourceEntityDecision;
  } | null;
  readonly status: IncidentStatus;
  readonly openedAt: string;
  readonly lastObservedAt: string;
  readonly resolution: string | null;
  readonly totalVolume: number;
  readonly observationCount: number;
}

export interface IncidentEvidenceObservation {
  readonly observationKey: string;
  readonly reportId: number;
  readonly sourceIp: string;
  readonly sourceNetwork: string;
  readonly observedAt: string;
  readonly volume: number;
  readonly verdict: string;
  readonly verdictQuality: VerdictQuality;
  readonly policyDomain: string;
  readonly recipientDomain: string | null;
  readonly reporterOrg: string;
  readonly reportPeriodStart: string;
  readonly reportPeriodEnd: string;
}

export interface IncidentTimelineEntry {
  readonly eventId: string;
  readonly kind: "opened" | "observation" | "status" | "note" | "resolution";
  readonly occurredAt: string;
  readonly actor: string;
  readonly detail: string;
}

export interface IncidentAggregates {
  readonly verdicts: readonly { verdict: string; quality: string; volume: number }[];
  readonly affectedDomains: readonly string[];
}

export interface SpoofIncident extends IncidentSummary {
  readonly aggregates?: IncidentAggregates;
  readonly evidence: readonly IncidentEvidenceObservation[];
  readonly timeline: readonly IncidentTimelineEntry[];
}

export interface SpoofObservationInput extends Omit<IncidentEvidenceObservation, "observationKey"> {
  readonly tenantId: string;
  readonly observationKey: string;
}

export interface IncidentUpdate {
  readonly status?: IncidentStatus;
  readonly note?: string;
  readonly resolution?: string;
}

export interface IncidentRepository {
  list(
    tenantId: string,
  ): Promise<{ readonly incidents: readonly IncidentSummary[]; readonly truncated: boolean }>;
  get(tenantId: string, incidentId: string, purpose?: "artifact"): Promise<SpoofIncident | null>;
  cluster(observation: SpoofObservationInput): Promise<SpoofIncident>;
  update(
    tenantId: string,
    incidentId: string,
    update: IncidentUpdate,
    actor: string,
    at: string,
  ): Promise<SpoofIncident | null>;
}

export interface AbuseContact {
  readonly email: string;
  readonly rdapUrl: string;
  readonly role: "abuse";
}

export interface AbuseContactLookup {
  lookup(sourceIp: string): Promise<AbuseContact | null>;
}
