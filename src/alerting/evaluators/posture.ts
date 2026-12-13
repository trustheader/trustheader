import type { AlertRuleEvaluatorV1 } from "../evaluation";

export function postureEvaluators(db: D1Database): AlertRuleEvaluatorV1[] {
  return ["lookalike", "bimi-expiry"].map((ruleType) => ({
    ruleType,
    async evaluate({ tenantId, policyDomain, rule, now }) {
      if (!policyDomain || policyDomain !== rule.subjectDomain) return null;
      if (ruleType === "lookalike") {
        const rows = await db
          .prepare(`SELECT f.id,f.candidate,f.mx,f.a,f.spf,f.dmarc FROM lookalike_finding f JOIN monitored_domain d USING(tenant_id,domain)
WHERE tenant_id=? AND domain=? AND is_active=1 AND dismissed_at IS NULL AND (mx=1 OR a=1 OR spf=1 OR dmarc=1) AND julianday(expires_at)>julianday(?)
ORDER BY observed_at DESC,f.id DESC`)
          .bind(tenantId, policyDomain, now.toISOString())
          .all<{ id: string }>();
        const [first, ...additionalSignals] = rows.results.map((row) => ({
          eventType: ruleType,
          eventKey: ruleType + ":" + policyDomain + ":" + String(row.id),
          severity: rule.severity,
          value: 1,
          detail: JSON.stringify(row),
        }));
        return first ? { ...first, additionalSignals } : null;
      }
      const row = await db
        .prepare(`SELECT a.certificate_expires_at,
 (SELECT f.observed FROM assessment_run r JOIN assessment_finding f ON r.tenant_id=f.tenant_id AND r.id=f.assessment_run_id
 WHERE r.tenant_id=d.tenant_id AND r.domain=?2 AND r.finished_at IS NOT NULL AND f.check_id='bimi-certificate'
 ORDER BY r.started_at DESC,r.id DESC LIMIT 1) AS observed
 FROM monitored_domain d LEFT JOIN hosted_bimi_asset a USING(tenant_id,domain)
 WHERE d.tenant_id=?1 AND domain=?2 AND d.is_active=1`)
        .bind(tenantId, policyDomain)
        .first<{ certificate_expires_at: string | null; observed: string | null }>();
      const assessed = /; notAfter=([^;]+); type=(?:VMC|CMC)$/u.exec(row?.observed ?? "")?.[1];
      const expiry = Math.min(
        ...[assessed, row?.certificate_expires_at]
          .map((value) => Date.parse(value ?? ""))
          .filter((value) => value > now.getTime()),
      );
      const days = [7, 14, 30].find((limit) => expiry - now.getTime() <= limit * 86400000);
      if (!days) return null;
      const expiresAt = new Date(expiry).toISOString();
      return {
        eventType: ruleType,
        eventKey: [ruleType, policyDomain, expiresAt, days].join(":"),
        severity: rule.severity,
        value: 1,
        detail: JSON.stringify({ expiresAt, days }),
      };
    },
  }));
}
