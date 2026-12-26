// SQLite takes the bare decision from the row that supplied MAX. The schema
// makes commit_order unique for a tenant and report, so there is no tie.
export const latestReportOverrideCte = `latest_override AS MATERIALIZED (
  SELECT tenant_id, report_id, decision, MAX(commit_order) AS commit_order
  FROM report_authenticity_override
  WHERE tenant_id = ?1
  GROUP BY tenant_id, report_id
)`;

// Resolve each report's disposition and override before joining its details.
export const reportWithLatestOverrideCte = `${latestReportOverrideCte}, report_with_override AS MATERIALIZED (
  SELECT r.tenant_id, r.id, r.authenticity_effective_disposition,
         latest_override.decision AS override_decision
  FROM report r
  LEFT JOIN latest_override
    ON latest_override.tenant_id = r.tenant_id AND latest_override.report_id = r.id
  WHERE r.tenant_id = ?1
)`;
