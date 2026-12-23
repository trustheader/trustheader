import type { ApiRouteDescriptor } from "../contract";
import { apiError, apiSuccess, hasRequestBody } from "../http";
export interface LookalikeDependencies {
  readonly lookalikeDatabase?: D1Database;
}
export const routes = [
  {
    method: "GET",
    path: "/api/v1/domains/:domain/lookalikes",
    access: "authenticated",
    handler: handle,
  },
  {
    method: "POST",
    path: "/api/v1/domains/:domain/lookalikes/:id/dismiss",
    access: "operator",
    handler: handle,
  },
] as const satisfies readonly ApiRouteDescriptor[];
export async function handle(
  request: Request,
  context: LookalikeDependencies & { tenantId: string },
) {
  const url = new URL(request.url);
  const match =
    /^\/api\/v1\/domains\/([a-z0-9.-]+)\/lookalikes(?:\/([a-f0-9]{32})\/dismiss)?$/u.exec(
      url.pathname,
    );
  if (!match) return null;
  const [, domain, id] = match;
  const db = context.lookalikeDatabase;
  if (!db) return apiError(503, "configuration-error", "Lookalike monitoring unavailable");
  if (hasRequestBody(request) || url.search || request.method !== (id ? "POST" : "GET"))
    return apiError(400, "invalid-request", "Invalid triage request");
  if (id) {
    const result = await db
      .prepare(
        `UPDATE lookalike_finding SET dismissed_at=CURRENT_TIMESTAMP
         WHERE tenant_id=? AND domain=? AND id=? AND dismissed_at IS NULL
           AND EXISTS (
             SELECT 1 FROM monitored_domain d
             WHERE d.tenant_id=lookalike_finding.tenant_id
               AND d.domain=lookalike_finding.domain AND d.is_active=1
           )`,
      )
      .bind(context.tenantId, domain, id)
      .run();
    return result.meta.changes === 1
      ? apiSuccess({ dismissed: true })
      : apiError(404, "resource-not-found", "Finding not found");
  }
  const { results } = await db
    .prepare(`SELECT id,candidate,source,observed_at,expires_at,techniques,mx,a,spf,dmarc
 FROM lookalike_finding JOIN monitored_domain USING(tenant_id,domain)
 WHERE tenant_id=? AND domain=? AND is_active=1 AND dismissed_at IS NULL
 ORDER BY observed_at DESC,id DESC LIMIT 100`)
    .bind(context.tenantId, domain)
    .all();
  return apiSuccess({ findings: results });
}
