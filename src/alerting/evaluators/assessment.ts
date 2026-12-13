import { listSelectorSnapshotHistory } from "../../features/assessments/repository";
import {
  projectSelectorSnapshotEvidence,
  type SelectorSnapshotEvidence,
} from "../../features/assessments/selector-health";
import {
  createD1DkimKeyObservationDatabase,
  createDkimKeyObservationStore,
  DKIM_KEY_AGE_THRESHOLDS,
} from "../../storage/dkim-selectors";
import type {
  AlertEvaluationSignal,
  AlertRuleEvaluation,
  AlertRuleEvaluatorV1,
} from "../evaluation";

const DAY = 86_400_000;
const RECENT = 30 * DAY;

export function selectorLifecycle(key: SelectorSnapshotEvidence, now: Date) {
  const age = now.getTime() - Date.parse(key.observedAt);
  if (age < 0 || age > RECENT || key.firstObservedAt === null) return null;
  if (key.state === "absent") return "retired";
  if (key.state !== "present" || key.isRevoked === null) return null;
  if (key.isRevoked) return "revoked";
  return key.lastChangedAt !== null && now.getTime() - Date.parse(key.lastChangedAt) <= RECENT
    ? "rotating"
    : "active";
}

export function selectorAlerts(
  domain: string,
  keys: readonly SelectorSnapshotEvidence[],
  now: Date,
): AlertEvaluationSignal[] {
  const signals: AlertEvaluationSignal[] = [];
  for (const key of keys) {
    const state = selectorLifecycle(key, now);
    const since = key.lastChangedAt ?? key.firstObservedAt;
    if (!state || !since) continue;
    const days = Math.floor((now.getTime() - Date.parse(since)) / DAY);
    const emit = (eventType: string, value: number, level: string, critical = false) => {
      signals.push({
        eventType,
        value,
        severity: critical ? "critical" : "warn",
        eventKey: [domain, key.selector, eventType, state, since, level].join(":"),
        detail: JSON.stringify({
          selector: key.selector,
          state,
          since,
          days,
          keyBits: key.keyBits,
          testMode: key.isTestMode,
        }),
      });
    };
    if (state !== "active") emit("dkim-selector-lifecycle", 1, state, state === "revoked");
    if (state === "retired" || state === "revoked") continue;
    if (key.isTestMode || (key.keyType === "rsa" && key.keyBits !== null && key.keyBits <= 1024))
      emit("dkim-weak-key", 1, "weak");
    if (days >= DKIM_KEY_AGE_THRESHOLDS.planRotationAfterDays) {
      const urgent = days >= DKIM_KEY_AGE_THRESHOLDS.rotateNowAfterDays;
      emit("dkim-key-age", days, urgent ? "rotate" : "plan", urgent);
    }
  }
  return signals;
}

export function expiryAlerts(
  domain: string,
  expiries: Record<string, string>,
  now: Date,
): AlertEvaluationSignal[] {
  const signals: AlertEvaluationSignal[] = [];
  for (const [host, expiresAt] of Object.entries(expiries)) {
    const remaining = Date.parse(expiresAt) - now.getTime();
    const window = [7, 14, 30].find((days) => remaining <= days * DAY);
    if (window === undefined || remaining <= 0) continue;
    signals.push({
      eventType: "mx-tls-expiry",
      value: 1,
      severity: window === 7 ? "critical" : "warn",
      eventKey: `mx-tls-expiry:${domain}:${host}:${expiresAt}:${window}`,
      detail: JSON.stringify({ host, expiresAt, window }),
    });
  }
  return signals;
}

function batch([first, ...additionalSignals]: AlertEvaluationSignal[]): AlertRuleEvaluation | null {
  return first ? { ...first, additionalSignals } : null;
}

export function createAssessmentAlertEvaluators(db: D1Database): AlertRuleEvaluatorV1[] {
  return ["dkim-selector-health", "mx-tls-expiry", "spf-budget-exhausted"].map((ruleType) => ({
    ruleType,
    async evaluate({ tenantId, policyDomain, rule, now }) {
      if (!policyDomain || policyDomain !== rule.subjectDomain)
        throw new Error("Assessment alert scope mismatch");
      if (ruleType === "dkim-selector-health") {
        const snapshots = await listSelectorSnapshotHistory(db, tenantId, policyDomain);
        // The TXT projection retains twelve snapshots. Use the fingerprint ledger for older rotations.
        const ledger = await createDkimKeyObservationStore(
          createD1DkimKeyObservationDatabase(db),
        ).list(tenantId, policyDomain, now);
        const bySelector = new Map(ledger.map((key) => [key.selector, key]));
        const keys = projectSelectorSnapshotEvidence(snapshots).flatMap((key) => {
          const history = bySelector.get(key.selector);
          if (!history) return [key];
          if (history.providerManaged || history.lastObservedAt !== key.observedAt) return [];
          return [
            {
              ...key,
              firstObservedAt: history.firstObservedAt ?? key.firstObservedAt,
              lastChangedAt: history.lastChangedAt ?? key.lastChangedAt,
            },
          ];
        });
        return batch(selectorAlerts(policyDomain, keys, now));
      }
      const row = await db
        .prepare(`SELECT a.mx_expiries, f.observed, f.status FROM assessment_run a
          LEFT JOIN assessment_finding f ON f.tenant_id=a.tenant_id AND f.assessment_run_id=a.id AND f.check_id='spf-lookup-count'
          WHERE a.tenant_id=? AND a.domain=? AND a.kind='assessment' AND a.outcome IN ('complete','partial')
          ORDER BY a.finished_at DESC, a.id DESC LIMIT 1`)
        .bind(tenantId, policyDomain)
        .first<{ mx_expiries: string | null; observed: string | null; status: string | null }>();
      if (!row) return null;
      if (ruleType === "mx-tls-expiry")
        return row.mx_expiries
          ? batch(expiryAlerts(policyDomain, JSON.parse(row.mx_expiries), now))
          : null;
      const count = Number(/^(\d+) lookup terms?$/u.exec(row.observed ?? "")?.[1]);
      if (!(count >= 10) || !["pass", "fail", "warn"].includes(row.status ?? "")) return null;
      return {
        eventType: ruleType,
        value: count,
        severity: count > 10 ? "critical" : "warn",
        eventKey: `${ruleType}:${policyDomain}:${count > 10 ? "over" : "full"}`,
        detail: JSON.stringify({ lookupCount: count, limit: 10 }),
      };
    },
  }));
}
