import { prepareTenantScoped, type TenantDatabase } from "../../data/tenant";
import type { ParsedBimiReporting } from "../../ingest/parse/bimi-reporting";

export const BIMI_REPORTING_NAMESPACE_MAX_BYTES = 2_048;
export const BIMI_REPORTING_PROJECTION_MAX_BYTES = 16_384;

export type BimiReportingProjection = ParsedBimiReporting;

export interface BimiReportingEvidence {
  readonly tenantId: string;
  readonly reportId: number;
  readonly policyDomain: string;
  /** The namespace observed on the report producer's extension element. */
  readonly namespace: string;
  readonly status: BimiReportingProjection["status"];
  readonly projection: BimiReportingProjection;
  readonly observedAt: string;
}

export interface BimiReportingEvidenceWrite {
  readonly tenantId: string;
  readonly reportId: number;
  readonly policyDomain: string;
  readonly projection: BimiReportingProjection;
  readonly observedAt: string;
}

export interface BimiReportingSqlCommand {
  readonly sql: string;
  readonly params: readonly unknown[];
}

export interface BimiReportingRepository {
  load(tenantId: string, policyDomain: string): Promise<BimiReportingLookup>;
}

export interface BimiReportingLookup {
  readonly domainExists: boolean;
  readonly evidence: BimiReportingEvidence | null;
}

/**
 * Serialises only the typed projection. Raw extension trees and XML are never
 * persisted through this seam.
 */
export function serializeBimiReportingProjection(projection: BimiReportingProjection): string {
  const encoded = JSON.stringify(projection);
  if (encoded === undefined) throw new Error("BIMI reporting projection is not serializable.");
  if (utf8ByteLength(encoded) > BIMI_REPORTING_PROJECTION_MAX_BYTES) {
    throw new Error("BIMI reporting projection exceeds its storage bound.");
  }
  return encoded;
}

/**
 * Returns the one statement the aggregate writer must add to its existing D1
 * batch. The report foreign key makes deletion coupling a schema guarantee.
 */
export function bimiReportingEvidenceInsertCommand(
  input: BimiReportingEvidenceWrite,
): BimiReportingSqlCommand {
  const tenantId = requiredText(input.tenantId, "tenantId");
  if (!Number.isSafeInteger(input.reportId) || input.reportId < 1) {
    throw new Error("BIMI reporting reportId must be a positive safe integer.");
  }
  const policyDomain = requiredDomain(input.policyDomain);
  const namespace = input.projection.namespace;
  if (namespace.length === 0 || utf8ByteLength(namespace) > BIMI_REPORTING_NAMESPACE_MAX_BYTES) {
    throw new Error("BIMI reporting namespace exceeds its storage bound.");
  }
  const observedAt = requiredTimestamp(input.observedAt);
  const projectionJson = serializeBimiReportingProjection(input.projection);
  return {
    sql: `
      INSERT INTO bimi_reporting_evidence (
        tenant_id, report_id, policy_domain, namespace, status, projection_json, observed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (tenant_id, report_id) DO UPDATE SET
        policy_domain = excluded.policy_domain,
        namespace = excluded.namespace,
        status = excluded.status,
        projection_json = excluded.projection_json,
        observed_at = excluded.observed_at
    `,
    params: [
      tenantId,
      input.reportId,
      policyDomain,
      namespace,
      input.projection.status,
      projectionJson,
      observedAt,
    ],
  };
}

export function createD1BimiReportingRepository(database: TenantDatabase): BimiReportingRepository {
  return {
    async load(tenantId, policyDomain) {
      const domain = requiredDomain(policyDomain);
      const monitored = await prepareTenantScoped(
        database,
        tenantId,
        `
          SELECT domain
          FROM monitored_domain
          WHERE tenant_id = ? AND domain = ? AND is_active = 1
          LIMIT 1
        `,
        [domain],
      ).first();
      if (monitored === null) return { domainExists: false, evidence: null };
      const result = await prepareTenantScoped(
        database,
        tenantId,
        `
          SELECT evidence.tenant_id, evidence.report_id, evidence.policy_domain,
                 evidence.namespace, evidence.status, evidence.projection_json,
                 evidence.observed_at
          FROM bimi_reporting_evidence AS evidence
          INNER JOIN report
           ON report.tenant_id = evidence.tenant_id
           AND report.id = evidence.report_id
          WHERE evidence.tenant_id = ?
            AND evidence.policy_domain = ?
            AND report.policy_domain = evidence.policy_domain
            AND report.report_type = 'dmarc-aggregate'
          ORDER BY evidence.observed_at DESC, evidence.report_id DESC
          LIMIT 1
        `,
        [domain],
      ).all();
      const row = result.results[0];
      return {
        domainExists: true,
        evidence: row === undefined ? null : evidenceFromRow(row, tenantId, domain),
      };
    },
  };
}

function evidenceFromRow(
  value: unknown,
  tenantId: string,
  policyDomain: string,
): BimiReportingEvidence {
  if (!isRecord(value) || value.tenant_id !== tenantId) {
    throw new Error("BIMI reporting evidence crossed a tenant boundary.");
  }
  if (
    typeof value.report_id !== "number" ||
    !Number.isSafeInteger(value.report_id) ||
    value.report_id < 1 ||
    typeof value.policy_domain !== "string" ||
    typeof value.namespace !== "string" ||
    typeof value.status !== "string" ||
    typeof value.projection_json !== "string" ||
    typeof value.observed_at !== "string"
  ) {
    throw new Error("BIMI reporting evidence row is invalid.");
  }
  if (
    requiredDomain(value.policy_domain) !== policyDomain ||
    value.namespace.length === 0 ||
    utf8ByteLength(value.namespace) > BIMI_REPORTING_NAMESPACE_MAX_BYTES
  ) {
    throw new Error("BIMI reporting evidence row is invalid.");
  }
  const projection = parseStoredProjection(value.projection_json, value.namespace, value.status);
  return {
    tenantId,
    reportId: value.report_id,
    policyDomain: value.policy_domain,
    namespace: value.namespace,
    status: projection.status,
    projection,
    observedAt: value.observed_at,
  };
}

function parseStoredProjection(
  encoded: string,
  namespace: string,
  status: string,
): BimiReportingProjection {
  try {
    const parsed: unknown = JSON.parse(encoded);
    if (
      isRecord(parsed) &&
      (parsed.status === "available" || parsed.status === "malformed") &&
      parsed.draftVersion === "draft-adams-bimi-reporting-11" &&
      parsed.namespace === namespace &&
      Array.isArray(parsed.issues) &&
      parsed.issues.every((issue) => typeof issue === "string") &&
      Array.isArray(parsed.domains) &&
      parsed.domains.every(validStoredDomain) &&
      status === parsed.status
    ) {
      return parsed as unknown as BimiReportingProjection;
    }
  } catch {
    // Treat tampered or legacy JSON as malformed evidence below.
  }
  return {
    status: "malformed",
    draftVersion: "draft-adams-bimi-reporting-11",
    namespace,
    issues: ["The stored BIMI reporting projection is malformed."],
    domains: [],
  };
}

function validStoredDomain(value: unknown): boolean {
  return (
    isRecord(value) &&
    (typeof value.alignedDomain === "string" || value.alignedDomain === null) &&
    (typeof value.assertionDomain === "string" || value.assertionDomain === null) &&
    Array.isArray(value.assertions) &&
    value.assertions.every(validStoredAssertion)
  );
}

function validStoredAssertion(value: unknown): boolean {
  return (
    isRecord(value) &&
    (typeof value.selector === "string" || value.selector === null) &&
    (typeof value.logo === "string" || value.logo === null) &&
    (typeof value.authorityEvidence === "string" || value.authorityEvidence === null) &&
    (value.evidence === null || validStoredEvidenceDocument(value.evidence)) &&
    Array.isArray(value.errors) &&
    value.errors.every(validStoredError)
  );
}

function validStoredEvidenceDocument(value: unknown): boolean {
  return (
    isRecord(value) &&
    (typeof value.date === "string" || value.date === null) &&
    (typeof value.issuer === "string" || value.issuer === null) &&
    (typeof value.type === "string" || value.type === null) &&
    (typeof value.url === "string" || value.url === null)
  );
}

function validStoredError(value: unknown): boolean {
  return (
    isRecord(value) &&
    (value.category === "assertion" ||
      value.category === "evidence" ||
      value.category === "indicator" ||
      value.category === "undefined") &&
    (value.class === "temp" || value.class === "perm" || value.class === null) &&
    (typeof value.type === "string" || value.type === null) &&
    (typeof value.description === "string" || value.description === null) &&
    (value.count === null ||
      (typeof value.count === "number" && Number.isSafeInteger(value.count) && value.count > 0))
  );
}

function requiredText(value: string, label: string): string {
  const normalized = value.trim();
  if (normalized === "") throw new Error(`${label} is required.`);
  return normalized;
}

function requiredDomain(value: string): string {
  const normalized = value.trim().toLowerCase().replace(/\.$/u, "");
  if (
    normalized.length === 0 ||
    normalized.length > 253 ||
    !normalized.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))
  ) {
    throw new Error("BIMI reporting policyDomain is invalid.");
  }
  return normalized;
}

function requiredTimestamp(value: string): string {
  const normalized = value.trim();
  if (normalized === "" || !Number.isFinite(Date.parse(normalized))) {
    throw new Error("BIMI reporting observedAt is invalid.");
  }
  return normalized;
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
