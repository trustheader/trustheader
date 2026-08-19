import { useCallback, useEffect, useState } from 'react';

const severities = ['critical', 'warn', 'info'];
const deliveryModes = ['immediate', 'digest'];
const channelKinds = ['webhook', 'email', 'slack', 'teams'];

export function buildRulePatch(draft) {
  const threshold = Number(draft.threshold);
  if (!Number.isFinite(threshold) || threshold < 0) {
    throw new Error('Threshold must be a non-negative number.');
  }
  return {
    enabled: draft.enabled,
    severity: draft.severity,
    delivery: draft.delivery,
    scope: draft.scope,
    channelIds: draft.channelIds,
    threshold,
    parameters: draft.parameters,
  };
}

export async function alertApiRequest(path, options = {}) {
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

export default function AlertsPage() {
  const [model, setModel] = useState(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const refresh = useCallback(async () => {
    try {
      const [ruleData, channelData, historyData, digestData] =
        await Promise.all([
          alertApiRequest('/api/v1/alerts/rules'),
          alertApiRequest('/api/v1/alerts/channels'),
          alertApiRequest('/api/v1/alerts/history?limit=50'),
          alertApiRequest('/api/v1/alerts/digests?limit=50'),
        ]);
      setModel({
        rules: ruleData.rules,
        channels: channelData.channels,
        events: historyData.events,
        digests: digestData.digests,
      });
      setError('');
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : 'Alerts could not load.',
      );
      setModel({ rules: [], channels: [], events: [], digests: [] });
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function run(action, successMessage) {
    setError('');
    setNotice('');
    try {
      await action();
      setNotice(successMessage);
      await refresh();
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The action failed.');
      return false;
    }
  }

  if (model === null) return <p>Loading alerts…</p>;

  return (
    <>
      <div className="page-heading">
        <p className="eyebrow">Notifications</p>
        <h1>Alerts</h1>
        <p>
          Configure alert routing and inspect every delivery attempt, including
          terminal failures.
        </p>
      </div>
      {error ? <p role="alert">{error}</p> : null}
      {notice ? <p>{notice}</p> : null}
      <AlertsDashboard
        {...model}
        onSaveRule={(ruleId, patch) =>
          run(
            () =>
              alertApiRequest(`/api/v1/alerts/rules/${ruleId}`, {
                method: 'PATCH',
                body: JSON.stringify(patch),
              }),
            'Alert rule updated.',
          )
        }
        onAddChannel={(channel) =>
          run(
            () =>
              alertApiRequest('/api/v1/alerts/channels', {
                method: 'POST',
                body: JSON.stringify(channel),
              }),
            'Alert channel added.',
          )
        }
        onTestChannel={(channelId) =>
          run(
            () =>
              alertApiRequest(
                `/api/v1/alerts/channels/${encodeURIComponent(channelId)}/test`,
                { method: 'POST' },
              ),
            'Test attempt recorded.',
          )
        }
        onRemoveChannel={(channelId) =>
          run(
            () =>
              alertApiRequest(
                `/api/v1/alerts/channels/${encodeURIComponent(channelId)}`,
                { method: 'DELETE' },
              ),
            'Alert channel removed and detached from rules.',
          )
        }
      />
    </>
  );
}

export function AlertsDashboard({
  rules,
  channels,
  events,
  digests,
  onSaveRule,
  onAddChannel,
  onTestChannel,
  onRemoveChannel,
}) {
  return (
    <>
      <section aria-labelledby="alert-rules-heading">
        <h2 id="alert-rules-heading">Alert rules</h2>
        {rules.length === 0 ? <p>No alert rules are available.</p> : null}
        {rules.map((rule) => (
          <RuleEditor
            key={rule.ruleId}
            rule={rule}
            channels={channels}
            onSave={onSaveRule}
          />
        ))}
      </section>

      <section aria-labelledby="alert-channels-heading">
        <h2 id="alert-channels-heading">Delivery channels</h2>
        <AddChannelForm onAdd={onAddChannel} />
        {channels.length === 0 ? <p>No channels configured.</p> : null}
        <ul>
          {channels.map((channel) => (
            <li key={channel.channelId}>
              <strong>{channel.channelId}</strong> — {channel.kind} —{' '}
              {channel.targetPreview}
              {channel.lastOutcome ? ` — ${channel.lastOutcome}` : ''}{' '}
              <button
                type="button"
                onClick={() => onTestChannel(channel.channelId)}
              >
                Test
              </button>{' '}
              <button
                type="button"
                onClick={() => onRemoveChannel(channel.channelId)}
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      </section>

      <section aria-labelledby="alert-history-heading">
        <h2 id="alert-history-heading">Alert history</h2>
        {events.length === 0 ? <p>No alert events recorded.</p> : null}
        {events.map((event) => (
          <article key={event.eventId}>
            <h3>
              {event.ruleType} — {event.policyDomain}
            </h3>
            <p>
              {event.severity} · {event.deliveryState} · {event.createdAt}
            </p>
            {event.detail ? <p>{event.detail}</p> : null}
            <AttemptList attempts={event.attempts} />
          </article>
        ))}
      </section>

      <section aria-labelledby="alert-digests-heading">
        <h2 id="alert-digests-heading">Digests</h2>
        {digests.length === 0 ? <p>No digests recorded.</p> : null}
        {digests.map((digest) => (
          <article key={digest.digestId}>
            <h3>{digest.digestId}</h3>
            <p>
              {digest.state} · {digest.periodStart} to {digest.periodEnd}
            </p>
            <p>Events: {digest.eventIds.join(', ') || 'none'}</p>
            <AttemptList attempts={digest.attempts} />
          </article>
        ))}
      </section>
    </>
  );
}

function RuleEditor({ rule, channels, onSave }) {
  const [enabled, setEnabled] = useState(rule.enabled);
  const [severity, setSeverity] = useState(rule.severity);
  const [delivery, setDelivery] = useState(rule.config.delivery);
  const [scope, setScope] = useState(
    rule.config.scope === 'all' ? 'all' : rule.config.scope.join(', '),
  );
  const [channelIds, setChannelIds] = useState([...rule.config.channelIds]);
  const [threshold, setThreshold] = useState(String(rule.config.threshold));
  const [parameters, setParameters] = useState(
    JSON.stringify(rule.config.parameters),
  );
  const [formError, setFormError] = useState('');

  function submit(event) {
    event.preventDefault();
    setFormError('');
    const parsedScope =
      scope.trim() === 'all'
        ? 'all'
        : scope
            .split(',')
            .map((domain) => domain.trim())
            .filter(Boolean);
    let parsedParameters;
    try {
      parsedParameters = JSON.parse(parameters);
    } catch {
      setFormError('Parameters must be valid JSON.');
      return;
    }
    let patch;
    try {
      patch = buildRulePatch({
        enabled,
        severity,
        delivery,
        scope: parsedScope,
        channelIds,
        threshold,
        parameters: parsedParameters,
      });
    } catch (cause) {
      setFormError(
        cause instanceof Error ? cause.message : 'The rule input is invalid.',
      );
      return;
    }
    void onSave(rule.ruleId, patch);
  }

  return (
    <form onSubmit={submit}>
      <fieldset>
        <legend>{rule.ruleType}</legend>
        {formError === '' ? null : <p role="alert">{formError}</p>}
        <label>
          <input
            type="checkbox"
            checked={enabled}
            onChange={(event) => setEnabled(event.target.checked)}
          />{' '}
          Enabled
        </label>{' '}
        <label>
          Severity{' '}
          <select
            value={severity}
            onChange={(event) => setSeverity(event.target.value)}
          >
            {severities.map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </select>
        </label>{' '}
        <label>
          Delivery{' '}
          <select
            value={delivery}
            onChange={(event) => setDelivery(event.target.value)}
          >
            {deliveryModes.map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </select>
        </label>{' '}
        <label>
          Scope (`all` or comma-separated policy domains){' '}
          <input
            value={scope}
            onChange={(event) => setScope(event.target.value)}
          />
        </label>{' '}
        <label>
          Channels{' '}
          <select
            multiple
            value={channelIds}
            onChange={(event) =>
              setChannelIds(
                [...event.target.selectedOptions].map((option) => option.value),
              )
            }
          >
            {channels.map((channel) => (
              <option key={channel.channelId} value={channel.channelId}>
                {channel.channelId}
              </option>
            ))}
          </select>
        </label>{' '}
        <label>
          Threshold{' '}
          <input
            type="number"
            min="0"
            step="any"
            value={threshold}
            onChange={(event) => setThreshold(event.target.value)}
          />
        </label>{' '}
        <label>
          Parameters (JSON){' '}
          <textarea
            value={parameters}
            onChange={(event) => setParameters(event.target.value)}
          />
        </label>{' '}
        <button type="submit">Save rule</button>
      </fieldset>
    </form>
  );
}

function AddChannelForm({ onAdd }) {
  const [channelId, setChannelId] = useState('');
  const [kind, setKind] = useState('webhook');
  const [target, setTarget] = useState('');

  function submit(event) {
    event.preventDefault();
    void Promise.resolve(onAdd({ channelId, kind, target })).then(
      (succeeded) => {
        if (succeeded !== false) {
          setChannelId('');
          setTarget('');
        }
      },
    );
  }

  return (
    <form onSubmit={submit}>
      <label>
        Channel ID{' '}
        <input
          required
          value={channelId}
          onChange={(event) => setChannelId(event.target.value)}
        />
      </label>{' '}
      <label>
        Kind{' '}
        <select value={kind} onChange={(event) => setKind(event.target.value)}>
          {channelKinds.map((value) => (
            <option key={value} value={value}>
              {value}
            </option>
          ))}
        </select>
      </label>{' '}
      <label>
        Target{' '}
        <input
          required
          type={kind === 'email' ? 'email' : 'url'}
          value={target}
          onChange={(event) => setTarget(event.target.value)}
        />
      </label>{' '}
      <button type="submit">Add channel</button>
    </form>
  );
}

function AttemptList({ attempts }) {
  if (attempts.length === 0) return <p>No delivery attempts.</p>;
  return (
    <ol>
      {attempts.map((attempt) => (
        <li key={attempt.attemptId}>
          {attempt.channelId}: attempt {attempt.attemptNumber} —{' '}
          {attempt.outcome}
          {attempt.statusCode === null ? '' : ` (${attempt.statusCode})`}
          {attempt.detail ? ` — ${attempt.detail}` : ''}
        </li>
      ))}
    </ol>
  );
}
