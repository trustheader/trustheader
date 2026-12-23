import { lookupTxt } from "../../assessment/checks/dmarc/dns";
import { parseDmarcRecord } from "../../assessment/checks/dmarc/record";
import { parseMxRecords } from "../../assessment/checks/mx/dns";
import { prepareTenantScoped, type TenantDatabase } from "../../data/tenant";
import { reportAddressFor } from "../../domains/records";
import type { IngestMode } from "../../ingest/addressing";
import { authenticateAccessRequest } from "../../security/access";
import type { Resolver } from "../../shared/resolver";
import { apiAccessErrorResponse, apiError, apiSuccess, hasRequestBody } from "../http";
import type { ApiHandlerDependencies, ApiRouteDescriptor } from "../routes";

export const LOCKDOWN_PATH = "/api/v1/lockdown";
export const LOCKDOWN_VERIFY_PATH = "/api/v1/lockdown/verify";
const allowedGetQueryKeys = new Set(["policyDomain", "subdomain"]);
const allowedPostQueryKeys = new Set(["policyDomain"]);
const MAX_REFRESH_DOMAINS = 32;
const OBSERVED_MESSAGE_WINDOW_SECONDS = 30 * 86_400;

export const routes: readonly ApiRouteDescriptor[] = [
  { method: "GET", path: "/api/v1/lockdown" },
  { method: "POST", path: "/api/v1/lockdown/verify" },
];

export type LockdownRecordKind = "mx-null" | "spf" | "dmarc";
export type LockdownStatus = "locked" | "record-drift" | "sending-observed" | "unverified";
export type LockdownRecordStatus = "matching" | "missing" | "mismatch" | "unverifiable";

export interface LockdownRecord {
  readonly kind: LockdownRecordKind;
  readonly name: string;
  readonly type: "MX" | "TXT";
  readonly value: string;
  readonly instruction: string;
}

export interface LockdownRecordObservation {
  readonly kind: LockdownRecordKind;
  readonly status: LockdownRecordStatus;
  readonly observed: readonly string[];
}

export interface LockdownVerification {
  readonly policyDomain: string;
  readonly status: LockdownStatus;
  readonly checkedAt: string;
  readonly stateChangedAt: string;
  readonly observedMessageCount: number | null;
  readonly records: readonly LockdownRecordObservation[];
}

export interface LockdownDomain {
  readonly intentionallyNonSending: boolean | null;
  readonly isActive: boolean;
  readonly reportAddress: string;
}

export interface LockdownPortfolioDomain {
  readonly policyDomain: string;
  readonly reportAddress: string;
}

export interface LockdownStateStore {
  loadDomain(tenantId: string, policyDomain: string): Promise<LockdownDomain | null>;
  load(tenantId: string, policyDomain: string): Promise<LockdownVerification | null>;
  save(tenantId: string, verification: LockdownVerification): Promise<void>;
  listEligible(tenantId: string, limit: number): Promise<readonly LockdownPortfolioDomain[]>;
}

export interface LockdownVerifier {
  verify(
    tenantId: string,
    policyDomain: string,
    reportAddress: string,
  ): Promise<LockdownVerification>;
}

export function generatedLockdownRecords(
  policyDomain: string,
  reportAddress: string,
): readonly LockdownRecord[] {
  const domain = requiredDomain(policyDomain);
  const destination = requiredReportAddress(reportAddress);
  return Object.freeze([
    Object.freeze({
      kind: "mx-null" as const,
      name: domain,
      type: "MX" as const,
      value: "0 .",
      instruction:
        "Publish this as the only MX record. It states that the domain accepts no inbound mail.",
    }),
    Object.freeze({
      kind: "spf" as const,
      name: domain,
      type: "TXT" as const,
      value: "v=spf1 -all",
      instruction: "Publish one SPF record that authorises no sender.",
    }),
    Object.freeze({
      kind: "dmarc" as const,
      name: `_dmarc.${domain}`,
      type: "TXT" as const,
      value: `v=DMARC1; p=reject; sp=reject; np=reject; rua=mailto:${destination}`,
      instruction:
        "Publish reject policy for the domain and subdomains while retaining aggregate reporting for drift evidence.",
    }),
  ]);
}

export async function handle(
  request: Request,
  context: ApiHandlerDependencies,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== LOCKDOWN_PATH && url.pathname !== LOCKDOWN_VERIFY_PATH) return null;

  try {
    await authenticateAccessRequest(request, context.accessEnvironment, context.accessVerification);
  } catch (error) {
    return apiAccessErrorResponse(error);
  }

  const expectedMethod = url.pathname === LOCKDOWN_PATH ? "GET" : "POST";
  if (request.method !== expectedMethod) {
    return apiError(405, "method-not-allowed", "Method not allowed", { allow: expectedMethod });
  }
  const allowedQueryKeys = request.method === "GET" ? allowedGetQueryKeys : allowedPostQueryKeys;
  if (
    hasRequestBody(request) ||
    [...url.searchParams.keys()].some((key) => !allowedQueryKeys.has(key))
  ) {
    return invalidRequest();
  }
  const values = url.searchParams.getAll("policyDomain");
  const policyDomain = values.length === 1 ? normalizeDomain(values[0] ?? "") : null;
  if (policyDomain === null) return invalidRequest();
  const subdomainValues = url.searchParams.getAll("subdomain");
  if (subdomainValues.length > 1) return invalidRequest();
  const subdomain =
    subdomainValues.length === 1
      ? normalizeSubdomain(subdomainValues[0] ?? "", policyDomain)
      : null;
  if (subdomainValues.length === 1 && subdomain === null) return invalidRequest();

  const store = lockdownStore(context);
  if (store === null) return apiError(500, "configuration-error", "Internal configuration error");

  try {
    const domain = await store.loadDomain(context.tenantId, policyDomain);
    if (domain === null) return apiError(404, "resource-not-found", "Monitored domain not found");
    if (request.method === "POST") {
      if (domain.intentionallyNonSending !== true) {
        return apiError(
          409,
          "invalid-request",
          "Mark the domain as intentionally non-sending before verifying lockdown",
        );
      }
      const verifier = lockdownVerifier(context);
      if (verifier === null)
        return apiError(500, "configuration-error", "Internal configuration error");
      const verification = await verifier.verify(
        context.tenantId,
        policyDomain,
        domain.reportAddress,
      );
      await store.save(context.tenantId, verification);
      return apiSuccess(guide(policyDomain, domain, verification));
    }
    return apiSuccess(
      guide(
        policyDomain,
        domain,
        subdomain === null ? await store.load(context.tenantId, policyDomain) : null,
        subdomain,
      ),
    );
  } catch {
    return apiError(500, "internal-error", "Internal server error");
  }
}

/**
 * Messages that count as sending by a locked-down domain: DMARC aggregate reports whose period
 * ended in the last 30 days, leaving out reports excluded on authenticity.
 */
export async function lockdownObservedMessageCount(
  database: TenantDatabase,
  tenantId: string,
  policyDomain: string,
  now: Date,
): Promise<number | null> {
  const since = Math.floor(now.getTime() / 1_000) - OBSERVED_MESSAGE_WINDOW_SECONDS;
  const row = (await prepareTenantScoped(
    database,
    tenantId,
    `SELECT COALESCE(SUM(dmarc_row.count), 0) AS message_count
       FROM report
       LEFT JOIN dmarc_row
         ON dmarc_row.tenant_id = report.tenant_id
        AND dmarc_row.report_id = report.id
      WHERE report.tenant_id = ?
        AND report.policy_domain = ?
        AND report.report_type = 'dmarc-aggregate'
        AND report.period_end >= ?
        AND (report.authenticity_effective_disposition IS NULL
          OR report.authenticity_effective_disposition = 'include')`,
    [policyDomain, since],
  ).first()) as { readonly message_count?: unknown } | null;
  return typeof row?.message_count === "number" &&
    Number.isSafeInteger(row.message_count) &&
    row.message_count >= 0
    ? row.message_count
    : null;
}

export function createLockdownVerifier(options: {
  readonly resolver: Resolver;
  readonly observedMessageCount: (tenantId: string, policyDomain: string) => Promise<number | null>;
  readonly now?: () => Date;
}): LockdownVerifier {
  const now = options.now ?? (() => new Date());
  return {
    async verify(tenantId, policyDomain, reportAddress) {
      const domain = requiredDomain(policyDomain);
      const destination = requiredReportAddress(reportAddress);
      const expected = generatedLockdownRecords(domain, destination);
      const [mx, spf, dmarc, count] = await Promise.allSettled([
        lookupMx(options.resolver, domain),
        lookupTxt(options.resolver, domain).then((result) => result.records.filter(isSpfTxtRecord)),
        lookupTxt(options.resolver, `_dmarc.${domain}`).then((result) =>
          result.records.filter(isDmarcTxtRecord),
        ),
        options.observedMessageCount(tenantId, domain),
      ]);
      const records = Object.freeze([
        observation("mx-null", expected[0]?.value ?? "0 .", mx),
        spfObservation(spf),
        dmarcObservation(destination, dmarc),
      ]);
      const observedMessageCount =
        count.status === "fulfilled" &&
        (count.value === null || (Number.isSafeInteger(count.value) && count.value >= 0))
          ? count.value
          : null;
      const checkedAt = now().toISOString();
      const status: LockdownStatus =
        observedMessageCount !== null && observedMessageCount > 0
          ? "sending-observed"
          : observedMessageCount === null ||
              records.some((record) => record.status === "unverifiable")
            ? "unverified"
            : records.every((record) => record.status === "matching")
              ? "locked"
              : "record-drift";
      return Object.freeze({
        policyDomain: domain,
        status,
        checkedAt,
        stateChangedAt: checkedAt,
        observedMessageCount,
        records,
      });
    },
  };
}

export function createD1LockdownStateStore(
  database: TenantDatabase,
  reportingDomain: string,
): LockdownStateStore {
  const reporting = requiredDomain(reportingDomain);
  return {
    async loadDomain(tenantId, policyDomain) {
      const row = (await prepareTenantScoped(
        database,
        tenantId,
        `SELECT tenant_id, domain, ingest_mode, report_token, intentionally_non_sending, is_active
           FROM monitored_domain
          WHERE tenant_id = ? AND domain = ?`,
        [requiredDomain(policyDomain)],
      ).first()) as Record<string, unknown> | null;
      if (row === null) return null;
      if (
        row.tenant_id !== tenantId ||
        typeof row.domain !== "string" ||
        (row.ingest_mode !== "central" && row.ingest_mode !== "per-zone") ||
        typeof row.report_token !== "string"
      ) {
        throw new Error("lockdown domain crossed tenant boundary or is invalid");
      }
      return {
        intentionallyNonSending:
          row.intentionally_non_sending === null ? null : row.intentionally_non_sending === 1,
        isActive: row.is_active === 1,
        reportAddress: reportAddressFor(
          requiredDomain(row.domain),
          row.ingest_mode as IngestMode,
          row.report_token,
          reporting,
        ),
      };
    },
    async load(tenantId, policyDomain) {
      const row = await prepareTenantScoped(
        database,
        tenantId,
        `SELECT tenant_id, policy_domain, status, checked_at, state_changed_at,
                observed_message_count, records_json
           FROM lockdown_state
          WHERE tenant_id = ? AND policy_domain = ?`,
        [requiredDomain(policyDomain)],
      ).first();
      return row === null ? null : verificationFromRow(row, tenantId);
    },
    async save(tenantId, verification) {
      const domain = requiredDomain(verification.policyDomain);
      const previous = (await prepareTenantScoped(
        database,
        tenantId,
        `SELECT status, state_changed_at
           FROM lockdown_state
          WHERE tenant_id = ? AND policy_domain = ?`,
        [domain],
      ).first()) as Record<string, unknown> | null;
      const changed = previous?.status !== verification.status;
      await prepareTenantScoped(
        database,
        tenantId,
        `INSERT INTO lockdown_state (
           tenant_id, policy_domain, status, previous_status, checked_at, state_changed_at,
           observed_message_count, records_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (tenant_id, policy_domain) DO UPDATE SET
           previous_status = CASE WHEN lockdown_state.status <> excluded.status
             THEN lockdown_state.status ELSE lockdown_state.previous_status END,
           status = excluded.status,
           checked_at = excluded.checked_at,
           state_changed_at = CASE WHEN lockdown_state.status <> excluded.status
             THEN excluded.checked_at ELSE lockdown_state.state_changed_at END,
           observed_message_count = excluded.observed_message_count,
           records_json = excluded.records_json`,
        [
          domain,
          verification.status,
          changed && typeof previous?.status === "string" ? previous.status : null,
          verification.checkedAt,
          changed || typeof previous?.state_changed_at !== "string"
            ? verification.checkedAt
            : previous.state_changed_at,
          verification.observedMessageCount,
          JSON.stringify(verification.records),
        ],
      ).run();
    },
    async listEligible(tenantId, limit) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_REFRESH_DOMAINS)
        throw new Error("lockdown refresh limit is invalid");
      const result = await prepareTenantScoped(
        database,
        tenantId,
        `SELECT tenant_id, domain, ingest_mode, report_token
           FROM monitored_domain
          WHERE tenant_id = ? AND intentionally_non_sending = 1
          ORDER BY domain
          LIMIT ?`,
        [limit],
      ).all();
      return Object.freeze(
        result.results.map((row) => {
          if (
            !isRecord(row) ||
            row.tenant_id !== tenantId ||
            typeof row.domain !== "string" ||
            (row.ingest_mode !== "central" && row.ingest_mode !== "per-zone") ||
            typeof row.report_token !== "string"
          )
            throw new Error("lockdown portfolio row is invalid");
          const policyDomain = requiredDomain(row.domain);
          return {
            policyDomain,
            reportAddress: reportAddressFor(
              policyDomain,
              row.ingest_mode as IngestMode,
              row.report_token,
              reporting,
            ),
          };
        }),
      );
    },
  };
}

export async function refreshLockdownPortfolio(input: {
  readonly tenantId: string;
  readonly store: LockdownStateStore;
  readonly verifier: LockdownVerifier;
  readonly limit?: number;
}): Promise<{ readonly checked: number; readonly unavailable: number }> {
  let checked = 0;
  let unavailable = 0;
  for (const domain of await input.store.listEligible(
    input.tenantId,
    input.limit ?? MAX_REFRESH_DOMAINS,
  )) {
    try {
      await input.store.save(
        input.tenantId,
        await input.verifier.verify(input.tenantId, domain.policyDomain, domain.reportAddress),
      );
      checked += 1;
    } catch {
      unavailable += 1;
    }
  }
  return { checked, unavailable };
}

function guide(
  policyDomain: string,
  domain: LockdownDomain,
  verification: LockdownVerification | null,
  subdomain: string | null = null,
) {
  const eligible = domain.intentionallyNonSending === true;
  const targetDomain = subdomain ?? policyDomain;
  return {
    policyDomain,
    ...(subdomain === null ? {} : { subdomain }),
    eligible,
    active: domain.isActive,
    publicationMode: "instructions-only" as const,
    records: eligible ? generatedLockdownRecords(targetDomain, domain.reportAddress) : [],
    verification,
    alerting: { ruleType: "lockdown-drift" as const, enabledByDefault: false },
    rollback: [
      "Confirm every legitimate sending service and receiving mailbox before changing DNS.",
      "Disable the lockdown-drift rule and mark the domain as sending immediately before the planned DNS transition.",
      "Replace the null MX with the intended receiving MX records before accepting mail.",
      "Replace SPF -all with the reviewed sending-source policy before sending mail.",
      "Change the DMARC policy in controlled stages only after legitimate mail authenticates.",
    ],
  };
}

async function lookupMx(resolver: Resolver, policyDomain: string): Promise<readonly string[]> {
  const response = await resolver.query(policyDomain, "MX");
  if (response.transport !== "json") throw new Error("MX verification requires JSON DNS");
  if (response.message.Status !== 0 && response.message.Status !== 3)
    throw new Error("MX verification could not be completed");
  return parseMxRecords(response.message).map((record) =>
    record.host === ""
      ? `${String(record.preference)} .`
      : `${String(record.preference)} ${record.host}`,
  );
}

function isSpfTxtRecord(value: string): boolean {
  return /^v=spf1(?:\s|$)/iu.test(value.trim());
}

function isDmarcTxtRecord(value: string): boolean {
  return /^v\s*=\s*DMARC1\s*(?:;|$)/u.test(value.trim());
}

function spfObservation(
  result: PromiseSettledResult<readonly string[]>,
): LockdownRecordObservation {
  if (result.status === "rejected") return { kind: "spf", status: "unverifiable", observed: [] };
  const observed = Object.freeze([...result.value]);
  const normalized = observed[0]?.trim().replace(/\s+/gu, " ").toLowerCase();
  return {
    kind: "spf",
    status:
      observed.length === 0
        ? "missing"
        : observed.length === 1 && normalized === "v=spf1 -all"
          ? "matching"
          : "mismatch",
    observed,
  };
}

function dmarcObservation(
  expectedReportAddress: string,
  result: PromiseSettledResult<readonly string[]>,
): LockdownRecordObservation {
  if (result.status === "rejected") return { kind: "dmarc", status: "unverifiable", observed: [] };
  const observed = Object.freeze([...result.value]);
  return {
    kind: "dmarc",
    status:
      observed.length === 0
        ? "missing"
        : observed.length === 1 && matchesLockdownDmarc(observed[0] ?? "", expectedReportAddress)
          ? "matching"
          : "mismatch",
    observed,
  };
}

function matchesLockdownDmarc(record: string, expectedReportAddress: string): boolean {
  const { valid, tags } = parseDmarcRecord(record);
  if (!valid || tags.t === "y" || tags.p !== "reject") return false;
  if (tags.sp !== null && tags.sp !== "reject") return false;
  if (tags.np !== null && tags.np !== "reject") return false;
  const expectedUri = `mailto:${expectedReportAddress.toLowerCase()}`;
  return tags.rua?.some(({ uri }) => uri.toLowerCase() === expectedUri) ?? false;
}

function normalizeSubdomain(value: string, policyDomain: string): string | null {
  const candidate = normalizeDomain(value);
  return candidate !== null && candidate.endsWith(`.${policyDomain}`) ? candidate : null;
}

function observation(
  kind: LockdownRecordKind,
  expected: string,
  result: PromiseSettledResult<readonly string[]>,
): LockdownRecordObservation {
  if (result.status === "rejected") return { kind, status: "unverifiable", observed: [] };
  const observed = Object.freeze([...result.value]);
  return {
    kind,
    status:
      observed.length === 0
        ? "missing"
        : observed.length === 1 && observed[0] === expected
          ? "matching"
          : "mismatch",
    observed,
  };
}

function lockdownStore(context: ApiHandlerDependencies): LockdownStateStore | null {
  if (!("lockdown" in context)) return null;
  const candidate = context.lockdown;
  return isRecord(candidate) &&
    typeof candidate.loadDomain === "function" &&
    typeof candidate.load === "function" &&
    typeof candidate.save === "function" &&
    typeof candidate.listEligible === "function"
    ? (candidate as unknown as LockdownStateStore)
    : null;
}

function lockdownVerifier(context: ApiHandlerDependencies): LockdownVerifier | null {
  if (!("lockdownVerifier" in context)) return null;
  const candidate = context.lockdownVerifier;
  return isRecord(candidate) && typeof candidate.verify === "function"
    ? (candidate as unknown as LockdownVerifier)
    : null;
}

function verificationFromRow(value: unknown, tenantId: string): LockdownVerification {
  if (
    !isRecord(value) ||
    value.tenant_id !== tenantId ||
    typeof value.policy_domain !== "string" ||
    !isLockdownStatus(value.status) ||
    typeof value.checked_at !== "string" ||
    typeof value.state_changed_at !== "string"
  ) {
    throw new Error("lockdown state crossed tenant boundary or is invalid");
  }
  return {
    policyDomain: requiredDomain(value.policy_domain),
    status: value.status,
    checkedAt: value.checked_at,
    stateChangedAt: value.state_changed_at,
    observedMessageCount:
      typeof value.observed_message_count === "number" ? value.observed_message_count : null,
    records: parseObservations(value.records_json),
  };
}

function parseObservations(value: unknown): readonly LockdownRecordObservation[] {
  try {
    const parsed: unknown = typeof value === "string" ? JSON.parse(value) : null;
    if (!Array.isArray(parsed) || !parsed.every(isObservation)) throw new Error("invalid records");
    return Object.freeze(parsed);
  } catch {
    throw new Error("lockdown record observations are invalid");
  }
}

function isObservation(value: unknown): value is LockdownRecordObservation {
  return (
    isRecord(value) &&
    ["mx-null", "spf", "dmarc"].includes(String(value.kind)) &&
    ["matching", "missing", "mismatch", "unverifiable"].includes(String(value.status)) &&
    Array.isArray(value.observed) &&
    value.observed.every((item) => typeof item === "string")
  );
}

function isLockdownStatus(value: unknown): value is LockdownStatus {
  return ["locked", "record-drift", "sending-observed", "unverified"].includes(String(value));
}

function normalizeDomain(value: string): string | null {
  try {
    return requiredDomain(value);
  } catch {
    return null;
  }
}

function requiredDomain(value: string): string {
  const normalized = value.trim().toLowerCase().replace(/\.$/u, "");
  const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
  if (
    normalized === "" ||
    normalized.length > 253 ||
    !normalized.split(".").every((part) => label.test(part))
  ) {
    throw new Error("policy domain is invalid");
  }
  return normalized;
}

function requiredReportAddress(value: string): string {
  const normalized = value.trim().toLowerCase();
  const at = normalized.lastIndexOf("@");
  if (
    at < 1 ||
    normalized.indexOf("@") !== at ||
    normalized.includes(" ") ||
    normalized.includes(";") ||
    normalizeDomain(normalized.slice(at + 1)) === null
  ) {
    throw new Error("report address is invalid");
  }
  return normalized;
}

function invalidRequest() {
  return apiError(400, "invalid-request", "Request input is invalid");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
