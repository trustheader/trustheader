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
      'Uses an address matching the monitored domain below the reporting domain. It is easier to inspect per domain but needs matching routing configuration.',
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
      setVerified(null);
      setNotice({ tone: 'info', text: data.removal.summary });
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
                  <div>
                    <strong>{domain.domain}</strong>
                    <small>{modeDetails[domain.ingestMode]?.name}</small>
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
        />
      )}
    </>
  );
}

function DomainDetail({ detail, verification, busy, onVerify, onRemove }) {
  const byName = new Map(
    (verification?.records ?? []).map((record) => [record.name, record]),
  );

  return (
    <section className="panel" aria-labelledby="records-heading">
      <h2 id="records-heading">DNS records for {detail.domain}</h2>
      <p>
        Reports are sent to <code>{detail.reportAddress}</code>.
      </p>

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
