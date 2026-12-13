import type { CheckRegistry } from "../../assessment/registry";
import type { AssessmentContext, Finding } from "../../shared/types";

import type { CorrespondentPosture } from "./read-model";

export const CORRESPONDENT_POSTURE_CHECK_IDS = ["dmarc-policy", "tls-mta-sts"] as const;
export const CORRESPONDENT_POSTURE_REGRESSION_RULE_TYPE =
  "correspondent-posture-regression" as const;

const MAX_SELECTED_DOMAINS = 25;

export interface CorrespondentAssessmentCandidate {
  readonly domain: string;
  readonly volume: number;
}

export interface StoredCorrespondentPosture extends CorrespondentPosture {
  readonly tenantId: string;
  readonly correspondentDomain: string;
}

export interface CorrespondentPostureRegressionEvent {
  readonly ruleType: typeof CORRESPONDENT_POSTURE_REGRESSION_RULE_TYPE;
  readonly eventType: typeof CORRESPONDENT_POSTURE_REGRESSION_RULE_TYPE;
  readonly tenantId: string;
  readonly correspondentDomain: string;
  readonly previousScore: number;
  readonly score: number;
  readonly observedAt: string;
}

export interface CorrespondentPostureRepository {
  listCandidates(
    tenantId: string,
    selectedDomains: readonly string[],
    limit: number,
  ): Promise<readonly CorrespondentAssessmentCandidate[]>;
  tryReserveDailyAssessment(tenantId: string, budgetDate: string, limit: number): Promise<boolean>;
  load(tenantId: string, correspondentDomain: string): Promise<StoredCorrespondentPosture | null>;
  save(posture: StoredCorrespondentPosture): Promise<void>;
  list(tenantId: string): Promise<readonly StoredCorrespondentPosture[]>;
}

export interface CorrespondentPostureCheckRunner {
  run(
    domain: string,
    checkIds: typeof CORRESPONDENT_POSTURE_CHECK_IDS,
  ): Promise<readonly Finding[]>;
}

export function createRegistryCorrespondentPostureCheckRunner(
  registry: Pick<CheckRegistry, "checks">,
  contextForDomain: (domain: string) => AssessmentContext,
): CorrespondentPostureCheckRunner {
  const checks = CORRESPONDENT_POSTURE_CHECK_IDS.map((checkId) => {
    const matches = registry.checks.filter((check) => check.id === checkId);
    if (matches.length !== 1) {
      throw new Error(`Correspondent posture check "${checkId}" is not uniquely registered.`);
    }
    const check = matches[0];
    if (check === undefined)
      throw new Error(`Correspondent posture check "${checkId}" is missing.`);
    return check;
  });

  return Object.freeze({
    async run(domain: string, checkIds: typeof CORRESPONDENT_POSTURE_CHECK_IDS) {
      if (
        checkIds.length !== CORRESPONDENT_POSTURE_CHECK_IDS.length ||
        checkIds.some((checkId, index) => checkId !== CORRESPONDENT_POSTURE_CHECK_IDS[index])
      ) {
        throw new Error("Correspondent posture check selection is invalid.");
      }
      const context = contextForDomain(normalizedDomain(domain));
      const findings: Finding[] = [];
      for (const check of checks) {
        try {
          const finding = await check.run(context);
          findings.push(
            finding.checkId === check.id
              ? finding
              : unavailableFinding(check.id, "The registered check returned the wrong identity."),
          );
        } catch {
          findings.push(
            unavailableFinding(check.id, "The registered check could not be completed."),
          );
        }
      }
      return Object.freeze(findings);
    },
  });
}

export interface CorrespondentPostureScheduledDependencies {
  readonly repository: CorrespondentPostureRepository;
  readonly checks: CorrespondentPostureCheckRunner;
  readonly assessmentBudget: number;
  readonly selectedDomains?: readonly string[];
  readonly clock?: () => Date;
}

export interface CorrespondentPostureScheduledResult {
  readonly considered: number;
  readonly assessed: number;
  readonly budgetExhausted: boolean;
  readonly postures: readonly StoredCorrespondentPosture[];
  readonly regressionEvents: readonly CorrespondentPostureRegressionEvent[];
}

export function createCorrespondentPostureScheduledHandler(
  dependencies: CorrespondentPostureScheduledDependencies,
): (tenantId: string) => Promise<CorrespondentPostureScheduledResult> {
  const assessmentBudget = validBudget(dependencies.assessmentBudget);
  const selectedDomains = normalizedSelectedDomains(dependencies.selectedDomains ?? []);
  const clock = dependencies.clock ?? (() => new Date());

  return async (tenantId: string): Promise<CorrespondentPostureScheduledResult> => {
    const tenant = requiredText(tenantId, "tenant");
    const startedAt = validDate(clock());
    const assessedAt = startedAt.toISOString();
    const budgetDate = assessedAt.slice(0, 10);
    const candidates = await dependencies.repository.listCandidates(
      tenant,
      selectedDomains,
      assessmentBudget,
    );
    const postures: StoredCorrespondentPosture[] = [];
    const regressionEvents: CorrespondentPostureRegressionEvent[] = [];
    let budgetExhausted = false;

    for (const candidate of deterministicCandidates(
      candidates,
      selectedDomains,
      assessmentBudget,
    )) {
      if (
        !(await dependencies.repository.tryReserveDailyAssessment(
          tenant,
          budgetDate,
          assessmentBudget,
        ))
      ) {
        budgetExhausted = true;
        break;
      }
      const previous = await dependencies.repository.load(tenant, candidate.domain);
      const findings = await dependencies.checks.run(
        candidate.domain,
        CORRESPONDENT_POSTURE_CHECK_IDS,
      );
      const posture = summarizeCorrespondentPosture({
        tenantId: tenant,
        correspondentDomain: candidate.domain,
        assessedAt,
        previousScore: previous?.score ?? previous?.previousScore ?? null,
        findings,
      });
      await dependencies.repository.save(posture);
      postures.push(posture);
      if (posture.regressionDetected && posture.previousScore !== null && posture.score !== null) {
        regressionEvents.push({
          ruleType: CORRESPONDENT_POSTURE_REGRESSION_RULE_TYPE,
          eventType: CORRESPONDENT_POSTURE_REGRESSION_RULE_TYPE,
          tenantId: tenant,
          correspondentDomain: posture.correspondentDomain,
          previousScore: posture.previousScore,
          score: posture.score,
          observedAt: posture.assessedAt,
        });
      }
    }

    return Object.freeze({
      considered: candidates.length,
      assessed: postures.length,
      budgetExhausted,
      postures: Object.freeze(postures),
      regressionEvents: Object.freeze(regressionEvents),
    });
  };
}

export function summarizeCorrespondentPosture(input: {
  readonly tenantId: string;
  readonly correspondentDomain: string;
  readonly assessedAt: string;
  readonly previousScore: number | null;
  readonly findings: readonly Finding[];
}): StoredCorrespondentPosture {
  const tenantId = requiredText(input.tenantId, "tenant");
  const correspondentDomain = normalizedDomain(input.correspondentDomain);
  const assessedAt = validDate(new Date(input.assessedAt)).toISOString();
  const previousScore = validScore(input.previousScore);
  const findings = findingsById(input.findings);
  const dmarc = summarizeDmarc(findings.get("dmarc-policy"));
  const mtaStsState = summarizeMtaSts(findings.get("tls-mta-sts"));
  const score = postureScore(dmarc.validity, dmarc.policy, mtaStsState);

  return Object.freeze({
    tenantId,
    correspondentDomain,
    assessedAt,
    dmarcRecordValidity: dmarc.validity,
    dmarcPolicyStrength: dmarc.policy,
    mtaStsState,
    score,
    previousScore,
    regressionDetected: previousScore !== null && score !== null && score < previousScore,
  });
}

export function createD1CorrespondentPostureRepository(
  database: Pick<D1Database, "prepare">,
): CorrespondentPostureRepository {
  return {
    async listCandidates(tenantId, selectedDomains, limit) {
      const tenant = requiredText(tenantId, "tenant");
      const boundedLimit = validBudget(limit);
      if (selectedDomains.length > 0) {
        const rows: CandidateRow[] = [];
        for (const domain of normalizedSelectedDomains(selectedDomains).slice(0, boundedLimit)) {
          const row = await database
            .prepare(
              `SELECT tenant_id, sender_domain, observed_count
               FROM correspondent
               WHERE tenant_id = ? AND sender_domain = ?`,
            )
            .bind(tenant, domain)
            .first<CandidateRow>();
          if (row !== null) rows.push(row);
        }
        return Object.freeze(rows.map((row) => candidateFromRow(row, tenant)));
      }
      const result = await database
        .prepare(
          `SELECT tenant_id, sender_domain, observed_count
           FROM correspondent
           WHERE tenant_id = ?
           ORDER BY observed_count DESC, sender_domain
           LIMIT ?`,
        )
        .bind(tenant, boundedLimit)
        .all<CandidateRow>();
      return Object.freeze(result.results.map((row) => candidateFromRow(row, tenant)));
    },
    async tryReserveDailyAssessment(tenantId, budgetDate, limit) {
      const tenant = requiredText(tenantId, "tenant");
      const date = validBudgetDate(budgetDate);
      const row = await database
        .prepare(
          `INSERT INTO correspondent_assessment_budget
             (tenant_id, budget_date, assessments_used)
           VALUES (?, ?, 1)
           ON CONFLICT (tenant_id, budget_date) DO UPDATE SET
             assessments_used = assessments_used + 1
           WHERE assessments_used < ?
           RETURNING tenant_id, assessments_used`,
        )
        .bind(tenant, date, validBudget(limit))
        .first<BudgetRow>();
      if (row === null) return false;
      if (row.tenant_id !== tenant || !Number.isInteger(row.assessments_used)) {
        throw new Error("Correspondent assessment budget crossed the tenant boundary.");
      }
      return true;
    },
    async load(tenantId, correspondentDomain) {
      const tenant = requiredText(tenantId, "tenant");
      const domain = normalizedDomain(correspondentDomain);
      const row = await database
        .prepare(`${postureSelectSql} WHERE tenant_id = ? AND correspondent_domain = ?`)
        .bind(tenant, domain)
        .first<PostureRow>();
      return row === null ? null : postureFromRow(row, tenant);
    },
    async save(posture) {
      const tenant = requiredText(posture.tenantId, "tenant");
      const domain = normalizedDomain(posture.correspondentDomain);
      await database
        .prepare(
          `INSERT INTO correspondent_posture
             (tenant_id, correspondent_domain, assessed_at, dmarc_record_validity,
              dmarc_policy_strength, mta_sts_state, score, previous_score, regression_detected)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (tenant_id, correspondent_domain) DO UPDATE SET
             assessed_at = excluded.assessed_at,
             dmarc_record_validity = excluded.dmarc_record_validity,
             dmarc_policy_strength = excluded.dmarc_policy_strength,
             mta_sts_state = excluded.mta_sts_state,
             score = excluded.score,
             previous_score = excluded.previous_score,
             regression_detected = excluded.regression_detected`,
        )
        .bind(
          tenant,
          domain,
          posture.assessedAt,
          posture.dmarcRecordValidity,
          posture.dmarcPolicyStrength,
          posture.mtaStsState,
          validScore(posture.score),
          validScore(posture.previousScore),
          posture.regressionDetected ? 1 : 0,
        )
        .run();
    },
    async list(tenantId) {
      const tenant = requiredText(tenantId, "tenant");
      const result = await database
        .prepare(`${postureSelectSql} WHERE tenant_id = ? ORDER BY correspondent_domain`)
        .bind(tenant)
        .all<PostureRow>();
      return Object.freeze(result.results.map((row) => postureFromRow(row, tenant)));
    },
  };
}

interface CandidateRow {
  readonly tenant_id: string;
  readonly sender_domain: string;
  readonly observed_count: number;
}

interface BudgetRow {
  readonly tenant_id: string;
  readonly assessments_used: number;
}

interface PostureRow {
  readonly tenant_id: string;
  readonly correspondent_domain: string;
  readonly assessed_at: string;
  readonly dmarc_record_validity: CorrespondentPosture["dmarcRecordValidity"];
  readonly dmarc_policy_strength: CorrespondentPosture["dmarcPolicyStrength"];
  readonly mta_sts_state: CorrespondentPosture["mtaStsState"];
  readonly score: number | null;
  readonly previous_score: number | null;
  readonly regression_detected: number;
}

const postureSelectSql = `SELECT tenant_id, correspondent_domain, assessed_at,
  dmarc_record_validity, dmarc_policy_strength, mta_sts_state, score,
  previous_score, regression_detected FROM correspondent_posture`;

function deterministicCandidates(
  candidates: readonly CorrespondentAssessmentCandidate[],
  selectedDomains: readonly string[],
  limit: number,
): readonly CorrespondentAssessmentCandidate[] {
  const selected = new Set(selectedDomains);
  const unique = new Map<string, CorrespondentAssessmentCandidate>();
  for (const candidate of candidates) {
    const domain = normalizedDomain(candidate.domain);
    if (!Number.isSafeInteger(candidate.volume) || candidate.volume < 0) {
      throw new Error("Correspondent volume is invalid.");
    }
    if ((selected.size === 0 || selected.has(domain)) && !unique.has(domain)) {
      unique.set(domain, { domain, volume: candidate.volume });
    }
  }
  return Object.freeze(
    [...unique.values()]
      .sort((left, right) =>
        selected.size > 0
          ? left.domain.localeCompare(right.domain)
          : right.volume - left.volume || left.domain.localeCompare(right.domain),
      )
      .slice(0, limit),
  );
}

function findingsById(findings: readonly Finding[]): ReadonlyMap<string, Finding> {
  const byId = new Map<string, Finding>();
  for (const finding of findings) {
    if (!CORRESPONDENT_POSTURE_CHECK_IDS.includes(finding.checkId as never)) continue;
    if (byId.has(finding.checkId)) throw new Error("Duplicate correspondent posture finding.");
    byId.set(finding.checkId, finding);
  }
  return byId;
}

function summarizeDmarc(finding: Finding | undefined): {
  readonly validity: CorrespondentPosture["dmarcRecordValidity"];
  readonly policy: CorrespondentPosture["dmarcPolicyStrength"];
} {
  if (finding === undefined || finding.status === "skipped" || finding.status === "error") {
    return { validity: "unavailable", policy: "unavailable" };
  }
  const observed = finding.observed ?? "";
  if (/^0 DMARC records$/u.test(observed)) return { validity: "absent", policy: "none" };
  if (finding.status === "fail") return { validity: "malformed", policy: "none" };
  const policy = /; policy (none|quarantine|reject);/u.exec(observed)?.[1];
  if (policy === "none" || policy === "quarantine" || policy === "reject") {
    return { validity: "valid", policy };
  }
  return { validity: "malformed", policy: "none" };
}

function summarizeMtaSts(finding: Finding | undefined): CorrespondentPosture["mtaStsState"] {
  if (finding === undefined || finding.status === "skipped" || finding.status === "error") {
    return "unavailable";
  }
  if (
    finding.observed === null &&
    finding.detail?.includes("No MTA-STS discovery record") === true
  ) {
    return "absent";
  }
  if (finding.status === "fail") return "malformed";
  const mode = /^mode=(enforce|testing|none);/u.exec(finding.observed ?? "")?.[1];
  if (mode === "enforce") return "enforced";
  if (mode === "testing" || mode === "none") return mode;
  return "malformed";
}

function postureScore(
  validity: CorrespondentPosture["dmarcRecordValidity"],
  policy: CorrespondentPosture["dmarcPolicyStrength"],
  mtaSts: CorrespondentPosture["mtaStsState"],
): number | null {
  if (validity === "unavailable" || policy === "unavailable" || mtaSts === "unavailable") {
    return null;
  }
  const dmarcScore = validity === "valid" ? { none: 20, quarantine: 50, reject: 70 }[policy] : 0;
  const mtaStsScore = {
    enforced: 30,
    testing: 15,
    none: 0,
    absent: 0,
    malformed: 0,
  }[mtaSts];
  return dmarcScore + mtaStsScore;
}

function normalizedSelectedDomains(values: readonly string[]): readonly string[] {
  if (values.length > MAX_SELECTED_DOMAINS) {
    throw new Error("Correspondent selection exceeds the assessment ceiling.");
  }
  return Object.freeze([...new Set(values.map(normalizedDomain))].sort());
}

function normalizedDomain(value: string): string {
  const normalized = value.trim().toLowerCase().replace(/\.$/u, "");
  const labels = normalized.split(".");
  if (
    normalized.length > 253 ||
    labels.length < 2 ||
    labels.some(
      (label) =>
        label.length === 0 ||
        label.length > 63 ||
        !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label),
    )
  ) {
    throw new Error("Correspondent domain is invalid.");
  }
  return normalized;
}

function validBudget(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_SELECTED_DOMAINS) {
    throw new Error("Correspondent assessment budget must be between 1 and 25.");
  }
  return value;
}

function validBudgetDate(value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) throw new Error("Assessment budget date is invalid.");
  return value;
}

function validDate(value: Date): Date {
  if (!Number.isFinite(value.getTime()))
    throw new Error("Correspondent assessment date is invalid.");
  return value;
}

function validScore(value: number | null): number | null {
  if (value === null) return null;
  if (!Number.isInteger(value) || value < 0 || value > 100) {
    throw new Error("Correspondent posture score is invalid.");
  }
  return value;
}

function requiredText(value: string, label: string): string {
  const normalized = value.trim();
  if (normalized === "") throw new Error(`Correspondent posture ${label} is required.`);
  return normalized;
}

function unavailableFinding(checkId: string, detail: string): Finding {
  return {
    checkId,
    status: "error",
    observed: null,
    expected: null,
    detail,
  };
}

function candidateFromRow(row: CandidateRow, tenantId: string): CorrespondentAssessmentCandidate {
  if (row.tenant_id !== tenantId) {
    throw new Error("Correspondent candidate query crossed the tenant boundary.");
  }
  if (!Number.isSafeInteger(row.observed_count) || row.observed_count < 1) {
    throw new Error("Correspondent volume is invalid.");
  }
  return Object.freeze({
    domain: normalizedDomain(row.sender_domain),
    volume: row.observed_count,
  });
}

function postureFromRow(row: PostureRow, tenantId: string): StoredCorrespondentPosture {
  if (row.tenant_id !== tenantId) {
    throw new Error("Correspondent posture query crossed the tenant boundary.");
  }
  if (row.regression_detected !== 0 && row.regression_detected !== 1) {
    throw new Error("Correspondent posture regression state is invalid.");
  }
  return summarizeStoredPosture(row);
}

function summarizeStoredPosture(row: PostureRow): StoredCorrespondentPosture {
  const score = validScore(row.score);
  const previousScore = validScore(row.previous_score);
  validDate(new Date(row.assessed_at));
  return Object.freeze({
    tenantId: requiredText(row.tenant_id, "tenant"),
    correspondentDomain: normalizedDomain(row.correspondent_domain),
    assessedAt: row.assessed_at,
    dmarcRecordValidity: row.dmarc_record_validity,
    dmarcPolicyStrength: row.dmarc_policy_strength,
    mtaStsState: row.mta_sts_state,
    score,
    previousScore,
    regressionDetected: row.regression_detected === 1,
  });
}
