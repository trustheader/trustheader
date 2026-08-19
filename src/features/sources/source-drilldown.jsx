export default function SourceDrilldown({
  data,
  forwarding,
  actionsAvailable = true,
  onApprove,
  onTag,
  onMarkThirdParty,
  onForwardingDecision,
  historyHasMore = false,
  historyLoading = false,
  historyError = null,
  onLoadMoreHistory,
}) {
  const { source, history, selectors, labels } = data;

  return (
    <article aria-labelledby="source-heading">
      <div className="page-heading page-heading-with-action">
        <div>
          <p className="eyebrow">Source drilldown</p>
          <h1 id="source-heading">{source.ip}</h1>
          <p>
            Full retained detail history. Permanent raw reports remain in the
            archive, while this view follows the rolling D1 detail window.
          </p>
        </div>
        <div aria-label="Source actions">
          <button
            type="button"
            disabled={!actionsAvailable}
            onClick={() => onApprove?.(source.ip)}
          >
            Approve source
          </button>{' '}
          <button
            type="button"
            disabled={!actionsAvailable}
            onClick={() => onTag?.(source.ip)}
          >
            Add tag or note
          </button>{' '}
          <button
            type="button"
            disabled={!actionsAvailable}
            onClick={() => onMarkThirdParty?.(source.ip)}
          >
            Mark third-party
          </button>
        </div>
      </div>

      <section className="panel" aria-labelledby="enrichment-heading">
        <h2 id="enrichment-heading">Enrichment</h2>
        <dl className="boundary-list">
          <div>
            <dt>Network</dt>
            <dd>
              {source.asn === null ? 'ASN unavailable' : `AS${source.asn}`}
              {source.networkOperator ? ` · ${source.networkOperator}` : ''}
            </dd>
          </div>
          <div>
            <dt>PTR</dt>
            <dd>{source.ptr ?? 'Not available'}</dd>
          </div>
          <div>
            <dt>Forward-confirmed DNS</dt>
            <dd>{formatBoolean(source.fcrdnsOk)}</dd>
          </div>
          <div>
            <dt>Observed</dt>
            <dd>
              {source.firstSeen} to {source.lastSeen}
            </dd>
          </div>
        </dl>
      </section>

      {!actionsAvailable ? (
        <p className="notice" role="note">
          Source decisions are read-only until their history and mutation API
          contract is frozen.
        </p>
      ) : null}

      <ForwardingPanel
        forwarding={forwarding}
        sourceIp={source.ip}
        actionsAvailable={actionsAvailable}
        onDecision={onForwardingDecision}
      />

      <section aria-labelledby="labels-heading">
        <h2 id="labels-heading">Operator context</h2>
        {labels.length === 0 ? (
          <p>No operator tags or notes have been recorded.</p>
        ) : (
          <ul>
            {labels.map((label) => (
              <li key={label.label}>
                <strong>{label.label}</strong>
                {label.isApproved ? ' · approved' : ''}
                {label.note ? ` — ${label.note}` : ''}
                <small> Updated {label.updatedAt}</small>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="selectors-heading">
        <h2 id="selectors-heading">DKIM selectors seen from this source</h2>
        {selectors.length === 0 ? (
          <p>No selector was reported in the retained detail window.</p>
        ) : (
          <ul>
            {selectors.map((selector) => (
              <li key={`${selector.domain}:${selector.selector}`}>
                <strong>{selector.selector}</strong> for {selector.domain} ·{' '}
                {selector.results.join(', ')} ·{' '}
                {formatEpoch(selector.firstSeen)} to{' '}
                {formatEpoch(selector.lastSeen)}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="history-heading">
        <h2 id="history-heading">Authentication history</h2>
        {data.detailTruncated ? (
          <p className="notice" role="note">
            This view shows the newest 100 retained detail rows. Use the
            filtered export path for a larger bounded extract.
          </p>
        ) : null}
        <div
          className="table-scroll"
          tabIndex="0"
          aria-label="Scrollable source authentication history"
        >
          <table>
            <caption>Retained report rows for {source.ip}</caption>
            <thead>
              <tr>
                <th scope="col">Period</th>
                <th scope="col">Domain</th>
                <th scope="col">Messages</th>
                <th scope="col">Aligned DKIM</th>
                <th scope="col">Aligned SPF</th>
                <th scope="col">Raw authentication</th>
                <th scope="col">Override reason</th>
              </tr>
            </thead>
            <tbody>
              {history.map((point) => (
                <tr key={point.rowId}>
                  <td>
                    {formatEpoch(point.periodStart)}–
                    {formatEpoch(point.periodEnd)}
                  </td>
                  <td>{point.policyDomain}</td>
                  <td>{point.messageCount}</td>
                  <td>{point.dkimEvaluated}</td>
                  <td>{point.spfEvaluated}</td>
                  <td>
                    {formatAuth(point.dkimAuthResults, 'DKIM')}
                    {point.dkimAuthResults.length > 0 &&
                    point.spfAuthResults.length > 0
                      ? '; '
                      : ''}
                    {formatAuth(point.spfAuthResults, 'SPF')}
                  </td>
                  <td>
                    {point.overrideReasons.length === 0
                      ? 'None reported'
                      : point.overrideReasons.map((reason) => (
                          <span key={`${reason.value}:${reason.comment ?? ''}`}>
                            <strong>{reason.name}</strong>: {reason.meaning}
                            {reason.comment
                              ? ` Receiver note: ${reason.comment}`
                              : ''}
                          </span>
                        ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {historyHasMore ? (
          <button
            type="button"
            disabled={historyLoading}
            onClick={() => onLoadMoreHistory?.()}
          >
            {historyLoading
              ? 'Loading older observations…'
              : 'Load older observations'}
          </button>
        ) : null}
        {historyError ? (
          <p className="notice" role="alert">
            Older observations could not be loaded. Use the button to retry.
          </p>
        ) : null}
      </section>
    </article>
  );
}

function ForwardingPanel({
  forwarding,
  sourceIp,
  actionsAvailable,
  onDecision,
}) {
  return (
    <section className="panel" aria-labelledby="forwarding-heading">
      <p className="eyebrow">Heuristic, not certainty</p>
      <h2 id="forwarding-heading">{forwardingLabel(forwarding.label)}</h2>
      <p>
        Confidence: <strong>{forwarding.confidence}</strong>. Most failure
        traffic is forwarding, not attack, so the two patterns are kept separate
        and the evidence is shown.
      </p>
      <ul>
        {forwarding.signals.map((signal) => (
          <li key={signal}>{signal}</li>
        ))}
      </ul>
      <p>
        Likely forwarded: {forwarding.likelyForwardedMessages} messages. Likely
        unauthorised: {forwarding.likelyUnauthorisedMessages} messages.
      </p>
      <button
        type="button"
        disabled={!actionsAvailable}
        onClick={() => onDecision?.(sourceIp, 'confirm-forwarding')}
      >
        Confirm classification
      </button>{' '}
      <button
        type="button"
        disabled={!actionsAvailable}
        onClick={() => onDecision?.(sourceIp, 'reject-forwarding')}
      >
        Reject classification
      </button>
    </section>
  );
}

function formatBoolean(value) {
  if (value === null) return 'Not available';
  return value ? 'Confirmed' : 'Not confirmed';
}

function formatEpoch(value) {
  return new Date(value * 1000).toISOString().slice(0, 10);
}

function formatAuth(results, mechanism) {
  if (results.length === 0) return '';
  return results
    .map((result) => {
      const identity = result.selector
        ? `${result.selector}.${result.domain}`
        : `${result.scope ?? mechanism}.${result.domain}`;
      return `${mechanism} ${identity}: ${result.result}`;
    })
    .join(', ');
}

function forwardingLabel(label) {
  if (label === 'likely-forwarded') return 'Likely forwarded traffic';
  if (label === 'likely-unauthorised') return 'Likely unauthorised traffic';
  return 'Inconclusive forwarding pattern';
}
