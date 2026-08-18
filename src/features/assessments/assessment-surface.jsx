import ComplianceTrend from '../../client/compliance-trend.jsx';

export default function AssessmentSurface({
  history,
  detail,
  selectorHealth,
  complianceTrend,
  onRangeChange,
}) {
  return (
    <div data-feature="assessment-surface">
      <div className="page-heading">
        <p className="eyebrow">Domain posture</p>
        <h1>{detail?.policyDomain ?? selectorHealth.policyDomain}</h1>
        <p>
          Current remediation, assessment history, report-observed selector
          health, and count-weighted aligned authentication.
        </p>
      </div>

      <AssessmentHistory history={history} />
      {detail === null ? (
        <section className="empty-state" aria-labelledby="assessment-empty">
          <h2 id="assessment-empty">No completed assessment yet</h2>
          <p>
            Queue an assessment, then return here when the run appears in the
            authenticated assessment history.
          </p>
        </section>
      ) : (
        <AssessmentResults detail={detail} />
      )}
      <SelectorHealth response={selectorHealth} />
      <section aria-labelledby="trend-heading">
        <h2 id="trend-heading">Aligned authentication over time</h2>
        <p role="note">{complianceTrend.coverage.limitation}</p>
        <ComplianceTrend
          points={complianceTrend.points}
          rangeDays={complianceTrend.rangeDays}
          onRangeChange={onRangeChange}
        />
      </section>
    </div>
  );
}

export function AssessmentHistory({ history }) {
  return (
    <section aria-labelledby="assessment-history-heading">
      <h2 id="assessment-history-heading">Assessment history</h2>
      {history.length === 0 ? (
        <p>No assessment runs are available for this domain.</p>
      ) : (
        <div
          className="table-scroll"
          tabIndex="0"
          aria-label="Scrollable assessment history table"
        >
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <caption style={{ textAlign: 'left' }}>
              Newest posture runs and score changes
            </caption>
            <thead>
              <tr>
                <th scope="col">Started</th>
                <th scope="col">Outcome</th>
                <th scope="col">Score</th>
                <th scope="col">Change</th>
              </tr>
            </thead>
            <tbody>
              {history.map((run) => (
                <tr key={run.runId} data-outcome={run.outcome}>
                  <th scope="row">
                    <a
                      href={`/assessments?policyDomain=${encodeURIComponent(run.policyDomain)}&runId=${run.runId}`}
                    >
                      {run.startedAt}
                    </a>
                  </th>
                  <td>{run.outcome}</td>
                  <td>{formatScore(run.score, run.grade)}</td>
                  <td>{formatChange(run.scoreChange)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

export function AssessmentResults({ detail }) {
  return (
    <section aria-labelledby="assessment-results-heading">
      <h2 id="assessment-results-heading">Assessment results</h2>
      <div
        aria-label="Score derivation"
        style={{
          border: '1px solid currentColor',
          borderRadius: '0.5rem',
          padding: '1rem',
          marginBottom: '1rem',
        }}
      >
        <strong>
          {detail.score.derivedScore === null
            ? 'No score available'
            : `${detail.score.derivedScore.toFixed(2)} / 100`}
          {detail.score.grade === null ? '' : ` · Grade ${detail.score.grade}`}
        </strong>
        <p>
          {detail.score.earnedWeight} earned weight ÷{' '}
          {detail.score.availableWeight} available weight.{' '}
          {detail.score.skippedCount} skipped{' '}
          {detail.score.skippedCount === 1 ? 'check was' : 'checks were'}{' '}
          excluded from both numerator and denominator.
        </p>
      </div>

      {detail.groups.map((group) => (
        <section
          key={group.category}
          aria-labelledby={`finding-category-${group.category}`}
        >
          <h3 id={`finding-category-${group.category}`}>
            {group.category.toUpperCase()}
          </h3>
          {group.findings.map((finding) => (
            <article
              key={finding.checkId}
              data-status={finding.status}
              data-severity={finding.severity}
              style={{
                border:
                  finding.status === 'skipped'
                    ? '2px dashed currentColor'
                    : '1px solid currentColor',
                borderRadius: '0.5rem',
                padding: '1rem',
                marginBottom: '0.75rem',
              }}
            >
              <p>
                <strong>{finding.severity.toUpperCase()}</strong> ·{' '}
                <span>{statusLabel(finding.status)}</span>
              </p>
              <h4>{finding.title}</h4>
              {finding.status === 'skipped' ? (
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
              {finding.detail === null ||
              finding.status === 'skipped' ? null : (
                <p>{finding.detail}</p>
              )}
              <a href={`#${finding.catalogueAnchor}`}>
                Read this check in the catalogue
              </a>
            </article>
          ))}
        </section>
      ))}

      <section aria-labelledby="check-catalogue-heading">
        <h3 id="check-catalogue-heading">Check catalogue</h3>
        {detail.catalogue.map((entry) => (
          <article
            id={entry.anchor}
            key={entry.checkId}
            style={{ marginBottom: '1rem' }}
          >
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

export function SelectorHealth({ response }) {
  return (
    <section aria-labelledby="selector-health-heading">
      <h2 id="selector-health-heading">DKIM selector health</h2>
      <aside
        role="note"
        data-best-effort={String(response.catalogueCoverage.bestEffort)}
        data-complete={String(response.catalogueCoverage.complete)}
        style={{
          border: '2px dashed currentColor',
          padding: '1rem',
          marginBottom: '1rem',
        }}
      >
        <strong>Best-effort, incomplete selector catalogue.</strong>{' '}
        {response.catalogueCoverage.limitation}
      </aside>
      {response.selectors.length === 0 ? (
        <p>
          No report-observed or catalogue-discovered selectors are available.
          This is not evidence that the domain has no selectors.
        </p>
      ) : (
        <div
          className="table-scroll"
          tabIndex="0"
          aria-label="Scrollable DKIM selector health table"
        >
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <caption style={{ textAlign: 'left' }}>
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
                  data-alert={selector.dnsRecordMissing ? 'critical' : 'none'}
                >
                  <th scope="row">
                    <code>{selector.selector}</code>
                  </th>
                  <td>
                    {selector.discoverySources
                      .map((source) =>
                        discoverySource(source, selector.catalogueOperator),
                      )
                      .join(', ')}
                    {selector.sourceIps.length === 0 ? null : (
                      <small style={{ display: 'block' }}>
                        {selector.sourceIps.join(', ')}
                      </small>
                    )}
                  </td>
                  <td>
                    {formatEpoch(selector.firstSeen)} /{' '}
                    {formatEpoch(selector.lastSeen)}
                  </td>
                  <td>
                    {formatRate(selector.passRate)}
                    {selector.passRateHistory.length === 0 ? null : (
                      <details>
                        <summary>Daily history</summary>
                        <ul>
                          {selector.passRateHistory.map((point) => (
                            <li key={point.date}>
                              {point.date}: {formatRate(point.passRate)} (
                              {point.passMessages}/{point.totalMessages})
                            </li>
                          ))}
                        </ul>
                      </details>
                    )}
                  </td>
                  <td>
                    {selector.dnsRecordMissing ? (
                      <strong>
                        DNS record missing — mail using this selector fails DKIM
                      </strong>
                    ) : (
                      <span>{selector.dnsState}</span>
                    )}
                    <small style={{ display: 'block' }}>
                      {selector.keyStrength.label}
                    </small>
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

function statusLabel(status) {
  switch (status) {
    case 'pass':
      return 'Pass';
    case 'fail':
      return 'Fail';
    case 'warn':
      return 'Warning';
    case 'info':
      return 'Information';
    case 'skipped':
      return 'Skipped';
    case 'error':
      return 'Error';
    default:
      return status;
  }
}

function discoverySource(source, catalogueOperator) {
  return source === 'report-observed'
    ? 'Report observed'
    : `Catalogue probe${catalogueOperator === null ? '' : ` (${catalogueOperator})`}`;
}

function formatScore(score, grade) {
  if (score === null) return 'Not available';
  return `${score.toFixed(2)}${grade === null ? '' : ` · ${grade}`}`;
}

function formatChange(change) {
  if (change === null) return 'No comparison';
  return `${change > 0 ? '+' : ''}${change.toFixed(2)}`;
}

function formatEpoch(epoch) {
  return epoch === null
    ? 'Not observed'
    : new Date(epoch * 1_000).toISOString().slice(0, 10);
}

function formatRate(rate) {
  return rate === null ? 'Not observed' : `${rate.toFixed(2)}%`;
}

function rotationLabel(stale) {
  if (stale === null) return 'Not assessed';
  return stale ? 'Stale rotation' : 'Within rotation window';
}
