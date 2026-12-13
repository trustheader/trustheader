import type { LookalikeFinding } from "../assessment/checks/lookalike";
import { readTxtAnswer } from "../assessment/checks/txt";
import type { Resolver } from "../shared/resolver";

async function liveness(resolver: Resolver, candidate: string) {
  async function signal(kind: "mx" | "a" | "spf" | "dmarc") {
    try {
      const response = await resolver.query(
        kind === "dmarc" ? "_dmarc." + candidate : candidate,
        kind === "mx" ? "MX" : kind === "a" ? "A" : "TXT",
      );
      if (kind === "spf" || kind === "dmarc") {
        const pattern = kind === "spf" ? /^v=spf1(?: |$)/iu : /^v=DMARC1(?:\s*;|$)/u;
        return Number(readTxtAnswer(response).records.some((record) => pattern.test(record)));
      }
      if (response.transport !== "json" || response.message.TC) return null;
      if (response.message.Status === 3) return 0;
      if (response.message.Status !== 0) return null;
      return Number(
        (response.message.Answer ?? []).some((r) =>
          kind === "a" ? r.type === 1 : r.type === 15 && /^\d+\s+[^.\s]/u.test(r.data),
        ),
      );
    } catch {
      return null;
    }
  }
  return Promise.all([signal("mx"), signal("a"), signal("spf"), signal("dmarc")]);
}

export async function persistFindings(
  database: D1Database,
  tenantId: string,
  domain: string,
  findings: readonly LookalikeFinding[],
  resolver?: Resolver,
) {
  const cache = new Map<string, (number | null)[]>();
  const budget = 16;
  let nextCursor: string | undefined;
  if (resolver) {
    const candidates = [...new Set(findings.flatMap((finding) => finding.candidates))].sort();
    let start = 0;
    if (candidates.length > budget) {
      const row = await database
        .prepare(
          "SELECT lookalike_liveness_cursor FROM monitored_domain WHERE tenant_id=? AND domain=?",
        )
        .bind(tenantId, domain)
        .first<{ lookalike_liveness_cursor: string | null }>();
      const cursor = row?.lookalike_liveness_cursor ?? "";
      start = Math.max(
        0,
        candidates.findIndex((name) => name > cursor),
      );
    }
    const selected = candidates.slice(start, start + budget);
    if (selected.length < budget)
      selected.push(...candidates.slice(0, Math.min(start, budget - selected.length)));
    for (const candidate of selected) {
      cache.set(candidate, await liveness(resolver, candidate));
      if (candidates.length > budget) nextCursor = candidate;
    }
  }
  const statements: D1PreparedStatement[] = [];
  for (const finding of findings) {
    for (const candidate of finding.candidates) {
      const signals = cache.get(candidate);
      statements.push(
        database
          .prepare(`INSERT INTO lookalike_finding
 (tenant_id,domain,candidate,issuance_id,observed_at,expires_at,techniques,source,mx,a,spf,dmarc)
 VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
 ON CONFLICT(tenant_id,domain,candidate,issuance_id) DO UPDATE SET
 ${signals ? "mx=excluded.mx,a=excluded.a,spf=excluded.spf,dmarc=excluded.dmarc," : ""}
 techniques=excluded.techniques,source=excluded.source`)
          .bind(
            tenantId,
            domain,
            candidate,
            finding.key,
            finding.issuance.observedAt,
            finding.issuance.notAfter,
            finding.techniques.join(", "),
            finding.source,
            ...(signals ?? [null, null, null, null]),
          ),
      );
      if (statements.length === 50) await database.batch(statements.splice(0));
    }
  }
  if (nextCursor)
    statements.push(
      database
        .prepare(
          "UPDATE monitored_domain SET lookalike_liveness_cursor=? WHERE tenant_id=? AND domain=?",
        )
        .bind(nextCursor, tenantId, domain),
    );
  if (statements.length) await database.batch(statements);
}
