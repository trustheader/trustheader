import type { LookalikeFinding } from "../../assessment/checks/lookalike";
import type { ObservedSubdomain } from "./model";

export const MAX_SUBDOMAIN_INVENTORY_NAMES = 32;

export interface SubdomainObservationPage {
  readonly observations: readonly ObservedSubdomain[];
  readonly truncated: boolean;
}

export interface SubdomainObservationRepository {
  listObserved(tenantId: string, policyDomain: string): Promise<SubdomainObservationPage>;
}

export interface CertificateTransparencyObservationWriter {
  recordCertificateTransparency(
    tenantId: string,
    policyDomain: string,
    observations: readonly {
      readonly subdomain: string;
      readonly firstObservedAt: string;
      readonly lastObservedAt: string;
    }[],
  ): Promise<void>;
}

interface ObservationRow {
  readonly subdomain: string;
  readonly provenance: "report" | "certificate-transparency";
  readonly first_observed_at: string;
  readonly last_observed_at: string;
}

export function createD1SubdomainObservationRepository(
  database: D1Database,
): SubdomainObservationRepository & CertificateTransparencyObservationWriter {
  return {
    async listObserved(tenantId, policyDomain) {
      const tenant = requiredText(tenantId, "Tenant");
      const domain = requiredText(policyDomain, "Policy domain").toLowerCase();
      const result = await database
        .prepare(
          `WITH evidence AS (
             SELECT lower(dmarc_row.header_from) AS subdomain,
                    'report' AS provenance,
                    MIN(report.received_at) AS first_observed_at,
                    MAX(report.received_at) AS last_observed_at
               FROM dmarc_row
               JOIN report
                 ON report.tenant_id = dmarc_row.tenant_id
                AND report.id = dmarc_row.report_id
              WHERE report.tenant_id = ?
                AND lower(report.policy_domain) = ?
                AND lower(dmarc_row.header_from) LIKE '%.' || ?
              GROUP BY lower(dmarc_row.header_from)
             UNION ALL
             SELECT lower(subdomain), provenance, first_observed_at, last_observed_at
               FROM subdomain_observation
              WHERE tenant_id = ?
                AND lower(policy_domain) = ?
           ), selected_names AS (
             SELECT subdomain
               FROM evidence
              GROUP BY subdomain
              ORDER BY subdomain
              LIMIT ?
           )
           SELECT evidence.subdomain, evidence.provenance,
                  evidence.first_observed_at, evidence.last_observed_at
             FROM evidence
             JOIN selected_names ON selected_names.subdomain = evidence.subdomain
            ORDER BY evidence.subdomain, evidence.provenance`,
        )
        .bind(tenant, domain, domain, tenant, domain, MAX_SUBDOMAIN_INVENTORY_NAMES + 1)
        .all<ObservationRow>();
      const selectedNames = [...new Set(result.results.map(({ subdomain }) => subdomain))];
      const includedNames = new Set(selectedNames.slice(0, MAX_SUBDOMAIN_INVENTORY_NAMES));
      return Object.freeze({
        observations: Object.freeze(
          result.results
            .filter(({ subdomain }) => includedNames.has(subdomain))
            .map((row) => ({
              subdomain: row.subdomain,
              provenance: row.provenance,
              firstObservedAt: row.first_observed_at,
              lastObservedAt: row.last_observed_at,
            })),
        ),
        truncated: selectedNames.length > MAX_SUBDOMAIN_INVENTORY_NAMES,
      });
    },
    async recordCertificateTransparency(tenantId, policyDomain, observations) {
      const tenant = requiredText(tenantId, "Tenant");
      const domain = requiredText(policyDomain, "Policy domain").toLowerCase();
      if (observations.length === 0) return;
      await database.batch(
        observations.map((observation) => {
          const subdomain = normalizeCtSubdomain(observation.subdomain, domain);
          if (
            subdomain === null ||
            !validTimestamp(observation.firstObservedAt) ||
            !validTimestamp(observation.lastObservedAt) ||
            observation.firstObservedAt > observation.lastObservedAt
          ) {
            throw new Error("Certificate transparency observation is invalid.");
          }
          return database
            .prepare(
              `INSERT INTO subdomain_observation
                 (tenant_id, policy_domain, subdomain, provenance, first_observed_at, last_observed_at)
               VALUES (?, ?, ?, 'certificate-transparency', ?, ?)
               ON CONFLICT (tenant_id, policy_domain, subdomain, provenance) DO UPDATE SET
                 first_observed_at = MIN(first_observed_at, excluded.first_observed_at),
                 last_observed_at = MAX(last_observed_at, excluded.last_observed_at)`,
            )
            .bind(
              tenant,
              domain,
              subdomain,
              observation.firstObservedAt,
              observation.lastObservedAt,
            );
        }),
      );
    },
  };
}

/**
 * Persists only names actually present in CT issuances returned by the existing read-only client.
 * The upstream query does not request a complete subdomain census, so absence is never evidence.
 */
export async function persistReturnedCtSubdomains(
  writer: CertificateTransparencyObservationWriter,
  tenantId: string,
  policyDomain: string,
  findings: readonly LookalikeFinding[],
): Promise<number> {
  const domain = requiredText(policyDomain, "Policy domain").toLowerCase();
  const observations = new Map<
    string,
    { subdomain: string; firstObservedAt: string; lastObservedAt: string }
  >();
  for (const finding of findings) {
    for (const rawName of finding.issuance.dnsNames) {
      const subdomain = normalizeCtSubdomain(rawName, domain);
      if (subdomain === null) continue;
      const current = observations.get(subdomain);
      const observedAt = finding.issuance.observedAt;
      if (current === undefined) {
        observations.set(subdomain, {
          subdomain,
          firstObservedAt: observedAt,
          lastObservedAt: observedAt,
        });
      } else {
        if (observedAt < current.firstObservedAt) current.firstObservedAt = observedAt;
        if (observedAt > current.lastObservedAt) current.lastObservedAt = observedAt;
      }
    }
  }
  await writer.recordCertificateTransparency(tenantId, domain, [...observations.values()]);
  return observations.size;
}

function requiredText(value: string, label: string): string {
  const normalized = value.trim();
  if (normalized === "") throw new Error(`${label} is required.`);
  return normalized;
}

function normalizeCtSubdomain(value: string, policyDomain: string): string | null {
  const normalized = value.trim().toLowerCase().replace(/^\*\./u, "").replace(/\.$/u, "");
  return normalized.endsWith(`.${policyDomain}`) &&
    normalized.length <= 253 &&
    normalized.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))
    ? normalized
    : null;
}

function validTimestamp(value: string): boolean {
  return Number.isFinite(Date.parse(value));
}
