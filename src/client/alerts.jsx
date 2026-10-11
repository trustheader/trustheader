import {
  StatusWord,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Button as UiButton,
} from "@m7kni/ui";
import {
  ChartBarIcon,
  GitDiffIcon,
  MagnifyingGlassIcon,
  PulseIcon,
  ShieldWarningIcon,
  WarningIcon,
} from "@phosphor-icons/react";
import { useCallback, useEffect, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { Timestamp } from "./presentation.jsx";
import { calloutClass, ErrorState, RouteLoadingState } from "./shell-primitives.jsx";

function Button({ intent = "primary", as = undefined, href = undefined, children, ...props }) {
  const variant = intent === "primary" ? "default" : intent;
  if (as === "a") {
    return (
      <UiButton
        nativeButton={false}
        render={<a href={href} {...props} />}
        size="sm"
        variant={variant}
      >
        {children}
      </UiButton>
    );
  }
  return (
    <UiButton size="sm" variant={variant} {...props}>
      {children}
    </UiButton>
  );
}

function Surface({ as: Tag = "section", className = "", variant = "default", children, ...props }) {
  return (
    <Tag
      className={`${variant === "flush" ? "" : "border border-border bg-surface p-5"} ${className}`.trim()}
      {...props}
    >
      {children}
    </Tag>
  );
}

function EmptySurface({ title, action = null, children }) {
  return (
    <section className={calloutClass()} role="status">
      <h2 className="text-sm font-semibold text-ink">{title}</h2>
      <div className="mt-1 text-sm text-ink-soft">{children}</div>
      {action === null ? null : <div className="mt-3">{action}</div>}
    </section>
  );
}

function StatusLabel({ tone = "neutral", children }) {
  if (tone === "success" || tone === "ok") return <StatusWord note={children} status="ok" />;
  if (tone === "ember" || tone === "critical") return <StatusWord note={children} status="fail" />;
  if (tone === "warn") return <StatusWord note={children} status="warn" />;
  return <span className="font-mono text-xs font-medium text-ink-muted">○ {children}</span>;
}

function V2Tabs({ label, tabs }) {
  return (
    <TabsList
      activateOnFocus
      aria-label={label}
      className="h-auto max-w-full flex-wrap justify-start border-b border-border"
      variant="line"
    >
      {tabs.map((tab) => (
        <TabsTrigger
          aria-controls={`${tab.id}-panel`}
          className="px-3 py-2 text-ink-soft data-active:text-ink focus-visible:outline-2 focus-visible:outline-offset-2"
          id={`${tab.id}-tab`}
          key={tab.id}
          value={tab.id}
        >
          {tab.label}
        </TabsTrigger>
      ))}
    </TabsList>
  );
}

function V2TabPanel({ id, children }) {
  return (
    <TabsContent
      aria-labelledby={`${id}-tab`}
      className="grid min-w-0 gap-4"
      id={`${id}-panel`}
      keepMounted
      value={id}
    >
      {children}
    </TabsContent>
  );
}

function SwitchField({ label, checked, onChange }) {
  return (
    <label className="flex items-center gap-2 text-sm font-medium text-ink">
      <input
        checked={checked}
        className="size-4 accent-accent"
        onChange={(event) => onChange(event.target.checked)}
        type="checkbox"
      />
      {label}
    </label>
  );
}

const severities = ["critical", "warn", "info"];
const deliveryModes = ["immediate", "digest"];
const channelKinds = ["webhook", "email", "slack", "teams"];
const rulePresentation = {
  "new-sender": {
    Icon: MagnifyingGlassIcon,
    description:
      "Fires when a previously unseen source crosses the configured daily message floor. Approved and muted sources do not fire.",
  },
  "compliance-posture-regression": {
    Icon: ChartBarIcon,
    description:
      "Compares the current aligned pass rate and posture score with the configured trailing baseline.",
  },
  "dns-drift-policy-downgrade": {
    Icon: GitDiffIcon,
    description:
      "Fires when monitored email-security records change or disappear outside an acknowledged product workflow.",
  },
  "failure-spike-delivery-health": {
    Icon: WarningIcon,
    description:
      "Fires on authentication failures above baseline or reported TLS delivery failures after enough baseline data exists.",
  },
  "ingest-pipeline-health": {
    Icon: PulseIcon,
    description:
      "Tracks unknown and malformed ingest volume against baseline. This rule is always tenant-wide.",
  },
  "ingest-pipeline-quiet": {
    Icon: PulseIcon,
    description:
      "Fires when tenant-attributed SMTP receipts stop beyond the earliest applicable domain deadline. This rule is always tenant-wide.",
  },
  "no-report": {
    Icon: PulseIcon,
    description:
      "Fires when an active sending domain has no admitted DMARC aggregate report by its configured interval.",
  },
  "registration-change": {
    Icon: GitDiffIcon,
    description: "Tracks material registration changes for monitored domains.",
  },
  "dependency-failure": {
    Icon: WarningIcon,
    description: "Tracks failures in discovered email-delivery dependencies.",
  },
  "lockdown-drift": {
    Icon: ShieldWarningIcon,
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
    return <RouteLoadingState count={4} label="Loading alerts and notifications" />;
  }

  return (
    <div data-screen="alerts">
      <div className="grid min-w-0 gap-1 border-b border-border pb-5">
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
  const [selectedRuleId, setSelectedRuleId] = useState(null);
  const tabs = [
    { id: "rules", label: "Rules" },
    { id: "channels", label: "Delivery channels" },
    { id: "history", label: "Alert history" },
  ];
  return (
    <Tabs
      aria-label="Alert rules"
      className="min-w-0 flex-col gap-6 text-ink"
      data-v2-list="alerts"
      value={activeTab}
      onValueChange={setActiveTab}
    >
      {rules.some((rule) => rule.enabled && rule.config.channelIds.length === 0) ? (
        <section className={calloutClass()} role="alert">
          <h2 className="text-sm font-semibold text-ink">Enabled rules have no delivery channel</h2>
          <p>
            Alerts from these rules are recorded but will not be delivered. Select each flagged rule
            to attach a channel.
          </p>
          <Button intent="ghost" onClick={() => setActiveTab("channels")}>
            Configure delivery channels
          </Button>
        </section>
      ) : null}
      {sectionErrors.channels === undefined && channels.length === 0 ? (
        <EmptySurface
          title="No delivery channels configured"
          action={
            <Button as="a" href="#add-alert-channel" onClick={() => setActiveTab("channels")}>
              Add a delivery channel
            </Button>
          }
        >
          <p>Add a channel, then attach it to the rules you want delivered.</p>
        </EmptySurface>
      ) : null}
      <V2Tabs label="Alert settings and history" tabs={tabs} />
      <V2TabPanel id="rules">
        {sectionErrors.rules === undefined && rules.length === 0 ? (
          <EmptySurface title="No alert rules are available">
            <p>The shipped rule catalogue could not be loaded.</p>
          </EmptySurface>
        ) : null}
        {sectionErrors.rules === undefined ? null : (
          <ErrorState title="Rule configuration could not load">
            <p>{sectionErrors.rules}</p>
          </ErrorState>
        )}
        {rules.length === 0 ? null : (
          <>
            <div
              aria-label="Scrollable alert rules table"
              className="w-full max-w-full overflow-x-auto"
              role="region"
              tabIndex={0}
            >
              <table className="w-full min-w-[42rem] border-collapse text-sm text-ink-soft">
                <caption className="sr-only">Alert rules</caption>
                <thead className="text-left [&_th]:text-xs [&_th]:font-medium [&_th]:tracking-label [&_th]:text-ink-muted [&_th]:uppercase">
                  <tr className="border-b border-border">
                    <th className="px-5 py-3.5" scope="col">
                      Rule
                    </th>
                    <th className="px-5 py-3.5" scope="col">
                      Severity
                    </th>
                    <th className="px-5 py-3.5" scope="col">
                      Scope
                    </th>
                    <th className="px-5 py-3.5" scope="col">
                      Channels
                    </th>
                    <th className="px-5 py-3.5" scope="col">
                      Enabled
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {rules.map((rule) => (
                    <tr
                      className="border-b border-border last:border-0 hover:bg-hover"
                      data-rule-type={rule.ruleType}
                      key={rule.ruleId}
                    >
                      <th className="px-5 py-3.5 text-left font-semibold text-ink" scope="row">
                        <button
                          className="border-0 bg-transparent p-0 text-left font-semibold text-ink underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                          type="button"
                          onClick={() => setSelectedRuleId(rule.ruleId)}
                        >
                          {ruleTitle(rule.ruleType)}
                        </button>
                      </th>
                      <td className="px-5 py-3.5">{severityLabel(rule.severity)}</td>
                      <td className="px-5 py-3.5">{ruleScopeLabel(rule.config.scope)}</td>
                      <td className="px-5 py-3.5">
                        {rule.enabled && rule.config.channelIds.length === 0 ? (
                          <StatusLabel tone="warn">
                            No delivery channel — alerts will not be delivered
                          </StatusLabel>
                        ) : (
                          rule.config.channelIds.length
                        )}
                      </td>
                      <td className="px-5 py-3.5">{rule.enabled ? "Enabled" : "Paused"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {selectedRuleId === null
              ? null
              : (() => {
                  const selected = rules.find((rule) => rule.ruleId === selectedRuleId);
                  return selected === undefined ? null : (
                    <RuleEditor
                      channels={channels}
                      key={selected.ruleId}
                      onSave={onSaveRule}
                      rule={selected}
                    />
                  );
                })()}
          </>
        )}
      </V2TabPanel>

      <V2TabPanel id="channels">
        <div className="grid min-w-0 gap-1 border-b border-border pb-3">
          <h2>Delivery channels</h2>
          <p>Channels are added, tested, or removed; they are never edited in place.</p>
        </div>
        <div id="add-alert-channel">
          <AddChannelForm onAdd={onAddChannel} />
        </div>
        {sectionErrors.channels === undefined ? null : (
          <ErrorState title="Delivery channels could not load">
            <p>{sectionErrors.channels}</p>
          </ErrorState>
        )}
        <div className="grid min-w-0 gap-3">
          {channels.map((channel) => (
            <Surface key={channel.channelId}>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h2>{channel.channelId}</h2>
                  <p>
                    {channel.kind} · <code>{channelTargetLabel(channel, "tenant-configured")}</code>
                  </p>
                </div>
                {channel.lastOutcome ? (
                  <StatusLabel tone={attemptTone(channel.lastOutcome)}>
                    {channel.lastOutcome}
                  </StatusLabel>
                ) : (
                  <StatusLabel>Not tested</StatusLabel>
                )}
              </div>
              <Button intent="ghost" onClick={() => onTestChannel(channel.channelId)}>
                Test
              </Button>{" "}
              <Button intent="destructive" onClick={() => onRemoveChannel(channel.channelId)}>
                Remove
              </Button>
            </Surface>
          ))}
        </div>
        <WebhookDeliveryLog
          snapshot={channelDeliveries}
          error={sectionErrors.channelDeliveries}
          onReplaceHeaders={onReplaceHeaders}
        />
      </V2TabPanel>

      <V2TabPanel id="history">
        <h2 id="alert-history-heading">Alert history</h2>
        {sectionErrors.events === undefined && events.length === 0 ? (
          <EmptySurface title="Nothing has fired yet">
            <p>Alert events and their delivery attempts will appear here.</p>
          </EmptySurface>
        ) : null}
        {sectionErrors.events === undefined ? null : (
          <ErrorState title="Alert history could not load">
            <p>{sectionErrors.events}</p>
          </ErrorState>
        )}
        {events.length === 0 ? null : (
          <Surface variant="flush" className="grid min-w-0 gap-4">
            <div className="w-full max-w-full overflow-x-auto" tabIndex="0">
              <table className="w-full min-w-[42rem] border-collapse text-sm text-ink-soft">
                <caption className="sr-only">Alert events and their delivery state</caption>
                <thead className="text-left [&_th]:text-xs [&_th]:font-medium [&_th]:tracking-label [&_th]:text-ink-muted [&_th]:uppercase">
                  <tr className="border-b border-border">
                    <th className="px-5 py-3.5" scope="col">
                      Severity
                    </th>
                    <th className="px-5 py-3.5" scope="col">
                      Alert
                    </th>
                    <th className="px-5 py-3.5" scope="col">
                      Domain
                    </th>
                    <th className="px-5 py-3.5" scope="col">
                      Detail
                    </th>
                    <th className="px-5 py-3.5" scope="col">
                      Delivery state
                    </th>
                    <th className="px-5 py-3.5" scope="col">
                      Attempts
                    </th>
                    <th className="px-5 py-3.5" scope="col">
                      Fired
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {events.map((event) => (
                    <tr key={event.eventId}>
                      <td className="px-5 py-3.5">
                        <StatusLabel tone={severityTone(event.severity)}>
                          {severityLabel(event.severity)}
                        </StatusLabel>
                      </td>
                      <td className="px-5 py-3.5">{ruleTitle(event.ruleType)}</td>
                      <td className="px-5 py-3.5">
                        {event.policyDomain ?? "All monitored domains"}
                      </td>
                      <td className="px-5 py-3.5">{event.detail ?? "No additional detail."}</td>
                      <td className="px-5 py-3.5">
                        <StatusLabel tone={deliveryStateTone(event.deliveryState)}>
                          {event.deliveryState}
                        </StatusLabel>
                      </td>
                      <td className="px-5 py-3.5">
                        <AttemptList attempts={event.attempts} />
                      </td>
                      <td className="px-5 py-3.5">
                        <Timestamp value={event.createdAt} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Surface>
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
          <Surface variant="flush" className="grid min-w-0 gap-4">
            <div className="w-full max-w-full overflow-x-auto" tabIndex="0">
              <table className="w-full min-w-[42rem] border-collapse text-sm text-ink-soft">
                <caption className="sr-only">Per-channel daily digest deliveries</caption>
                <thead className="text-left [&_th]:text-xs [&_th]:font-medium [&_th]:tracking-label [&_th]:text-ink-muted [&_th]:uppercase">
                  <tr className="border-b border-border">
                    <th className="px-5 py-3.5" scope="col">
                      Channel
                    </th>
                    <th className="px-5 py-3.5" scope="col">
                      UTC period
                    </th>
                    <th className="px-5 py-3.5" scope="col">
                      Event count
                    </th>
                    <th className="px-5 py-3.5" scope="col">
                      Delivery state
                    </th>
                    <th className="px-5 py-3.5" scope="col">
                      Attempts
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {digests.map((digest) => (
                    <tr key={digest.digestId}>
                      <td className="px-5 py-3.5">{digest.channelId ?? digest.digestId}</td>
                      <td className="px-5 py-3.5">
                        {digest.periodStart} to {digest.periodEnd}
                      </td>
                      <td className="px-5 py-3.5">
                        {digest.eventIds.length}
                        <small className="block">
                          Events: {digest.eventIds.join(", ") || "none"}
                        </small>
                      </td>
                      <td className="px-5 py-3.5">
                        <StatusLabel tone={deliveryStateTone(digest.state)}>
                          {digest.state}
                        </StatusLabel>
                      </td>
                      <td className="px-5 py-3.5">
                        <AttemptList attempts={digest.attempts} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Surface>
        )}
      </V2TabPanel>
    </Tabs>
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
      <div className="grid min-w-0 gap-1 border-b border-border pb-3">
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
        <EmptySurface title="No webhook channels configured">
          <p>Add a webhook channel to configure headers and review delivery attempts.</p>
        </EmptySurface>
      ) : null}
      <div className="grid min-w-0 gap-3">
        {channels.map((channel) => (
          <Surface key={channel.channelId}>
            <div className="flex flex-wrap items-start justify-between gap-3">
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
              <div className="w-full max-w-full overflow-x-auto" tabIndex="0">
                <table className="w-full min-w-[42rem] border-collapse text-sm text-ink-soft">
                  <caption className="sr-only">{channel.channelId} webhook attempt chains</caption>
                  <thead className="text-left [&_th]:text-xs [&_th]:font-medium [&_th]:tracking-label [&_th]:text-ink-muted [&_th]:uppercase">
                    <tr className="border-b border-border">
                      <th className="px-5 py-3.5" scope="col">
                        Idempotency key
                      </th>
                      <th className="px-5 py-3.5" scope="col">
                        State
                      </th>
                      <th className="px-5 py-3.5" scope="col">
                        Attempts
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {channel.deliveries.map((delivery, index) => (
                      <tr key={delivery.idempotencyKey ?? `legacy-${String(index)}`}>
                        <td className="px-5 py-3.5">
                          <code>{delivery.idempotencyKey ?? "Unavailable for legacy attempt"}</code>
                        </td>
                        <td className="px-5 py-3.5">
                          <StatusLabel tone={webhookDeliveryTone(delivery.state)}>
                            {delivery.state}
                          </StatusLabel>
                        </td>
                        <td className="px-5 py-3.5">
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
          </Surface>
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
    Icon: PulseIcon,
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
    <Surface
      as="form"
      onSubmit={submit}
      className="grid min-w-0 gap-4"
      data-rule-type={rule.ruleType}
      data-enabled={String(enabled)}
    >
      <fieldset>
        <legend className="sr-only">{ruleTitle(rule.ruleType)}</legend>
        {formError === "" ? null : <p role="alert">{formError}</p>}
        <div className="grid min-w-0 gap-4 md:grid-cols-[auto_minmax(0,1fr)_auto]">
          <span
            className="grid size-8 place-items-center border border-border bg-canvas text-ink"
            aria-hidden="true"
          >
            <RuleIcon size={16} />
          </span>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2>{ruleTitle(rule.ruleType)}</h2>
              {severity === "critical" ? (
                <StatusLabel tone="ember">Critical severity</StatusLabel>
              ) : null}
            </div>
            <p>{presentation.description}</p>
            <div
              className="mt-2 flex flex-wrap gap-2 text-xs text-ink-muted"
              role="group"
              aria-label="Selected channels"
            >
              {channelIds.length === 0 ? (
                <span>No delivery channel selected</span>
              ) : (
                channelIds.map((channelId) => <span key={channelId}>{channelId}</span>)
              )}
            </div>
          </div>
          <SwitchField label="Enabled" checked={enabled} onChange={setEnabled} />
        </div>
        <div className="grid min-w-0 gap-3 md:grid-cols-2">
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
              <span id={scopeDescriptionId} className="text-sm text-ink-muted">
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
          <label className="grid gap-1 md:col-span-2">
            Parameters (JSON){" "}
            <textarea value={parameters} onChange={(event) => setParameters(event.target.value)} />
          </label>
          <Button type="submit" intent="secondary">
            Save rule
          </Button>
        </div>
      </fieldset>
    </Surface>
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
    <Surface
      as="form"
      aria-labelledby="add-channel-heading"
      onSubmit={submit}
      className="grid min-w-0 gap-3"
    >
      <h2 id="add-channel-heading">Add a delivery channel</h2>
      <p>
        Add an allowlisted email address or an HTTPS endpoint. Chat channels can be configured where
        their delivery integration is available.
      </p>
      <div className="grid min-w-0 gap-3 md:grid-cols-4 md:items-end">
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
    </Surface>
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

function ruleScopeLabel(scope) {
  return scope === "all" ? "All monitored domains" : scope.join(", ");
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
  if (attempts.length === 0)
    return <p className="m-0 text-sm text-ink-muted">No delivery attempts.</p>;
  return (
    <ol className="m-0 grid list-none gap-1 p-0 text-xs text-ink-soft">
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
