import type { MtaStsPolicyDocument, MtaStsPolicyMode } from "../shared/types";

export const MTA_STS_POLICY_PATH = "/.well-known/mta-sts.txt" as const;

export interface MtaStsPolicyRow {
  tenant_id: string;
  domain: string;
  policy_id: string;
  mode: string;
  mx_patterns: string;
  max_age: number;
  body: string | null;
  is_active: number;
}

export interface MtaStsPolicyReadStatement {
  bind(...values: unknown[]): MtaStsPolicyReadStatement;
  all(): Promise<{ results: MtaStsPolicyRow[] }>;
}

export interface MtaStsPolicyReadDatabase {
  prepare(query: string): MtaStsPolicyReadStatement;
}

export async function serveMtaStsPolicy(
  request: Request,
  database: MtaStsPolicyReadDatabase,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(null, {
      status: 405,
      headers: { allow: "GET, HEAD" },
    });
  }

  const url = new URL(request.url);
  if (url.port !== "") {
    return new Response(null, { status: 404 });
  }

  const domain = policyDomainFromHostname(url.hostname);
  if (domain === null) {
    return new Response(null, { status: 404 });
  }

  let rows: MtaStsPolicyRow[];
  try {
    const result = await database
      .prepare(
        `SELECT p.tenant_id, p.domain, p.policy_id, p.mode, p.mx_patterns,
                p.max_age, v.body, d.is_active
         FROM mta_sts_policy AS p
         JOIN monitored_domain AS d
           ON d.tenant_id = p.tenant_id
          AND d.domain = p.domain
          AND d.is_active = 1
         LEFT JOIN mta_sts_policy_version AS v
           ON v.tenant_id = p.tenant_id
          AND v.domain = p.domain
          AND v.policy_id = p.policy_id
          AND v.id = (
            SELECT MAX(current_version.id)
            FROM mta_sts_policy_version AS current_version
            WHERE current_version.tenant_id = p.tenant_id
              AND current_version.domain = p.domain
              AND current_version.policy_id = p.policy_id
          )
         WHERE p.domain = ?`,
      )
      .bind(domain)
      .all();
    rows = result.results;
  } catch {
    return new Response(null, { status: 503 });
  }

  if (rows.length === 0 || rows.length > 1) {
    return new Response(null, { status: 404 });
  }

  const policy = validateStoredPolicy(rows[0]);
  if (policy === null) {
    return new Response(null, { status: 503 });
  }

  return new Response(request.method === "HEAD" ? null : policy.body, {
    status: 200,
    headers: {
      "cache-control": "no-store",
      "content-type": "text/plain;charset=utf-8",
    },
  });
}

export function policyDomainFromHostname(hostname: string): string | null {
  const prefix = "mta-sts.";
  const normalizedHost = hostname.toLowerCase();
  if (!normalizedHost.startsWith(prefix)) {
    return null;
  }
  return normalizeDomain(normalizedHost.slice(prefix.length));
}

export function serializeMtaStsPolicy(policy: Omit<MtaStsPolicyDocument, "body">): string {
  const lines = [
    "version: STSv1",
    `mode: ${policy.mode}`,
    ...policy.mxPatterns.map((pattern) => `mx: ${pattern}`),
    `max_age: ${String(policy.maxAge)}`,
    "",
  ];
  return lines.join("\r\n");
}

function validateStoredPolicy(row: MtaStsPolicyRow | undefined): MtaStsPolicyDocument | null {
  if (
    row === undefined ||
    !validPolicyId(row.policy_id) ||
    !validMode(row.mode) ||
    !Number.isSafeInteger(row.max_age) ||
    row.max_age < 0 ||
    row.max_age > 31_557_600 ||
    row.body === null ||
    row.is_active !== 1
  ) {
    return null;
  }

  let mxPatterns: unknown;
  try {
    mxPatterns = JSON.parse(row.mx_patterns);
  } catch {
    return null;
  }
  if (
    !Array.isArray(mxPatterns) ||
    mxPatterns.some((value) => typeof value !== "string" || !validMxPattern(value)) ||
    (row.mode === "none" ? mxPatterns.length !== 0 : mxPatterns.length === 0)
  ) {
    return null;
  }

  const policy: MtaStsPolicyDocument = {
    domain: row.domain,
    policyId: row.policy_id,
    mode: row.mode,
    mxPatterns,
    maxAge: row.max_age,
    body: row.body,
  };
  return policy.body === serializeMtaStsPolicy(policy) ? policy : null;
}

function normalizeDomain(domain: string): string | null {
  const normalized = domain.endsWith(".") ? domain.slice(0, -1) : domain;
  if (
    normalized.length === 0 ||
    normalized.length > 253 ||
    /[^a-z0-9.-]/.test(normalized) ||
    normalized.split(".").some((label) => !validDnsLabel(label))
  ) {
    return null;
  }
  return normalized;
}

function validDnsLabel(label: string): boolean {
  return label.length >= 1 && label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label);
}

function validPolicyId(policyId: string): boolean {
  return /^[A-Za-z0-9]{1,32}$/.test(policyId);
}

function validMode(value: string): value is MtaStsPolicyMode {
  return value === "none" || value === "testing" || value === "enforce";
}

function validMxPattern(value: string): boolean {
  const domain = value.startsWith("*.") ? value.slice(2) : value;
  return normalizeDomain(domain) !== null;
}
