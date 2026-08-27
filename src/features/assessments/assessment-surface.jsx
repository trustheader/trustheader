import ComplianceTrend from "../../client/compliance-trend.jsx";
import { Panel, StatusPill } from "../../client/design-system.jsx";
import {
  formatAssessmentScore,
  formatOperatorTimestamp,
  Timestamp,
} from "../../client/presentation.jsx";

const POSTURE_TILES = [
  { id: "spf", label: "SPF" },
  { id: "dkim", label: "DKIM" },
  { id: "dmarc", label: "DMARC" },
  { id: "mta-sts", label: "MTA-STS" },
];

const STATUS_PRIORITY = {
  fail: 0,
  error: 1,
  warn: 2,
  skipped: 3,
  info: 4,
  pass: 5,
};

export default function AssessmentSurface({
  history,
  detail,
  selectorHealth,
  complianceTrend,
  onRangeChange,
}) {
  const policyDomain = detail?.policyDomain ?? selectorHealth.policyDomain;
  return (
    <div className="assessment-surface" data-feature="assessment-surface">
      <header className="page-heading">
        <p
          className="eyebrow assessment-eyebrow"
          style={{
            display: "inline-flex",
            alignItems: "center",
            marginBottom: "0.625rem",
            padding: "0.25rem 0.625rem",
            borderRadius: "999px",
            color: "var(--color-accent-product)",
            background: "var(--color-accent-product-light)",
          }}
        >
          Domain posture
        </p>
        <h1>{policyDomain}</h1>
        <p>
          Current findings, assessment history, report-observed DKIM selector health, and
          count-weighted aligned authentication over time.
        </p>
      </header>

      {detail === null ? null : (
        <>
          <AssessmentScorePanel detail={detail} history={history} />
          <AssessmentPostureTiles detail={detail} />
        </>
      )}

      {detail === null ? (
        <section className="empty-state" aria-labelledby="assessment-empty">
          <h2 id="assessment-empty">No completed assessment yet</h2>
          <p>
            Queue an assessment, then return here when the run appears in the authenticated
            assessment history.
          </p>
        </section>
      ) : (
        <AssessmentDetails detail={detail} />
      )}
      <AssessmentHistory history={history} />
      <SelectorHealth response={selectorHealth} />
      <AssessmentTrend complianceTrend={complianceTrend} onRangeChange={onRangeChange} />
    </div>
  );
}

export function AssessmentScorePanel({ detail, history }) {
  const comparison = history.find((run) => run.runId === detail.runId);
  const score = detail.score.derivedScore;
  return (
    <Panel
      className="assessment-score-panel"
      aria-label="Assessment score"
      style={{ marginTop: "1.75rem" }}
    >
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          gap: "1.5rem",
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        <div style={{ display: "flex", alignItems: "baseline", gap: "0.75rem" }}>
          <span
            className="assessment-score-value"
            data-presentation="rounded-score"
            style={{
              font: "700 2.25rem/1 var(--font-mono)",
              letterSpacing: "-0.02em",
            }}
          >
            {score === null ? "Not available" : formatAssessmentScore(score)}
          </span>
          {score === null ? null : (
            <span>
              / 100
              {detail.score.grade === null ? "" : ` · Grade ${detail.score.grade}`}
            </span>
          )}
        </div>
        {comparison?.scoreChange === null || comparison === undefined ? (
          <StatusPill tone="neutral">No previous run</StatusPill>
        ) : (
          <StatusPill tone={comparison.scoreChange < 0 ? "ember" : "success"}>
            {formatChange(comparison.scoreChange)} vs previous run ·{" "}
            <Timestamp value={comparison.startedAt} />
          </StatusPill>
        )}
      </div>
      <p className="assessment-score-weight" style={{ marginBottom: 0 }}>
        {formatWeight(detail.score.earnedWeight)} earned weight ÷{" "}
        {formatWeight(detail.score.availableWeight)} available weight.{" "}
        {skippedWording(detail.score.skippedCount)}
      </p>
    </Panel>
  );
}

export function AssessmentPostureTiles({ detail }) {
  return (
    <div
      className="assessment-posture-grid"
      style={{
        display: "grid",
        gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))",
        gap: "1rem",
        margin: "2rem 0",
      }}
    >
      {POSTURE_TILES.map((tile) => {
        const findings = postureFindings(detail.groups, tile.id);
        const status = summarizeStatus(findings);
        return (
          <section
            className="panel assessment-posture-tile"
            key={tile.id}
            data-category={tile.id}
            data-status={status}
            aria-labelledby={`finding-category-${tile.id}`}
            style={{
              minWidth: 0,
              padding: "1.1rem 1.25rem",
              borderStyle: status === "skipped" ? "dashed" : undefined,
            }}
          >
            <div
              className="assessment-posture-tile-heading"
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "0.625rem",
                paddingBottom: "0.5rem",
                borderBottom: "1px solid var(--color-border)",
              }}
            >
              <h2 id={`finding-category-${tile.id}`} style={{ margin: 0, fontSize: "0.9375rem" }}>
                {tile.label}
              </h2>
              <StatusPill tone={statusTone(status)}>{statusLabel(status)}</StatusPill>
            </div>
            {findings.length === 0 ? (
              <p role="note">No {tile.label} finding was recorded for this run.</p>
            ) : (
              <div className="assessment-posture-findings">
                {findings.map((finding) => (
                  <AssessmentFinding key={finding.checkId} finding={finding} />
                ))}
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}

export function AssessmentHistory({ history }) {
  return (
    <section
      className="panel panel-flush assessment-history"
      aria-labelledby="assessment-history-heading"
    >
      <h2 id="assessment-history-heading">Assessment history</h2>
      {history.length === 0 ? (
        <p>No assessment runs are available for this domain.</p>
      ) : (
        <div className="table-scroll" tabIndex="0" aria-label="Scrollable assessment history table">
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <caption style={{ textAlign: "left" }}>Newest posture runs and score changes</caption>
            <thead>
              <tr>
                <th scope="col">Started</th>
                <th scope="col">Outcome</th>
                <th scope="col">Score</th>
                <th scope="col">Change</th>
                <th scope="col">Runs</th>
              </tr>
            </thead>
            <tbody>
              {history.map((run) => (
                <tr key={run.runId} data-outcome={run.outcome}>
                  <th scope="row">
                    <a
                      href={`/assessments?policyDomain=${encodeURIComponent(run.policyDomain)}&runId=${run.runId}`}
                    >
                      <Timestamp value={run.startedAt} />
                    </a>
                  </th>
                  <td>{run.outcome}</td>
                  <td>{formatScore(run.score, run.grade)}</td>
                  <td>{formatChange(run.scoreChange)}</td>
                  <td>
                    {run.repeatCount === 1
                      ? "1 run"
                      : `${run.repeatCount} identical consecutive runs`}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

export function AssessmentDetails({ detail }) {
  const additionalGroups = detail.groups
    .map((group) => ({
      ...group,
      findings: group.findings.filter((finding) => !isPostureFinding(finding)),
    }))
    .filter((group) => group.findings.length > 0);

  return (
    <section aria-labelledby="assessment-results-heading">
      <h2 id="assessment-results-heading">Assessment results</h2>
      {additionalGroups.map((group) => (
        <section key={group.category} aria-labelledby={`finding-category-${group.category}`}>
          <h3 id={`finding-category-${group.category}`}>{group.category.toUpperCase()}</h3>
          {group.findings.map((finding) => (
            <AssessmentFinding key={finding.checkId} finding={finding} />
          ))}
        </section>
      ))}

      <section aria-labelledby="check-catalogue-heading">
        <h3 id="check-catalogue-heading">Check catalogue</h3>
        {detail.catalogue.map((entry) => (
          <article id={entry.anchor} key={entry.checkId} style={{ marginBottom: "1rem" }}>
            <h4>{entry.title}</h4>
            <p>
              {entry.category.toUpperCase()} · {entry.severity}
            </p>
            <p>{entry.rationale}</p>
            <p>
              <strong>Remediation:</strong> {entry.remediation}
            </p>
          </article>
        ))}
      </section>
    </section>
  );
}

// Kept as a compatibility export for callers that render the result block on
// its own. AssessmentSurface uses the TrustHeader sections above directly.
export function AssessmentResults({ detail, history = [] }) {
  return (
    <>
      <AssessmentScorePanel detail={detail} history={history} />
      <AssessmentPostureTiles detail={detail} />
      <AssessmentDetails detail={detail} />
    </>
  );
}

function AssessmentFinding({ finding }) {
  return (
    <article
      className="assessment-finding"
      data-status={finding.status}
      data-severity={finding.severity}
      style={{
        border: finding.status === "skipped" ? "2px dashed currentColor" : "1px solid currentColor",
        borderRadius: "0.5rem",
        padding: "1rem",
        marginTop: "0.75rem",
      }}
    >
      <StatusPill tone={statusTone(finding.status)}>
        {finding.severity.toUpperCase()} · {statusLabel(finding.status)}
      </StatusPill>
      <h3>{finding.title}</h3>
      {finding.status === "skipped" ? (
        <p role="note">
          <strong>Skipped — not a pass.</strong> {finding.skipReason}
        </p>
      ) : null}
      <div>
        <strong>Remediation</strong>
        <p>{finding.remediation}</p>
        {finding.expected === null ? null : (
          <p>
            Target or record to publish: <code>{finding.expected}</code>
          </p>
        )}
      </div>
      {finding.observed === null ? null : (
        <p>
          <strong>Observed:</strong> {finding.observed}
        </p>
      )}
      {finding.detail === null || finding.status === "skipped" ? null : <p>{finding.detail}</p>}
      <a href={`#${finding.catalogueAnchor}`}>Read this check in the catalogue</a>
    </article>
  );
}

export function SelectorHealth({ response }) {
  return (
    <section aria-labelledby="selector-health-heading">
      <h2 id="selector-health-heading">DKIM selector health</h2>
      <aside
        role="note"
        data-best-effort={String(response.catalogueCoverage.bestEffort)}
        data-complete={String(response.catalogueCoverage.complete)}
        style={{
          border: "2px dashed currentColor",
          padding: "1rem",
          marginBottom: "1rem",
        }}
      >
        <strong>Best-effort, incomplete selector catalogue.</strong>{" "}
        {response.catalogueCoverage.limitation}
      </aside>
      {response.selectors.length === 0 ? (
        <p>
          No report-observed or catalogue-discovered selectors are available. This is not evidence
          that the domain has no selectors.
        </p>
      ) : (
        <div
          className="table-scroll"
          tabIndex="0"
          aria-label="Scrollable DKIM selector health table"
        >
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <caption style={{ textAlign: "left" }}>
              Report-weighted selector results and current DNS posture
            </caption>
            <thead>
              <tr>
                <th scope="col">Selector</th>
                <th scope="col">Discovery source</th>
                <th scope="col">First / last seen</th>
                <th scope="col">Pass rate</th>
                <th scope="col">DNS and key</th>
                <th scope="col">Rotation</th>
              </tr>
            </thead>
            <tbody>
              {response.selectors.map((selector) => (
                <tr
                  key={selector.selector}
                  data-dns-state={selector.dnsState}
                  data-alert={selector.dnsRecordMissing ? "critical" : "none"}
                >
                  <th scope="row">
                    <code>{selector.selector}</code>
                  </th>
                  <td>
                    {selector.discoverySources
                      .map((source) => discoverySource(source, selector.catalogueOperator))
                      .join(", ")}
                    {selector.sourceIps.length === 0 ? null : (
                      <small style={{ display: "block" }}>{selector.sourceIps.join(", ")}</small>
                    )}
                  </td>
                  <td>
                    {formatEpoch(selector.firstSeen)} / {formatEpoch(selector.lastSeen)}
                  </td>
                  <td>
                    {formatRate(selector.passRate)}
                    {selector.passRateHistory.length === 0 ? null : (
                      <details>
                        <summary>Daily history</summary>
                        <ul>
                          {selector.passRateHistory.map((point) => (
                            <li key={point.date}>
                              {point.date}: {formatRate(point.passRate)} ({point.passMessages}/
                              {point.totalMessages})
                            </li>
                          ))}
                        </ul>
                      </details>
                    )}
                  </td>
                  <td>
                    {selector.dnsRecordMissing ? (
                      <strong>DNS record missing — mail using this selector fails DKIM</strong>
                    ) : selector.dnsState === "ambiguous" ? (
                      <strong>
                        DNS answers are ambiguous
                        {selector.snapshotEvidence === null ||
                        selector.snapshotEvidence === undefined
                          ? ""
                          : ` (${String(selector.snapshotEvidence.answerCount)} TXT records)`}
                      </strong>
                    ) : selector.dnsState === "unresolved" ? (
                      <strong>DNS lookup was unresolved</strong>
                    ) : (
                      <span>{selector.dnsState}</span>
                    )}
                    <small style={{ display: "block" }}>{selector.keyStrength.label}</small>
                  </td>
                  <td>{rotationLabel(selector.rotationStale)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

export function AssessmentTrend({ complianceTrend, onRangeChange }) {
  return (
    <section
      className="panel assessment-trend-panel"
      aria-labelledby="trend-heading"
      style={{ marginTop: "2rem" }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "baseline",
          justifyContent: "space-between",
          gap: "1rem",
          flexWrap: "wrap",
        }}
      >
        <div>
          <h2 id="trend-heading">Aligned authentication, {complianceTrend.policyDomain}</h2>
          <p className="muted">Last {complianceTrend.rangeDays} days · count-weighted</p>
        </div>
        <div>
          <p role="note">{complianceTrend.coverage.limitation}</p>
          {complianceTrend.coverage.reportInclusionMessageCounts?.operatorIncluded > 0 ? (
            <p role="note">
              {complianceTrend.coverage.operatorIncludedNotAuthentic}{" "}
              {complianceTrend.coverage.reportInclusionMessageCounts.operatorIncluded} messages in
              this trend were operator-included.
            </p>
          ) : null}
        </div>
      </div>
      <ComplianceTrend
        points={complianceTrend.points}
        rangeDays={complianceTrend.rangeDays}
        onRangeChange={onRangeChange}
      />
      <div
        className="assessment-trend-legend"
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "0.75rem",
          marginTop: "0.75rem",
          paddingTop: "0.75rem",
          borderTop: "1px solid var(--color-border)",
        }}
      >
        <span>Aligned pass rate</span>
        <span>{trendEndpoints(complianceTrend.points)}</span>
      </div>
    </section>
  );
}

function statusLabel(status) {
  switch (status) {
    case "pass":
      return "Pass";
    case "fail":
      return "Fail";
    case "warn":
      return "Warning";
    case "info":
      return "Information";
    case "skipped":
      return "Skipped";
    case "error":
      return "Error";
    case "not-assessed":
      return "Not assessed";
    default:
      return status;
  }
}

function statusTone(status) {
  switch (status) {
    case "pass":
      return "success";
    case "warn":
      return "warn";
    case "info":
      return "info";
    case "fail":
    case "error":
      return "ember";
    case "skipped":
    case "not-assessed":
    default:
      return "neutral";
  }
}

function postureFindings(groups, tileId) {
  return groups.flatMap((group) =>
    group.findings.filter((finding) =>
      tileId === "mta-sts" ? finding.checkId === "tls-mta-sts" : finding.category === tileId,
    ),
  );
}

function isPostureFinding(finding) {
  return (
    finding.category === "spf" ||
    finding.category === "dkim" ||
    finding.category === "dmarc" ||
    finding.checkId === "tls-mta-sts"
  );
}

function summarizeStatus(findings) {
  if (findings.length === 0) return "not-assessed";
  return findings.reduce(
    (current, finding) =>
      STATUS_PRIORITY[finding.status] < STATUS_PRIORITY[current] ? finding.status : current,
    findings[0].status,
  );
}

function skippedWording(count) {
  if (count === 0) return "No checks were skipped.";
  return `${count} ${count === 1 ? "check was" : "checks were"} skipped and excluded from both the numerator and the denominator.`;
}

function formatWeight(weight) {
  return weight.toFixed(2);
}

function discoverySource(source, catalogueOperator) {
  if (source === "report-observed") return "Report observed";
  if (source === "operator") return "Operator added";
  return `Catalogue probe${catalogueOperator === null ? "" : ` (${catalogueOperator})`}`;
}

function formatScore(score, grade) {
  if (score === null) return "Not available";
  return `${formatAssessmentScore(score)}${grade === null ? "" : ` · ${grade}`}`;
}

function formatChange(change) {
  if (change === null) return "No comparison";
  return formatAssessmentScore(change, { signed: true });
}

function formatEpoch(epoch) {
  return epoch === null
    ? "Not observed"
    : formatOperatorTimestamp(new Date(epoch * 1_000).toISOString());
}

function formatRate(rate) {
  return rate === null ? "Not observed" : `${rate.toFixed(2)}%`;
}

function trendEndpoints(points) {
  const reported = points.filter((point) => !point.gap && point.alignedPassRate !== null);
  if (reported.length === 0) return "No reported values";
  const first = reported[0].alignedPassRate;
  const last = reported[reported.length - 1].alignedPassRate;
  return `${formatTrendRate(first)} → ${formatTrendRate(last)}`;
}

function formatTrendRate(rate) {
  return rate === null ? "Not available" : `${rate.toFixed(1)}%`;
}

function rotationLabel(stale) {
  if (stale === null) return "Not assessed";
  return stale ? "Stale rotation" : "Within rotation window";
}
