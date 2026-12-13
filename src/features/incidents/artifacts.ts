import type { AbuseContact, SpoofIncident } from "./types";

export interface AbuseEvidencePack {
  readonly kind: "spoof-abuse-evidence-pack";
  readonly generatedAt: string;
  readonly incident: {
    readonly incidentId: string;
    readonly status: string;
    readonly openedAt: string;
    readonly lastObservedAt: string;
    readonly sourceEntity: SpoofIncident["sourceEntity"];
  };
  readonly observedSources: readonly { sourceIp: string; sourceNetwork: string }[];
  readonly totalVolume: number;
  readonly verdicts: readonly {
    verdict: string;
    quality: string;
    volume: number;
  }[];
  readonly affectedDomains: readonly string[];
  readonly provenance: readonly {
    reportId: number;
    reporterOrg: string;
    periodStart: string;
    periodEnd: string;
    observedAt: string;
  }[];
  readonly privacy: string;
}

export interface TakedownLetter {
  readonly kind: "spoof-takedown-letter";
  readonly generatedAt: string;
  readonly reviewOnly: true;
  readonly sent: false;
  readonly abuseContact: AbuseContact | null;
  readonly body: string;
}

const privacyStatement =
  "Aggregate evidence only. Message bodies, message subjects, address local parts, unallowlisted headers and raw payload content are excluded.";

export function buildEvidencePack(incident: SpoofIncident, generatedAt: string): AbuseEvidencePack {
  const verdicts = new Map<string, { verdict: string; quality: string; volume: number }>();
  const sources = new Map<string, { sourceIp: string; sourceNetwork: string }>();
  const affectedDomains = new Set<string>();
  if (!incident.aggregates && incident.observationCount > incident.evidence.length)
    throw new Error("Incomplete incident evidence requires aggregates.");
  for (const observation of incident.evidence) {
    sources.set(`${observation.sourceIp}\u0000${observation.sourceNetwork}`, {
      sourceIp: observation.sourceIp,
      sourceNetwork: observation.sourceNetwork,
    });
    if (incident.aggregates) continue;
    affectedDomains.add(observation.policyDomain);
    if (observation.recipientDomain !== null) affectedDomains.add(observation.recipientDomain);
    const key = `${observation.verdict}\u0000${observation.verdictQuality}`;
    const current = verdicts.get(key);
    verdicts.set(key, {
      verdict: observation.verdict,
      quality: observation.verdictQuality,
      volume: (current?.volume ?? 0) + observation.volume,
    });
  }
  const totals = incident.aggregates ?? {
    verdicts: [...verdicts.values()],
    affectedDomains: [...affectedDomains],
  };
  return {
    kind: "spoof-abuse-evidence-pack",
    generatedAt,
    incident: {
      incidentId: incident.incidentId,
      status: incident.status,
      openedAt: incident.openedAt,
      lastObservedAt: incident.lastObservedAt,
      sourceEntity: incident.sourceEntity ?? null,
    },
    observedSources: [...sources.values()].sort((a, b) => a.sourceIp.localeCompare(b.sourceIp)),
    totalVolume: totals.verdicts.reduce((sum, item) => sum + item.volume, 0),
    verdicts: [...totals.verdicts].sort((a, b) => a.verdict.localeCompare(b.verdict)),
    affectedDomains: [...totals.affectedDomains].sort(),
    provenance: incident.evidence.map((observation) => ({
      reportId: observation.reportId,
      reporterOrg: observation.reporterOrg,
      periodStart: observation.reportPeriodStart,
      periodEnd: observation.reportPeriodEnd,
      observedAt: observation.observedAt,
    })),
    privacy: privacyStatement,
  };
}

export function buildTakedownLetter(
  incident: SpoofIncident,
  contact: AbuseContact | null,
  generatedAt: string,
): TakedownLetter {
  const pack = buildEvidencePack(incident, generatedAt);
  const contactLine =
    contact === null
      ? "RDAP abuse contact unavailable; the operator must review and address this letter."
      : `RDAP abuse contact (${contact.role} role): ${contact.email}`;
  const body = [
    "Review-only spoofing takedown request",
    "",
    contactLine,
    `Incident: ${incident.incidentId}`,
    `Observed source: ${incident.sourceIp} (${incident.sourceNetwork})`,
    ...(incident.sourceEntity == null
      ? []
      : [
          `Source entity: ${incident.sourceEntity.name}; decision: ${incident.sourceEntity.decision}.`,
          ["authorized", "forwarder"].includes(incident.sourceEntity.decision)
            ? "Known source: authentication failures alone do not establish spoofing. Review this attribution before any takedown."
            : "Attribution alone does not authorize this source.",
        ]),
    `Observed volume: ${pack.totalVolume}`,
    `Affected domains: ${pack.affectedDomains.join(", ")}`,
    `Verdict evidence: ${pack.verdicts.map((item) => `${item.verdict}/${item.quality}: ${item.volume}`).join(", ")}`,
    `Report provenance: ${pack.provenance.map((item) => `report ${item.reportId} from ${item.reporterOrg}, ${item.periodStart} to ${item.periodEnd}`).join("; ")}`,
    "",
    privacyStatement,
    "This document was generated for operator review. It has not been sent or submitted.",
  ].join("\n");
  return {
    kind: "spoof-takedown-letter",
    generatedAt,
    reviewOnly: true,
    sent: false,
    abuseContact: contact,
    body,
  };
}
