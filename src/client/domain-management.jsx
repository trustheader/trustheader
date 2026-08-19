import { useCallback, useEffect, useState } from 'react';

const modeDetails = {
  central: {
    name: 'Central routing',
    detail:
      'Uses a per-domain report token at the reporting domain. It centralises routing while keeping each monitored domain distinct.',
  },
  'per-zone': {
    name: 'Per-domain routing',
    detail:
      'Uses an address at the monitored domain itself. You must operate inbound mail for that domain; the platform publishes no routing record for you.',
  },
};

const statusCopy = {
  published: 'Published',
  missing: 'Missing',
  mismatch: 'Does not match',
  unverifiable: 'Could not be checked',
};

const verificationCopy = {
  verified: 'Verified',
  incomplete: 'Action needed',
  unverifiable: 'Could not be checked',
};

const healthGlyph = {
  verified: '✓',
  incomplete: '!',
  unverifiable: '?',
  unchecked: '◇',
};

const healthCountCopy = (count, singular, plural = `${singular}s`) =>
  `${count} ${count === 1 ? singular : plural}`;

function formatObservationTime(value) {
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? value : date.toLocaleString();
}

/**
 * Build only the changed fields for the frozen PATCH body. Keeping this
 * helper narrow makes it harder for UI-only state to leak onto the wire.
 */
export function buildDomainMutationBody(
  currentDomain,
  requested,
  { preview = false, acknowledgeAddressChange = false } = {},
) {
  const body = {};
  if (requested.ingestMode !== currentDomain.ingestMode) {
    body.ingestMode = requested.ingestMode;
  }
  if (requested.isActive !== currentDomain.isActive) {
    body.isActive = requested.isActive;
  }
  if (preview) body.preview = true;
  if (acknowledgeAddressChange) body.acknowledgeAddressChange = true;
  return body;
}

export function hasDomainChanges(currentDomain, requested) {
  return (
    requested.ingestMode !== currentDomain.ingestMode ||
    requested.isActive !== currentDomain.isActive
  );
}

export function canApplyDomainChange(
  currentDomain,
  requested,
  preview,
  acknowledged,
) {
  const modeChanged = requested.ingestMode !== currentDomain.ingestMode;
  return (
    hasDomainChanges(currentDomain, requested) &&
    preview !== null &&
    preview !== undefined &&
    (!modeChanged || acknowledged)
  );
}

export function DomainHealthIndicator({ health }) {
  if (health === null) {
    return (
      <span
        className="domain-health domain-health-unchecked"
        aria-label="Health: Not yet checked"
      >
        <span className="health-glyph" aria-hidden="true">
          {healthGlyph.unchecked}
        </span>
        <span className="health-status-text">Not yet checked</span>
      </span>
    );
  }

  const status = verificationCopy[health.status] ?? 'Unknown';
  const freshness = health.isStale ? 'Stale' : 'Current';
  const observedAt = formatObservationTime(health.observedAt);
  return (
    <span
      className={`domain-health domain-health-${health.status}`}
      aria-label={`Health: ${status}; ${freshness}; observed ${observedAt}`}
    >
      <span className="health-glyph" aria-hidden="true">
        {healthGlyph[health.status] ?? '?'}
      </span>
      <span className="health-status-text">{status}</span>
      <span
        className={`health-freshness${health.isStale ? ' health-freshness-stale' : ''}`}
      >
        {freshness}
      </span>
      <span className="health-observation">Observed {observedAt}</span>
      <span className="health-counts">
        {healthCountCopy(
          health.actionNeededCount,
          'record needs action',
          'records need action',
        )}
        {' · '}
        {healthCountCopy(
          health.uncheckedCount,
          'record could not be checked',
          'records could not be checked',
        )}
      </span>
    </span>
  );
}

async function apiRequest(path, options = {}) {
  const response = await globalThis.fetch(path, {
    headers: {
      accept: 'application/json',
      ...(options.body === undefined
        ? {}
        : { 'content-type': 'application/json' }),
    },
    ...options,
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.status !== 'ok') {
    throw new Error(
      body?.error?.message ?? `The request failed with ${response.status}.`,
    );
  }
  return body.data;
}

export default function DomainManagement({ pathname = '/domains' }) {
  const [domains, setDomains] = useState(null);
  const [error, setError] = useState('');
  // Carries a tone as well as text: a success and a problem must not be
  // styled identically.
  const [notice, setNotice] = useState(null);
  const [detail, setDetail] = useState(null);
  // Held with the domain it describes, so one domain's result can never
  // render under another's detail panel.
  const [verified, setVerified] = useState(null);
  const [busy, setBusy] = useState(false);
  const [draftDomain, setDraftDomain] = useState('');
  const [ingestMode, setIngestMode] = useState('central');
  const [changeDraft, setChangeDraft] = useState(null);

  const refresh = useCallback(async () => {
    try {
      const data = await apiRequest('/api/v1/domains');
      setDomains(data.domains);
    } catch (cause) {
      setError(cause.message);
      setDomains([]);
    }
  }, []);

  const openDomain = useCallback(async (domain) => {
    const data = await apiRequest(
      `/api/v1/domains/${encodeURIComponent(domain)}`,
    );
    setDetail(data.domain);
    setChangeDraft(null);
    setVerified(
      data.domain.verification === null
        ? null
        : { domain, verification: data.domain.verification },
    );
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    const requested = pathname.startsWith('/domains/')
      ? pathname.slice('/domains/'.length)
      : '';
    if (requested === '' || requested === 'new') return;
    void openDomain(decodeURIComponent(requested)).catch((cause) => {
      setError(cause.message);
    });
  }, [pathname, openDomain]);

  async function run(action) {
    setBusy(true);
    setError('');
    setNotice(null);
    try {
      await action();
    } catch (cause) {
      setError(cause.message);
    } finally {
      setBusy(false);
    }
  }

  const addDomain = (event) => {
    event.preventDefault();
    void run(async () => {
      const data = await apiRequest('/api/v1/domains', {
        method: 'POST',
        body: JSON.stringify({ domain: draftDomain, ingestMode }),
      });
      setDetail(data.domain);
      setChangeDraft(null);
      setVerified(null);
      setDraftDomain('');
      setNotice({
        tone: 'success',
        text: `${data.domain.domain} is now monitored. Publish the records below, then verify.`,
      });
      await refresh();
    });
  };

  const verifyDomain = (domain) =>
    void run(async () => {
      const data = await apiRequest(
        `/api/v1/domains/${encodeURIComponent(domain)}/verify`,
        { method: 'POST' },
      );
      if (detail?.domain !== domain) await openDomain(domain);
      setVerified({ domain, verification: data.verification });
      setNotice(
        data.verification.status === 'verified'
          ? {
              tone: 'success',
              text: `${domain} is verified. Reports will arrive on the receivers' own schedule, typically within a day.`,
            }
          : {
              tone: 'warning',
              text: `${domain} is not fully verified yet. The exact records still needed are listed below.`,
            },
      );
    });

  const removeDomain = (domain, summary) =>
    void run(async () => {
      if (!globalThis.confirm(`${summary}\n\nRemove ${domain}?`)) return;
      const data = await apiRequest(
        `/api/v1/domains/${encodeURIComponent(domain)}`,
        { method: 'DELETE' },
      );
      setDetail(null);
      setChangeDraft(null);
      setVerified(null);
      setNotice({ tone: 'info', text: data.removal.summary });
      await refresh();
    });

  const editDraft =
    detail === null
      ? null
      : changeDraft?.domain === detail.domain
        ? changeDraft
        : {
            domain: detail.domain,
            ingestMode: detail.ingestMode,
            isActive: detail.isActive,
            preview: null,
            acknowledged: false,
          };

  const updateEditDraft = (field, value) => {
    if (detail === null) return;
    setChangeDraft((previous) => {
      const base =
        previous?.domain === detail.domain
          ? previous
          : {
              domain: detail.domain,
              ingestMode: detail.ingestMode,
              isActive: detail.isActive,
              preview: null,
              acknowledged: false,
            };
      const isAcknowledgement = field === 'acknowledged';
      return {
        ...base,
        [field]: value,
        preview: isAcknowledgement ? base.preview : null,
        acknowledged: isAcknowledgement ? value : false,
      };
    });
  };

  const previewDomainChange = (domain, requested) =>
    void run(async () => {
      const data = await apiRequest(
        `/api/v1/domains/${encodeURIComponent(domain)}`,
        {
          method: 'PATCH',
          body: JSON.stringify(
            buildDomainMutationBody(detail, requested, { preview: true }),
          ),
        },
      );
      setChangeDraft({
        domain,
        ingestMode: requested.ingestMode,
        isActive: requested.isActive,
        preview: data.change,
        acknowledged: false,
      });
    });

  const applyDomainChange = (domain, requested) =>
    void run(async () => {
      if (detail === null || detail.domain !== domain) return;
      const modeChanged = requested.ingestMode !== detail.ingestMode;
      if (
        !canApplyDomainChange(
          detail,
          requested,
          requested.preview,
          requested.acknowledged,
        )
      ) {
        return;
      }
      const data = await apiRequest(
        `/api/v1/domains/${encodeURIComponent(domain)}`,
        {
          method: 'PATCH',
          body: JSON.stringify(
            buildDomainMutationBody(detail, requested, {
              acknowledgeAddressChange: modeChanged,
            }),
          ),
        },
      );
      setDetail(data.domain);
      setChangeDraft(null);
      setVerified(
        data.domain.verification === null
          ? null
          : { domain, verification: data.domain.verification },
      );
      setNotice({
        tone: 'success',
        text: modeChanged
          ? `${domain} was updated. The report address changed; publish the DNS changes shown in the preview.`
          : requested.isActive
            ? `${domain} is active again. New reports will be attributed from now on.`
            : `${domain} is inactive. Existing history is retained; deactivation changes attribution here only and does not change DNS.`,
      });
      await refresh();
    });

  return (
    <>
      <div className="page-heading">
        <p className="eyebrow">Domain management</p>
        <h1>Configure monitored domains</h1>
        <p>
          Add a domain, publish the records it needs, then verify what is
          actually in DNS.
        </p>
      </div>

      {error ? (
        <p className="notice notice-error" role="alert">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p className={`notice notice-${notice.tone}`} role="status">
          {notice.text}
        </p>
      ) : null}

      <section className="setup-grid" aria-label="Domain setup">
        <form className="panel" onSubmit={addDomain}>
          <h2>Add a domain</h2>
          <label htmlFor="monitored-domain">Monitored domain</label>
          <input
            id="monitored-domain"
            name="monitored-domain"
            autoComplete="off"
            placeholder="your-domain.example"
            value={draftDomain}
            onChange={(event) => setDraftDomain(event.target.value)}
            required
          />

          <fieldset>
            <legend>Ingest mode</legend>
            {Object.entries(modeDetails).map(([value, option]) => (
              <label className="choice" key={value}>
                <input
                  type="radio"
                  name="ingest-mode"
                  value={value}
                  checked={ingestMode === value}
                  onChange={() => setIngestMode(value)}
                />
                <span>
                  <strong>{option.name}</strong>
                  <small>{option.detail}</small>
                </span>
              </label>
            ))}
          </fieldset>
          <button type="submit" disabled={busy}>
            Add domain
          </button>
        </form>

        <section className="panel" aria-labelledby="monitored-heading">
          <h2 id="monitored-heading">Monitored domains</h2>
          {domains === null ? (
            <p className="muted">Loading…</p>
          ) : domains.length === 0 ? (
            <p className="muted">
              No domains yet. Adding one is the first step; nothing is collected
              until its records are published.
            </p>
          ) : (
            <ul className="domain-list">
              {domains.map((domain) => (
                <li key={domain.domain}>
                  <div className="domain-list-summary">
                    <strong>{domain.domain}</strong>
                    <small>{modeDetails[domain.ingestMode]?.name}</small>
                    <small>{domain.isActive ? 'Active' : 'Inactive'}</small>
                  </div>
                  <div className="domain-list-health">
                    <DomainHealthIndicator health={domain.health} />
                  </div>
                  <div className="domain-actions">
                    <button
                      type="button"
                      onClick={() => void run(() => openDomain(domain.domain))}
                      disabled={busy}
                    >
                      Records
                    </button>
                    <button
                      type="button"
                      onClick={() => verifyDomain(domain.domain)}
                      disabled={busy}
                    >
                      Verify
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      </section>

      {detail === null ? null : (
        <DomainDetail
          detail={detail}
          verification={
            verified?.domain === detail.domain ? verified.verification : null
          }
          busy={busy}
          onVerify={() => verifyDomain(detail.domain)}
          onRemove={() => removeDomain(detail.domain, detail.removal.summary)}
          editDraft={editDraft}
          onEditChange={updateEditDraft}
          onPreviewChange={() => previewDomainChange(detail.domain, editDraft)}
          onApplyChange={() => applyDomainChange(detail.domain, editDraft)}
          onAcknowledge={(acknowledged) =>
            updateEditDraft('acknowledged', acknowledged)
          }
        />
      )}
    </>
  );
}

function DomainDetail({
  detail,
  verification,
  busy,
  onVerify,
  onRemove,
  editDraft,
  onEditChange,
  onPreviewChange,
  onApplyChange,
  onAcknowledge,
}) {
  const byName = new Map(
    (verification?.records ?? []).map((record) => [record.name, record]),
  );
  const hasChanges = hasDomainChanges(detail, editDraft);
  const modeChanged = editDraft.ingestMode !== detail.ingestMode;
  const canApply = canApplyDomainChange(
    detail,
    editDraft,
    editDraft.preview,
    editDraft.acknowledged,
  );

  return (
    <>
      <section className="panel" aria-labelledby="records-heading">
        <h2 id="records-heading">DNS records for {detail.domain}</h2>
        <p>
          Reports are sent to <code>{detail.reportAddress}</code>.
        </p>

        <section
          className="domain-editor"
          aria-labelledby="domain-editor-heading"
        >
          <h3 id="domain-editor-heading">Edit monitored domain</h3>
          <p className="muted">
            Change how reports are routed or pause attribution without removing
            the domain and its history.
          </p>
          <label htmlFor="edit-ingest-mode">Ingest mode</label>
          <select
            id="edit-ingest-mode"
            value={editDraft.ingestMode}
            onChange={(event) => onEditChange('ingestMode', event.target.value)}
            disabled={busy}
          >
            {Object.entries(modeDetails).map(([value, option]) => (
              <option value={value} key={value}>
                {option.name}
              </option>
            ))}
          </select>
          <label className="choice domain-active-choice">
            <input
              type="checkbox"
              checked={editDraft.isActive}
              onChange={(event) =>
                onEditChange('isActive', event.target.checked)
              }
              disabled={busy}
            />
            <span>
              <strong>Active</strong>
              <small>
                Deactivation stops attribution here but does not change DNS or
                withdraw the published report address.
              </small>
            </span>
          </label>
          <button
            type="button"
            className="button-secondary"
            onClick={onPreviewChange}
            disabled={busy || !hasChanges}
          >
            Preview changes
          </button>

          {editDraft.preview ? (
            <DomainChangePreviewPanel
              preview={editDraft.preview}
              modeChanged={modeChanged}
              acknowledged={editDraft.acknowledged}
              busy={busy}
              canApply={canApply}
              onAcknowledge={onAcknowledge}
              onApply={onApplyChange}
            />
          ) : null}
        </section>

        {verification === null ? null : (
          <p
            className={`verification verification-${verification.status}`}
            role="status"
          >
            {verificationCopy[verification.status]} · checked{' '}
            {new Date(verification.checkedAt).toLocaleString()}
          </p>
        )}

        <ol className="record-list">
          {detail.requiredRecords.map((record) => {
            const result = byName.get(record.name);
            return (
              <li key={record.name}>
                <div className="record-heading">
                  <h3>{record.name}</h3>
                  {result ? (
                    <span className={`record-status record-${result.status}`}>
                      {statusCopy[result.status]}
                    </span>
                  ) : null}
                </div>
                <p className="muted">{record.rationale}</p>
                <dl className="record-fields">
                  <div>
                    <dt>Type</dt>
                    <dd>{record.type}</dd>
                  </div>
                  <div>
                    <dt>Name</dt>
                    <dd>
                      <code>{record.name}</code>
                    </dd>
                  </div>
                  <div>
                    <dt>Value</dt>
                    <dd>
                      <code>{record.value}</code>
                    </dd>
                  </div>
                  <div>
                    <dt>Published by</dt>
                    <dd>
                      {record.publishedBy === 'platform'
                        ? 'This platform, automatically'
                        : 'You, in your DNS provider'}
                    </dd>
                  </div>
                </dl>
                <CopyButton value={record.value} name={record.name} />
                {result?.detail ? (
                  <p className={`record-detail record-detail-${result.status}`}>
                    {result.detail}
                  </p>
                ) : null}
                {result && result.observed.length > 0 ? (
                  <details>
                    <summary>What DNS currently returns</summary>
                    <ul>
                      {result.observed.map((observed) => (
                        <li key={observed}>
                          <code>{observed}</code>
                        </li>
                      ))}
                    </ul>
                  </details>
                ) : null}
              </li>
            );
          })}
        </ol>

        {verification && verification.missingRecords.length > 0 ? (
          <section className="state-card state-problem">
            <h3>Still to publish</h3>
            <ul>
              {verification.missingRecords.map((record) => (
                <li key={record.name}>
                  <code>{record.name}</code> — <code>{record.value}</code>
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        <div className="domain-actions">
          <button type="button" onClick={onVerify} disabled={busy}>
            Verify DNS now
          </button>
          <button
            type="button"
            className="button-danger"
            onClick={onRemove}
            disabled={busy}
          >
            Remove domain
          </button>
        </div>
        <p className="muted">{detail.removal.summary}</p>
      </section>
    </>
  );
}

export function DomainChangePreviewPanel({
  preview,
  modeChanged,
  acknowledged,
  busy,
  canApply,
  onAcknowledge,
  onApply,
}) {
  return (
    <section
      className="domain-change-preview"
      aria-labelledby="domain-change-preview-heading"
    >
      <h4 id="domain-change-preview-heading">Review before applying</h4>
      <p className="change-consequence">{preview.consequence}</p>
      <dl className="change-preview-fields">
        <div>
          <dt>Current ingest mode</dt>
          <dd>{modeDetails[preview.currentIngestMode]?.name}</dd>
        </div>
        <div>
          <dt>Requested ingest mode</dt>
          <dd>{modeDetails[preview.requestedIngestMode]?.name}</dd>
        </div>
        <div>
          <dt>Current active state</dt>
          <dd>{preview.currentIsActive ? 'Active' : 'Inactive'}</dd>
        </div>
        <div>
          <dt>Requested active state</dt>
          <dd>{preview.requestedIsActive ? 'Active' : 'Inactive'}</dd>
        </div>
        <div>
          <dt>Current report address</dt>
          <dd>
            <code>{preview.currentReportAddress}</code>
          </dd>
        </div>
        <div>
          <dt>Resulting report address</dt>
          <dd>
            <code>{preview.resultingReportAddress}</code>
          </dd>
        </div>
        <div>
          <dt>Address effect</dt>
          <dd>
            {preview.effect === 'report-address-changed'
              ? 'Report address changes'
              : 'Report address unchanged'}
          </dd>
        </div>
        <div>
          <dt>Report token</dt>
          <dd>Preserved</dd>
        </div>
      </dl>

      <h5>Required DNS record changes</h5>
      {preview.requiredRecordChanges.length === 0 ? (
        <p className="muted">No DNS record changes are required.</p>
      ) : (
        <ol className="change-record-list">
          {preview.requiredRecordChanges.map((change) => (
            <li key={`${change.action}-${change.record.name}`}>
              <strong>{change.action}</strong> <code>{change.record.name}</code>
              <dl className="change-record-fields">
                <div>
                  <dt>Type</dt>
                  <dd>{change.record.type}</dd>
                </div>
                <div>
                  <dt>Value</dt>
                  <dd>
                    <code>{change.record.value}</code>
                  </dd>
                </div>
                <div>
                  <dt>Published by</dt>
                  <dd>{change.record.publishedBy}</dd>
                </div>
                <div>
                  <dt>Rationale</dt>
                  <dd>{change.record.rationale}</dd>
                </div>
                <div>
                  <dt>Previous value</dt>
                  <dd>
                    {change.previousValue === null ? (
                      'None'
                    ) : (
                      <code>{change.previousValue}</code>
                    )}
                  </dd>
                </div>
              </dl>
            </li>
          ))}
        </ol>
      )}

      {modeChanged ? (
        <label className="change-acknowledgement">
          <input
            type="checkbox"
            checked={acknowledged}
            onChange={(event) => onAcknowledge(event.target.checked)}
            disabled={busy}
          />
          <span>
            I understand that changing ingest mode changes the report address
            and requires the DNS changes shown above.
          </span>
        </label>
      ) : null}
      <button type="button" onClick={onApply} disabled={busy || !canApply}>
        Apply changes
      </button>
    </section>
  );
}

function CopyButton({ value, name }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={() => {
        void globalThis.navigator?.clipboard
          ?.writeText(value)
          .then(() => setCopied(true))
          .catch(() => setCopied(false));
      }}
      aria-label={`Copy the value for ${name}`}
    >
      {copied ? 'Copied' : 'Copy value'}
    </button>
  );
}
