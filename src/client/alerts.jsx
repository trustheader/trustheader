import {
  Activity,
  ChartColumn,
  GitCompare,
  Search,
  ShieldAlert,
  TriangleAlert,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import {
  Button,
  EmptyState,
  ErrorState,
  LoadingState,
  Panel,
  StatusPill,
  TabPanel,
  Tabs,
  Toggle,
} from "./design-system.jsx";
import { Timestamp } from "./presentation.jsx";

const severities = ["critical", "warn", "info"];
const deliveryModes = ["immediate", "digest"];
const channelKinds = ["webhook", "email", "slack", "teams"];
const rulePresentation = {
  "new-sender": {
    Icon: Search,
    description:
      "Fires when a previously unseen source crosses the configured daily message floor. Approved and muted sources do not fire.",
  },
  "compliance-posture-regression": {
    Icon: ChartColumn,
    description:
      "Compares the current aligned pass rate and posture score with the configured trailing baseline.",
  },
  "dns-drift-policy-downgrade": {
    Icon: GitCompare,
    description:
      "Fires when monitored email-security records change or disappear outside an acknowledged product workflow.",
  },
  "failure-spike-delivery-health": {
    Icon: TriangleAlert,
    description:
      "Fires on authentication failures above baseline or reported TLS delivery failures after enough baseline data exists.",
  },
  "ingest-pipeline-health": {
    Icon: Activity,
    description:
      "Tracks unknown and malformed ingest volume against baseline. This rule is always tenant-wide.",
  },
  "ingest-pipeline-quiet": {
    Icon: Activity,
    description:
      "Fires when tenant-attributed SMTP receipts stop beyond the earliest applicable domain deadline. This rule is always tenant-wide.",
  },
  "no-report": {
    Icon: Activity,
    description:
      "Fires when an active sending domain has no admitted DMARC aggregate report by its configured interval.",
  },
  "registration-change": {
    Icon: GitCompare,
    description: "Tracks material registration changes for monitored domains.",
  },
  "dependency-failure": {
    Icon: TriangleAlert,
    description: "Tracks failures in discovered email-delivery dependencies.",
  },
  "lockdown-drift": {
    Icon: ShieldAlert,
    description: "Tracks drift from the generated non-sending lockdown posture.",
  },
};

const ruleScopeKinds = {
  "ingest-pipeline-health": "tenant",
  "ingest-pipeline-quiet": "tenant",
  "registration-change": "domain",
  "dependency-failure": "domain",
  "lockdown-drift": "domain",
};

export function buildRulePatch(draft) {
  const threshold = Number(draft.threshold);
  if (!Number.isFinite(threshold) || threshold < 0) {
    throw new Error("Threshold must be a non-negative number.");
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

/**
 * Channel targets are credentials for webhook and chat integrations. The only
 * target that may be shown in full is an email destination explicitly returned
 * for the authenticated tenant that configured it.
 */
export function channelTargetLabel(channel, provenance) {
  if (
    provenance === "tenant-configured" &&
    channel.kind === "email" &&
    typeof channel.target === "string"
  ) {
    return channel.target;
  }
  return channel.targetPreview;
}

export async function alertApiRequest(path, options = {}, request = defaultFetch) {
  const response = await request(path, {
    headers: {
      accept: "application/json",
      ...(options.body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...options,
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.status !== "ok") {
    throw new Error(body?.error?.message ?? `The request failed with ${response.status}.`);
  }
  return body.data;
}

export default function AlertsPage() {
  const [model, setModel] = useState(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const refresh = useCallback(async () => {
    const [rules, channels, history, digests, channelDeliveries] = await Promise.allSettled([
      alertApiRequest("/api/v1/alerts/rules"),
      alertApiRequest("/api/v1/alerts/channels"),
      alertApiRequest("/api/v1/alerts/history?limit=50"),
      alertApiRequest("/api/v1/alerts/digests?limit=50"),
      alertApiRequest("/api/v1/channel-deliveries?limit=50"),
    ]);
    setModel({
      rules: alertSectionData(rules, "rules"),
      channels: alertSectionData(channels, "channels"),
      events: alertSectionData(history, "events"),
      digests: alertSectionData(digests, "digests"),
      channelDeliveries: alertObjectSectionData(channelDeliveries, "channels"),
      sectionErrors: {
        ...alertSectionError(rules, "rules"),
        ...alertSectionError(channels, "channels"),
        ...alertSectionError(history, "events"),
        ...alertSectionError(digests, "digests"),
        ...alertObjectSectionError(channelDeliveries, "channelDeliveries", "channels"),
      },
    });
    setError("");
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function run(action, successMessage) {
    setError("");
    setNotice("");
    try {
      await action();
      setNotice(successMessage);
      await refresh();
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The action failed.");
      return false;
    }
  }

  if (model === null) {
    return <LoadingState count={4} label="Loading alerts and notifications" />;
  }

  return (
    <div data-screen="alerts">
      <div className="page-heading">
        <div>
          <h1>Alerts &amp; notifications</h1>
          <p>Configure what fires and where it goes, then review what already has.</p>
        </div>
      </div>
      {error ? <p role="alert">{error}</p> : null}
      {notice ? <p>{notice}</p> : null}
      <AlertsDashboard
        {...model}
        onSaveRule={(ruleId, patch) =>
          run(
            () =>
              alertApiRequest(`/api/v1/alerts/rules/${ruleId}`, {
                method: "PATCH",
                body: JSON.stringify(patch),
              }),
            "Alert rule updated.",
          )
        }
        onAddChannel={(channel) =>
          run(
            () =>
              alertApiRequest("/api/v1/alerts/channels", {
                method: "POST",
                body: JSON.stringify(channel),
              }),
            "Alert channel added.",
          )
        }
        onTestChannel={(channelId) =>
          run(
            () =>
              alertApiRequest(`/api/v1/alerts/channels/${encodeURIComponent(channelId)}/test`, {
                method: "POST",
              }),
            "Test attempt recorded.",
          )
        }
        onRemoveChannel={(channelId) =>
          run(
            () =>
              alertApiRequest(`/api/v1/alerts/channels/${encodeURIComponent(channelId)}`, {
                method: "DELETE",
              }),
            "Alert channel removed and detached from rules.",
          )
        }
        onReplaceHeaders={(channelId, headers) =>
          run(
            () =>
              alertApiRequest(
                `/api/v1/channel-deliveries/${encodeURIComponent(channelId)}/headers`,
                {
                  method: "PUT",
                  body: JSON.stringify({ headers }),
                },
              ),
            "Webhook custom headers replaced.",
          )
        }
      />
    </div>
  );
}

export function AlertsDashboard({
  rules,
  channels,
  events,
  digests,
  channelDeliveries = { channels: [], retryScheduleSeconds: [0, 5, 10] },
  onSaveRule,
  onAddChannel,
  onTestChannel,
  onRemoveChannel,
  onReplaceHeaders = () => {},
  sectionErrors = {},
}) {
  const [activeTab, setActiveTab] = useState("rules");
  const tabs = [
    { id: "rules", label: "Rules" },
    { id: "channels", label: "Delivery channels" },
    { id: "history", label: "Alert history" },
  ];
  return (
    <>
      <Tabs
        label="Alert settings and history"
        tabs={tabs}
        activeId={activeTab}
        onChange={setActiveTab}
      />
      <TabPanel id="rules" activeId={activeTab}>
        {sectionErrors.rules === undefined && rules.length === 0 ? (
          <EmptyState title="No alert rules are available">
            <p>The shipped rule catalogue could not be loaded.</p>
          </EmptyState>
        ) : null}
        {sectionErrors.rules === undefined ? null : (
          <ErrorState title="Rule configuration could not load">
            <p>{sectionErrors.rules}</p>
          </ErrorState>
        )}
        <div className="alert-rule-stack">
          {rules.map((rule) => (
            <RuleEditor key={rule.ruleId} rule={rule} channels={channels} onSave={onSaveRule} />
          ))}
        </div>
      </TabPanel>

      <TabPanel id="channels" activeId={activeTab}>
        <div className="page-section-heading">
          <h2>Delivery channels</h2>
          <p>Channels are added, tested, or removed; they are never edited in place.</p>
        </div>
        <AddChannelForm onAdd={onAddChannel} />
        {sectionErrors.channels === undefined && channels.length === 0 ? (
          <EmptyState title="No delivery channels configured">
            <p>Add an allowlisted email address or an HTTPS webhook.</p>
          </EmptyState>
        ) : null}
        {sectionErrors.channels === undefined ? null : (
          <ErrorState title="Delivery channels could not load">
            <p>{sectionErrors.channels}</p>
          </ErrorState>
        )}
        <div className="panel-stack alert-channel-list">
          {channels.map((channel) => (
            <Panel key={channel.channelId}>
              <div className="panel-heading-row">
                <div>
                  <h2>{channel.channelId}</h2>
                  <p>
                    {channel.kind} · <code>{channelTargetLabel(channel, "tenant-configured")}</code>
                  </p>
                </div>
                {channel.lastOutcome ? (
                  <StatusPill tone={attemptTone(channel.lastOutcome)}>
                    {channel.lastOutcome}
                  </StatusPill>
                ) : (
                  <StatusPill>Not tested</StatusPill>
                )}
              </div>
              <Button intent="ghost" onClick={() => onTestChannel(channel.channelId)}>
                Test
              </Button>{" "}
              <Button intent="destructive" onClick={() => onRemoveChannel(channel.channelId)}>
                Remove
              </Button>
            </Panel>
          ))}
        </div>
        <WebhookDeliveryLog
          snapshot={channelDeliveries}
          error={sectionErrors.channelDeliveries}
          onReplaceHeaders={onReplaceHeaders}
        />
      </TabPanel>

      <TabPanel id="history" activeId={activeTab}>
        <h2 id="alert-history-heading">Alert history</h2>
        {sectionErrors.events === undefined && events.length === 0 ? (
          <EmptyState title="Nothing has fired yet">
            <p>Alert events and their delivery attempts will appear here.</p>
          </EmptyState>
        ) : null}
        {sectionErrors.events === undefined ? null : (
          <ErrorState title="Alert history could not load">
            <p>{sectionErrors.events}</p>
          </ErrorState>
        )}
        {events.length === 0 ? null : (
          <Panel variant="flush" className="state-section">
            <div className="table-scroll" tabIndex="0">
              <table>
                <caption>Alert events and their delivery state</caption>
                <thead>
                  <tr>
                    <th scope="col">Severity</th>
                    <th scope="col">Alert</th>
                    <th scope="col">Domain</th>
                    <th scope="col">Detail</th>
                    <th scope="col">Delivery state</th>
                    <th scope="col">Attempts</th>
                    <th scope="col">Fired</th>
                  </tr>
                </thead>
                <tbody>
                  {events.map((event) => (
                    <tr key={event.eventId}>
                      <td>
                        <StatusPill tone={severityTone(event.severity)}>
                          {severityLabel(event.severity)}
                        </StatusPill>
                      </td>
                      <td>{ruleTitle(event.ruleType)}</td>
                      <td>{event.policyDomain ?? "All monitored domains"}</td>
                      <td>{event.detail ?? "No additional detail."}</td>
                      <td>
                        <StatusPill tone={deliveryStateTone(event.deliveryState)}>
                          {event.deliveryState}
                        </StatusPill>
                      </td>
                      <td>
                        <AttemptList attempts={event.attempts} />
                      </td>
                      <td>
                        <Timestamp value={event.createdAt} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Panel>
        )}

        <h2 id="alert-digests-heading">Digests</h2>
        {sectionErrors.digests === undefined && digests.length === 0 ? (
          <p>No digests recorded.</p>
        ) : null}
        {sectionErrors.digests === undefined ? null : (
          <ErrorState title="Digest history could not load">
            <p>{sectionErrors.digests}</p>
          </ErrorState>
        )}
        {digests.length === 0 ? null : (
          <Panel variant="flush" className="state-section">
            <div className="table-scroll" tabIndex="0">
              <table>
                <caption>Per-channel daily digest deliveries</caption>
                <thead>
                  <tr>
                    <th scope="col">Channel</th>
                    <th scope="col">UTC period</th>
                    <th scope="col">Event count</th>
                    <th scope="col">Delivery state</th>
                    <th scope="col">Attempts</th>
                  </tr>
                </thead>
                <tbody>
                  {digests.map((digest) => (
                    <tr key={digest.digestId}>
                      <td>{digest.channelId ?? digest.digestId}</td>
                      <td>
                        {digest.periodStart} to {digest.periodEnd}
                      </td>
                      <td>
                        {digest.eventIds.length}
                        <small style={{ display: "block" }}>
                          Events: {digest.eventIds.join(", ") || "none"}
                        </small>
                      </td>
                      <td>
                        <StatusPill tone={deliveryStateTone(digest.state)}>
                          {digest.state}
                        </StatusPill>
                      </td>
                      <td>
                        <AttemptList attempts={digest.attempts} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Panel>
        )}
      </TabPanel>
    </>
  );
}

function alertSectionData(result, key) {
  if (result.status !== "fulfilled" || !Array.isArray(result.value[key])) return [];
  return result.value[key];
}

function alertSectionError(result, key) {
  if (result.status === "fulfilled" && Array.isArray(result.value[key])) return {};
  return {
    [key]:
      result.status === "rejected" && result.reason instanceof Error
        ? result.reason.message
        : "The response was invalid.",
  };
}

function alertObjectSectionData(result, arrayKey) {
  if (
    result.status !== "fulfilled" ||
    result.value === null ||
    typeof result.value !== "object" ||
    !Array.isArray(result.value[arrayKey])
  ) {
    return { channels: [], retryScheduleSeconds: [0, 5, 10] };
  }
  return result.value;
}

function alertObjectSectionError(result, errorKey, arrayKey) {
  if (
    result.status === "fulfilled" &&
    result.value !== null &&
    typeof result.value === "object" &&
    Array.isArray(result.value[arrayKey])
  ) {
    return {};
  }
  return {
    [errorKey]:
      result.status === "rejected" && result.reason instanceof Error
        ? result.reason.message
        : "The response was invalid.",
  };
}

export function WebhookDeliveryLog({ snapshot, error, onReplaceHeaders }) {
  const channels = Array.isArray(snapshot?.channels) ? snapshot.channels : [];
  const schedule = Array.isArray(snapshot?.retryScheduleSeconds)
    ? snapshot.retryScheduleSeconds
    : [0, 5, 10];
  return (
    <section aria-labelledby="webhook-delivery-log-heading">
      <div className="page-section-heading">
        <h2 id="webhook-delivery-log-heading">Webhook delivery log</h2>
        <p>
          Immediate, then after {schedule[1] ?? 5}s and {schedule[2] ?? 10}s; three attempts
          maximum. Each chain keeps one idempotency key. Terminal failures remain visible here.
        </p>
      </div>
      {error === undefined ? null : (
        <ErrorState title="Webhook delivery log could not load">
          <p>{error}</p>
        </ErrorState>
      )}
      {error === undefined && channels.length === 0 ? (
        <EmptyState title="No webhook channels configured">
          <p>Add a webhook channel to configure headers and review delivery attempts.</p>
        </EmptyState>
      ) : null}
      <div className="panel-stack">
        {channels.map((channel) => (
          <Panel key={channel.channelId}>
            <div className="panel-heading-row">
              <div>
                <h3>{channel.channelId}</h3>
                <p>Custom header values are write-only and always masked.</p>
              </div>
            </div>
            {channel.headers.length === 0 ? (
              <p>No custom headers configured.</p>
            ) : (
              <ul aria-label={`${channel.channelId} masked custom headers`}>
                {channel.headers.map((header) => (
                  <li key={header.name}>
                    <code>{header.name}</code>: <span>{header.maskedValue}</span>
                  </li>
                ))}
              </ul>
            )}
            <WebhookHeadersEditor channel={channel} onReplace={onReplaceHeaders} />
            {channel.deliveries.length === 0 ? (
              <p>No webhook delivery attempts recorded.</p>
            ) : (
              <div className="table-scroll" tabIndex="0">
                <table>
                  <caption>{channel.channelId} webhook attempt chains</caption>
                  <thead>
                    <tr>
                      <th scope="col">Idempotency key</th>
                      <th scope="col">State</th>
                      <th scope="col">Attempts</th>
                    </tr>
                  </thead>
                  <tbody>
                    {channel.deliveries.map((delivery, index) => (
                      <tr key={delivery.idempotencyKey ?? `legacy-${String(index)}`}>
                        <td>
                          <code>{delivery.idempotencyKey ?? "Unavailable for legacy attempt"}</code>
                        </td>
                        <td>
                          <StatusPill tone={webhookDeliveryTone(delivery.state)}>
                            {delivery.state}
                          </StatusPill>
                        </td>
                        <td>
                          <ol>
                            {delivery.attempts.map((attempt) => (
                              <li key={attempt.attemptId}>
                                Attempt {attempt.attemptNumber}: {attempt.outcome}
                                {attempt.statusCode === null ? "" : ` · HTTP ${attempt.statusCode}`}{" "}
                                · {attempt.at}
                                {attempt.detail === null ? "" : ` · ${attempt.detail}`}
                              </li>
                            ))}
                          </ol>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>
        ))}
      </div>
    </section>
  );
}

function WebhookHeadersEditor({ channel, onReplace }) {
  const [rows, setRows] = useState(
    channel.headers.map((header) => ({ name: header.name, value: "" })),
  );

  function update(index, field, value) {
    setRows(rows.map((row, rowIndex) => (rowIndex === index ? { ...row, [field]: value } : row)));
  }

  function submit(event) {
    event.preventDefault();
    void onReplace(channel.channelId, rows);
  }

  return (
    <form onSubmit={submit}>
      <fieldset>
        <legend>Replace custom headers</legend>
        <p>
          Re-enter every value. Saving replaces the complete set; leaving the set empty clears it.
        </p>
        {rows.map((row, index) => (
          <div key={`${String(index)}-${row.name}`}>
            <label>
              Header name{" "}
              <input
                required
                value={row.name}
                onChange={(event) => update(index, "name", event.target.value)}
              />
            </label>{" "}
            <label>
              Secret value{" "}
              <input
                required
                type="password"
                autoComplete="new-password"
                value={row.value}
                onChange={(event) => update(index, "value", event.target.value)}
              />
            </label>{" "}
            <Button
              type="button"
              intent="ghost"
              onClick={() => setRows(rows.filter((_item, rowIndex) => rowIndex !== index))}
            >
              Remove header
            </Button>
          </div>
        ))}
        <Button
          type="button"
          intent="ghost"
          disabled={rows.length >= 8}
          onClick={() => setRows([...rows, { name: "", value: "" }])}
        >
          Add header
        </Button>{" "}
        <Button type="submit" intent="secondary">
          Replace headers
        </Button>
      </fieldset>
    </form>
  );
}

function webhookDeliveryTone(state) {
  if (state === "delivered") return "ok";
  if (state === "retrying") return "warn";
  return "ember";
}

function RuleEditor({ rule, channels, onSave }) {
  const presentation = rulePresentation[rule.ruleType] ?? {
    Icon: Activity,
    description: "Uses the stored rule configuration and its tenant-scoped evidence.",
  };
  const RuleIcon = presentation.Icon;
  const tenantWide = ruleScopeKinds[rule.ruleType] === "tenant";
  const noReport = rule.ruleType === "no-report";
  const [enabled, setEnabled] = useState(rule.enabled);
  const [severity, setSeverity] = useState(rule.severity);
  const [delivery, setDelivery] = useState(rule.config.delivery);
  const [scope, setScope] = useState(
    rule.config.scope === "all" ? "all" : rule.config.scope.join(", "),
  );
  const [channelIds, setChannelIds] = useState([...rule.config.channelIds]);
  const [threshold, setThreshold] = useState(String(rule.config.threshold));
  const [parameters, setParameters] = useState(JSON.stringify(rule.config.parameters));
  const [expectedInterval, setExpectedInterval] = useState(
    noReport ? String(rule.config.parameters.expectedReportIntervalSeconds ?? "") : "",
  );
  const [formError, setFormError] = useState("");
  const scopeDescriptionId = `rule-scope-${String(rule.ruleId)}-description`;

  function submit(event) {
    event.preventDefault();
    setFormError("");
    const parsedScope = tenantWide
      ? "all"
      : noReport
        ? [rule.subjectDomain]
        : scope.trim() === "all"
          ? "all"
          : scope
              .split(",")
              .map((domain) => domain.trim())
              .filter(Boolean);
    let parsedParameters;
    try {
      parsedParameters = JSON.parse(parameters);
    } catch {
      setFormError("Parameters must be valid JSON.");
      return;
    }
    if (noReport) {
      const interval = Number(expectedInterval);
      if (
        !Number.isSafeInteger(interval) ||
        interval < 1 ||
        interval > 31_536_000 ||
        typeof rule.subjectDomain !== "string" ||
        rule.subjectDomain === ""
      ) {
        setFormError("Expected interval must be a whole number from 1 through 31536000 seconds.");
        return;
      }
      parsedParameters = {
        ...parsedParameters,
        expectedReportIntervalSeconds: interval,
      };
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
      setFormError(cause instanceof Error ? cause.message : "The rule input is invalid.");
      return;
    }
    void onSave(rule.ruleId, patch);
  }

  return (
    <Panel
      as="form"
      onSubmit={submit}
      className="alert-rule-card"
      data-rule-type={rule.ruleType}
      data-enabled={String(enabled)}
    >
      <fieldset>
        <legend className="visually-hidden">{ruleTitle(rule.ruleType)}</legend>
        {formError === "" ? null : <p role="alert">{formError}</p>}
        <div className="alert-rule-heading">
          <span className="alert-rule-icon" aria-hidden="true">
            <RuleIcon size={16} />
          </span>
          <div>
            <div className="alert-rule-title-row">
              <h2>{ruleTitle(rule.ruleType)}</h2>
              {severity === "critical" ? (
                <StatusPill tone="ember">Critical severity</StatusPill>
              ) : null}
            </div>
            <p>{presentation.description}</p>
            <div className="alert-rule-channels" role="group" aria-label="Selected channels">
              {channelIds.length === 0 ? (
                <span>No delivery channel selected</span>
              ) : (
                channelIds.map((channelId) => <span key={channelId}>{channelId}</span>)
              )}
            </div>
          </div>
          <Toggle label="Enabled" checked={enabled} onChange={setEnabled} />
        </div>
        <div className="alert-rule-controls">
          <label>
            Severity{" "}
            <select value={severity} onChange={(event) => setSeverity(event.target.value)}>
              {severities.map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </select>
          </label>
          <label>
            Delivery{" "}
            <select value={delivery} onChange={(event) => setDelivery(event.target.value)}>
              {deliveryModes.map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </select>
          </label>
          <label>
            Scope (`all` or comma-separated policy domains){" "}
            <input
              value={
                tenantWide ? "all (tenant-wide)" : noReport ? (rule.subjectDomain ?? "") : scope
              }
              readOnly={tenantWide || noReport}
              aria-describedby={tenantWide || noReport ? scopeDescriptionId : undefined}
              onChange={
                tenantWide || noReport ? undefined : (event) => setScope(event.target.value)
              }
            />
            {tenantWide || noReport ? (
              <span id={scopeDescriptionId} className="muted">
                {tenantWide
                  ? "Ingest pipeline health always covers every monitored domain."
                  : "This rule is permanently scoped to its monitored domain."}
              </span>
            ) : null}
          </label>
          <label>
            Channels{" "}
            <select
              multiple
              value={channelIds}
              onChange={(event) =>
                setChannelIds([...event.target.selectedOptions].map((option) => option.value))
              }
            >
              {channels.map((channel) => (
                <option key={channel.channelId} value={channel.channelId}>
                  {channel.channelId}
                </option>
              ))}
            </select>
          </label>
          <label>
            Threshold{" "}
            <input
              type="number"
              min="0"
              step="any"
              value={threshold}
              onChange={(event) => setThreshold(event.target.value)}
            />
          </label>
          {noReport ? (
            <label>
              Expected DMARC report interval (seconds){" "}
              <input
                type="number"
                min="1"
                max="31536000"
                step="1"
                value={expectedInterval}
                onChange={(event) => setExpectedInterval(event.target.value)}
              />
            </label>
          ) : null}
          <label className="alert-rule-parameters">
            Parameters (JSON){" "}
            <textarea value={parameters} onChange={(event) => setParameters(event.target.value)} />
          </label>
          <Button type="submit" intent="secondary">
            Save rule
          </Button>
        </div>
      </fieldset>
    </Panel>
  );
}

function AddChannelForm({ onAdd }) {
  const [channelId, setChannelId] = useState("");
  const [kind, setKind] = useState("webhook");
  const [target, setTarget] = useState("");

  function submit(event) {
    event.preventDefault();
    void Promise.resolve(onAdd({ channelId, kind, target })).then((succeeded) => {
      if (succeeded !== false) {
        setChannelId("");
        setTarget("");
      }
    });
  }

  return (
    <Panel as="form" onSubmit={submit} className="add-channel-form">
      <h2>Add a delivery channel</h2>
      <p>
        Add an allowlisted email address or an HTTPS endpoint. Chat channels can be configured where
        their delivery integration is available.
      </p>
      <div className="add-channel-fields">
        <label>
          Channel ID{" "}
          <input
            required
            value={channelId}
            onChange={(event) => setChannelId(event.target.value)}
          />
        </label>{" "}
        <label>
          Kind{" "}
          <select value={kind} onChange={(event) => setKind(event.target.value)}>
            {channelKinds.map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </select>
        </label>{" "}
        <label>
          Target{" "}
          <input
            required
            type={kind === "email" ? "email" : "url"}
            value={target}
            onChange={(event) => setTarget(event.target.value)}
          />
        </label>{" "}
        <Button type="submit">Add channel</Button>
      </div>
    </Panel>
  );
}

function severityTone(severity) {
  if (severity === "critical") return "ember";
  if (severity === "warn") return "warn";
  return "info";
}

function severityLabel(severity) {
  if (severity === "critical") return "Critical";
  if (severity === "warn") return "Warn";
  return "Info";
}

function deliveryStateTone(state) {
  if (state === "delivered" || state === "digested") return "success";
  if (state === "failed") return "ember";
  return "neutral";
}

function attemptTone(outcome) {
  if (outcome === "delivered") return "success";
  if (outcome === "retryable-failure") return "warn";
  return "ember";
}

function ruleTitle(ruleType) {
  const titles = {
    "new-sender": "New sender detected",
    "compliance-posture-regression": "Compliance regression",
    "dns-drift-policy-downgrade": "DNS drift & policy downgrade",
    "failure-spike-delivery-health": "Failure spike & TLS delivery",
    "ingest-pipeline-health": "Ingest pipeline health",
    "ingest-pipeline-quiet": "Ingest pipeline quiet",
    "no-report": "No DMARC aggregate report",
    "registration-change": "Registration change",
    "dependency-failure": "Dependency failure",
    "lockdown-drift": "Non-sending lockdown drift",
  };
  return titles[ruleType] ?? ruleType;
}

function AttemptList({ attempts }) {
  if (attempts.length === 0) return <p className="alert-attempt-empty">No delivery attempts.</p>;
  return (
    <ol className="alert-attempt-list">
      {attempts.map((attempt) => (
        <li key={attempt.attemptId}>
          {attempt.channelId}: attempt {attempt.attemptNumber} — {attempt.outcome}
          {attempt.statusCode === null ? "" : ` (${attempt.statusCode})`}
          {attempt.detail ? ` — ${attempt.detail}` : ""}
        </li>
      ))}
    </ol>
  );
}
