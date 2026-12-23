import { StatusWord, Tabs, TabsContent, TabsList, TabsTrigger } from "@m7kni/ui";
import {
  ChartBarIcon,
  GitDiffIcon,
  MagnifyingGlassIcon,
  PulseIcon,
  ShieldWarningIcon,
  WarningIcon,
} from "@phosphor-icons/react";
import { useCallback, useEffect, useRef, useState } from "react";

import { isValidAlertChannelTarget } from "../alerting/channels/target.ts";
import { defaultFetch } from "../shared/fetcher.ts";
import { alertRuleDisplayName } from "../shared/operator-copy.ts";
import { AlertDialog, closeAlertDialog } from "./alert-dialog.jsx";
import { Timestamp } from "./presentation.jsx";
import {
  Button,
  Surface,
  EmptySurface,
  FieldError,
  calloutClass,
  ErrorState,
  RouteLoadingState,
} from "./shell-primitives.jsx";
import { readJsonResponse } from "./surface-shared.jsx";

function StatusLabel({ tone = "neutral", children }) {
  if (tone === "success" || tone === "ok") return <StatusWord note={children} status="ok" />;
  if (tone === "ember" || tone === "critical") return <StatusWord note={children} status="fail" />;
  if (tone === "warn") return <StatusWord note={children} status="warn" />;
  return <StatusWord status="info" label={children} />;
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
        className="size-4 accent-primary"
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
  lookalike: {
    Icon: WarningIcon,
    description: "Alerts on undismissed lookalike certificates with live DNS records.",
  },
  "bimi-expiry": {
    Icon: WarningIcon,
    description: "Warns when a mark certificate has 30, 14 or 7 days left.",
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
  "dkim-selector-health": {
    Icon: PulseIcon,
    description:
      "Fires when a DKIM selector's key changes, is retired or is revoked, when a key is short or in test mode, or when a key is due for rotation.",
  },
  "mx-tls-expiry": {
    Icon: PulseIcon,
    description: "Warns when a mail server's TLS certificate has 30, 14 or 7 days left.",
  },
  "spf-budget-exhausted": {
    Icon: PulseIcon,
    description: "Fires when the SPF record needs 10 or more DNS lookups. The limit is 10.",
  },
  "inbound-spoof-observed": {
    Icon: PulseIcon,
    description:
      "Fires when a message you received claims to come from your domain and failed DMARC.",
  },
  "correspondent-posture-regression": {
    Icon: PulseIcon,
    description:
      "Fires when the email security score of a domain that writes to you drops by the threshold or more. This rule is always tenant-wide.",
  },
  "lookalike-correspondent-observed": {
    Icon: PulseIcon,
    description:
      "Fires when a message you received comes from a domain that looks like one of yours. This rule is always tenant-wide.",
  },
  "first-contact-surge": {
    Icon: PulseIcon,
    description:
      "For a spike in mail from senders that have not written to you before. TrustHeader does not detect that spike yet, so this rule does not fire.",
  },
  "reply-to-mismatch": {
    Icon: PulseIcon,
    description:
      "Fires when the Reply-To address of a message you received uses a different domain from its sender. This rule is always tenant-wide.",
  },
};

const ruleScopeKinds = {
  "ingest-pipeline-health": "tenant",
  "ingest-pipeline-quiet": "tenant",
  "correspondent-posture-regression": "tenant",
  "lookalike-correspondent-observed": "tenant",
  "first-contact-surge": "tenant",
  "reply-to-mismatch": "tenant",
};

const parameterFields = {
  "compliance-posture-regression": [
    { key: "minimumDropPercentagePoints", label: "Minimum drop (percentage points)", min: 0 },
    { key: "minimumComparedMessages", label: "Minimum compared messages", min: 0, integer: true },
  ],
  "failure-spike-delivery-health": [
    { key: "minimumBaselineDays", label: "Minimum baseline (days)", min: 0 },
    { key: "minimumSpikePercentagePoints", label: "Minimum spike (percentage points)", min: 0 },
    { key: "minimumComparedMessages", label: "Minimum compared messages", min: 0 },
  ],
  "ingest-pipeline-health": [{ key: "spikeMultiplier", label: "Spike multiplier", min: 1 }],
  "no-report": [
    {
      key: "expectedReportIntervalSeconds",
      label: "Expected DMARC report interval (seconds)",
      min: 1,
      max: 31_536_000,
      integer: true,
      required: true,
    },
  ],
  "registration-change": [{ key: "expiryWarningDays", label: "Expiry warning (days)" }],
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
    ...options,
    headers: {
      accept: "application/json",
      ...(options.body === undefined ? {} : { "content-type": "application/json" }),
      ...options.headers,
    },
  });
  const body = await readJsonResponse(response);
  return body.data;
}

async function loadAlertDomains() {
  const data = await alertApiRequest("/api/v1/domains");
  if (
    !Array.isArray(data.domains) ||
    data.domains.some((item) => typeof item?.domain !== "string")
  ) {
    throw new Error("The monitored domain list was invalid.");
  }
  return data.domains.map((item) => item.domain);
}

export default function AlertsPage() {
  const [model, setModel] = useState(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const refresh = useCallback(async (signal = undefined) => {
    const options = signal === undefined ? {} : { signal };
    const [rules, channels, history, digests, channelDeliveries] = await Promise.allSettled([
      alertApiRequest("/api/v1/alerts/rules", options),
      alertApiRequest("/api/v1/alerts/channels", options),
      alertApiRequest("/api/v1/alerts/history?limit=50", options),
      alertApiRequest("/api/v1/alerts/digests?limit=50", options),
      alertApiRequest("/api/v1/channel-deliveries?limit=50", options),
    ]);
    if (signal?.aborted) return;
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
    const controller = new globalThis.AbortController();
    void refresh(controller.signal);
    return () => controller.abort();
  }, [refresh]);

  async function run(action, successMessage, inline = false) {
    setError("");
    setNotice("");
    try {
      await action();
      setNotice(successMessage);
      await refresh();
      return true;
    } catch (cause) {
      if (inline) throw cause;
      setError(cause instanceof Error ? cause.message : "The action failed.");
      return false;
    }
  }

  if (model === null) {
    return <RouteLoadingState label="Loading alerts and notifications" />;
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
      {notice ? <p role="status">{notice}</p> : null}
      <AlertsDashboard
        {...model}
        loadDomains={loadAlertDomains}
        onSaveRule={(ruleId, patch) =>
          run(
            () =>
              alertApiRequest(`/api/v1/alerts/rules/${ruleId}`, {
                method: "PATCH",
                body: JSON.stringify(patch),
              }),
            "Alert rule updated.",
            true,
          )
        }
        onAddChannel={(channel) =>
          run(
            () =>
              alertApiRequest("/api/v1/alerts/channels", {
                method: "POST",
                body: JSON.stringify(channel),
              }),
            "Delivery channel added.",
            true,
          )
        }
        onTestChannel={(channelId) =>
          run(
            () =>
              alertApiRequest(`/api/v1/alerts/channels/${encodeURIComponent(channelId)}/test`, {
                method: "POST",
              }),
            "Test attempt recorded.",
            true,
          )
        }
        onRemoveChannel={(channelId) =>
          run(
            () =>
              alertApiRequest(`/api/v1/alerts/channels/${encodeURIComponent(channelId)}`, {
                method: "DELETE",
              }),
            "Delivery channel removed and detached from rules.",
            true,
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
  sectionErrors = /** @type {Record<string,string>} */ ({}),
  loadDomains = loadAlertDomains,
}) {
  const [activeTab, setActiveTab] = useState("rules");
  const [selectedRuleId, setSelectedRuleId] = useState(null);
  const [channelAction, setChannelAction] = useState(null);
  const channelsHeading = useRef(null);
  const selectedRule = rules.find((rule) => rule.ruleId === selectedRuleId);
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
            to attach a delivery channel.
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
          <p>Add a delivery channel, then attach it to the rules you want delivered.</p>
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
        {rules.length === 0 ? null : <RuleGroups rules={rules} onEdit={setSelectedRuleId} />}
        {selectedRule === undefined ? null : (
          <RuleEditor
            channels={channels}
            channelsUnavailable={sectionErrors.channels !== undefined}
            key={selectedRule.ruleId}
            loadDomains={loadDomains}
            onClose={() => setSelectedRuleId(null)}
            onSave={onSaveRule}
            rule={selectedRule}
          />
        )}
      </V2TabPanel>

      <V2TabPanel id="channels">
        <div className="grid min-w-0 gap-1 border-b border-border pb-3">
          <h2 ref={channelsHeading} tabIndex={-1}>
            Delivery channels
          </h2>
          <p>Delivery channels are added, tested, or removed; they are never edited in place.</p>
        </div>
        <div id="add-alert-channel">
          <AddChannelForm channels={channels} onAdd={onAddChannel} />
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
                <div className="min-w-0 wrap-anywhere">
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
              <div className="mt-3 flex flex-wrap gap-2">
                <Button
                  intent="outline"
                  onClick={() => setChannelAction({ kind: "test", channel })}
                >
                  Test
                </Button>
                <Button
                  intent="outline"
                  onClick={() => setChannelAction({ kind: "remove", channel })}
                >
                  Remove
                </Button>
              </div>
            </Surface>
          ))}
        </div>
        <WebhookDeliveryLog
          snapshot={channelDeliveries}
          error={sectionErrors.channelDeliveries}
          onReplaceHeaders={onReplaceHeaders}
        />
        {channelAction === null ? null : (
          <ChannelConfirmation
            action={channelAction}
            onClose={() => setChannelAction(null)}
            onRemoved={() => channelsHeading.current?.focus()}
            onConfirm={channelAction.kind === "remove" ? onRemoveChannel : onTestChannel}
          />
        )}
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
            <div
              aria-label="Scrollable alert history table"
              className="w-full max-w-full overflow-x-auto"
              role="region"
              tabIndex={0}
            >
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
                      <td className="px-5 py-3.5">{alertRuleDisplayName(event.ruleType)}</td>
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
            <div
              aria-label="Scrollable daily digest history table"
              className="w-full max-w-full overflow-x-auto"
              role="region"
              tabIndex={0}
            >
              <table className="w-full min-w-[42rem] border-collapse text-sm text-ink-soft">
                <caption className="sr-only">Daily digest deliveries by delivery channel</caption>
                <thead className="text-left [&_th]:text-xs [&_th]:font-medium [&_th]:tracking-label [&_th]:text-ink-muted [&_th]:uppercase">
                  <tr className="border-b border-border">
                    <th className="px-5 py-3.5" scope="col">
                      Delivery channel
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
        <EmptySurface title="No webhook delivery channels configured">
          <p>Add a webhook delivery channel to configure headers and review delivery attempts.</p>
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
              <div
                aria-label={`Scrollable ${channel.channelId} webhook attempt chains table`}
                className="w-full max-w-full overflow-x-auto"
                role="region"
                tabIndex={0}
              >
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
  const nextRowId = useRef(0);
  const createRow = (name = "", value = "") => {
    nextRowId.current += 1;
    return { id: `webhook-header-${String(nextRowId.current)}`, name, value };
  };
  const [rows, setRows] = useState(() => channel.headers.map((header) => createRow(header.name)));
  const [busy, setBusy] = useState(false);

  function update(id, field, value) {
    setRows((current) => current.map((row) => (row.id === id ? { ...row, [field]: value } : row)));
  }

  async function submit(event) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      const saved = await onReplace(
        channel.channelId,
        rows.map(({ name, value }) => ({ name, value })),
      );
      if (saved !== false) {
        setRows((current) => current.map((row) => ({ ...row, value: "" })));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={(event) => void submit(event)}>
      <fieldset disabled={busy}>
        <legend>Replace custom headers</legend>
        <p>
          Re-enter every value. Saving replaces the complete set; leaving the set empty clears it.
        </p>
        {rows.map((row) => (
          <div key={row.id}>
            <label>
              Header name{" "}
              <input
                required
                value={row.name}
                onChange={(event) => update(row.id, "name", event.target.value)}
              />
            </label>{" "}
            <label>
              Secret value{" "}
              <input
                required
                type="password"
                autoComplete="new-password"
                value={row.value}
                onChange={(event) => update(row.id, "value", event.target.value)}
              />
            </label>{" "}
            <Button
              type="button"
              intent="ghost"
              onClick={() => setRows((current) => current.filter((item) => item.id !== row.id))}
            >
              Remove header
            </Button>
          </div>
        ))}
        <Button
          type="button"
          intent="ghost"
          disabled={rows.length >= 8}
          onClick={() => setRows((current) => [...current, createRow()])}
        >
          Add header
        </Button>{" "}
        <Button type="submit" intent="secondary">
          {busy ? "Replacing headers…" : "Replace headers"}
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

function RuleGroups({ rules, onEdit }) {
  const groups = new Map();
  for (const rule of rules) {
    const group = groups.get(rule.ruleType) ?? [];
    group.push(rule);
    groups.set(rule.ruleType, group);
  }
  return (
    <section aria-label="Rules grouped by type" className="grid min-w-0 gap-2">
      {[...groups].map(([type, group], index) => (
        <details
          className="border border-border bg-surface"
          key={type}
          open={index === 0 || group.length === 1}
        >
          <summary className="cursor-pointer px-4 py-3 text-sm font-semibold text-ink">
            <span className="ms-1 wrap-anywhere">{alertRuleDisplayName(type)}</span>{" "}
            <span className="text-xs font-normal text-ink-muted">
              {group.filter((rule) => rule.enabled).length} of {group.length} enabled
            </span>
          </summary>
          <ul className="m-0 list-none divide-y divide-border border-t border-border p-0">
            {group.map((rule) => (
              <li
                className="grid min-w-0 gap-2 px-4 py-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-center"
                data-rule-type={rule.ruleType}
                key={rule.ruleId}
              >
                <ScopeChips scope={displayScope(rule)} />
                <div className="grid min-w-0 gap-1 text-sm text-ink-soft">
                  <span>
                    {rule.enabled ? "Enabled" : "Paused"} · {severityLabel(rule.severity)}
                  </span>
                  {rule.enabled && rule.config.channelIds.length === 0 ? (
                    <StatusLabel tone="warn">
                      No delivery channel — alerts will not be delivered
                    </StatusLabel>
                  ) : (
                    <span className="text-xs text-ink-muted">
                      {rule.config.channelIds.length}{" "}
                      {rule.config.channelIds.length === 1
                        ? "delivery channel"
                        : "delivery channels"}
                    </span>
                  )}
                </div>
                <Button
                  aria-label={`Edit ${alertRuleDisplayName(type)} for ${scopeLabel(displayScope(rule))}`}
                  className="w-fit"
                  intent="outline"
                  onClick={() => onEdit(rule.ruleId)}
                  type="button"
                >
                  Edit rule
                </Button>
              </li>
            ))}
          </ul>
        </details>
      ))}
    </section>
  );
}

function displayScope(rule) {
  // The evaluator ignores a stored domain list on a tenant-wide rule.
  if (ruleScopeKinds[rule.ruleType] === "tenant") return "all";
  const scope = rule.config.scope;
  if (rule.subjectDomain && (scope === "all" || scope.includes(rule.subjectDomain))) {
    return [rule.subjectDomain];
  }
  return scope;
}

function scopeLabel(scope) {
  return scope === "all" ? "All monitored domains" : scope.join(", ") || "No domains selected";
}

function ScopeChips({ scope }) {
  return (
    <div className="flex min-w-0 flex-wrap gap-1.5">
      {(scope === "all" || scope.length === 0 ? [scopeLabel(scope)] : scope).map((label) => (
        <span
          className="max-w-full wrap-anywhere border border-border bg-canvas px-2 py-1 text-xs text-ink"
          key={label}
        >
          {label}
        </span>
      ))}
    </div>
  );
}

function Field({ id, label, error = undefined, children }) {
  return (
    <div className="grid min-w-0 content-start gap-1">
      <label className="text-sm font-medium text-ink" htmlFor={id}>
        {label}
      </label>
      {children({
        id,
        "aria-describedby": error ? `${id}-error` : undefined,
        "aria-invalid": error ? true : undefined,
      })}
      {error ? <FieldError id={`${id}-error`}>{error}</FieldError> : null}
    </div>
  );
}

function RuleEditor({ rule, channels, channelsUnavailable, loadDomains, onClose, onSave }) {
  const presentation = rulePresentation[rule.ruleType] ?? {
    Icon: PulseIcon,
    description: "Choose the alert severity and where to send notifications.",
  };
  const RuleIcon = presentation.Icon;
  const tenantWide = ruleScopeKinds[rule.ruleType] === "tenant";
  const fixedDomain = rule.subjectDomain ?? null;
  const noReport = rule.ruleType === "no-report";
  const [enabled, setEnabled] = useState(rule.enabled);
  const [severity, setSeverity] = useState(rule.severity);
  const [delivery, setDelivery] = useState(rule.config.delivery);
  const [allDomains, setAllDomains] = useState(rule.config.scope === "all");
  const [selectedDomains, setSelectedDomains] = useState(allDomains ? [] : rule.config.scope);
  const [channelIds, setChannelIds] = useState(rule.config.channelIds);
  const [threshold, setThreshold] = useState(String(rule.config.threshold));
  const [draftParameters, setDraftParameters] = useState({});
  const [errors, setErrors] = useState(/** @type {Record<string,string>} */ ({}));
  const [busy, setBusy] = useState(false);
  const fields = parameterFields[rule.ruleType] ?? [];
  const storedParameters = rule.config.parameters;
  const legacySettings = Object.keys(storedParameters).some(
    (key) => key !== "severity" && !fields.some((field) => field.key === key),
  );

  function parameterValue(key) {
    const value = draftParameters[key] ?? storedParameters[key];
    return typeof value === "number" || typeof value === "string" ? String(value) : "";
  }

  function clearError(key) {
    setErrors((current) => ({ ...current, [key]: undefined, form: undefined }));
  }

  async function submit(event) {
    event.preventDefault();
    if (busy) return;
    const dialog = event.currentTarget.closest("dialog");
    const invalid = {};
    const parameters = { ...storedParameters };
    for (const field of fields) {
      if (!Object.hasOwn(draftParameters, field.key) && !field.required) continue;
      const input = parameterValue(field.key);
      if (input === "" && !field.required && !Object.hasOwn(storedParameters, field.key)) continue;
      const value = Number(input);
      if (
        input === "" ||
        !Number.isFinite(value) ||
        (field.integer && !Number.isSafeInteger(value)) ||
        (field.min !== undefined && value < field.min) ||
        (field.max !== undefined && value > field.max)
      ) {
        invalid[field.key] =
          field.max !== undefined
            ? `Enter a whole number from ${field.min} to ${field.max}.`
            : field.min !== undefined
              ? `Enter ${field.integer ? "a whole number" : "a number"} of ${field.min} or more.`
              : "Enter a number.";
      } else {
        parameters[field.key] = value;
      }
    }
    if (threshold.trim() === "" || !Number.isFinite(Number(threshold)) || Number(threshold) < 0) {
      invalid.threshold = "Enter a threshold of zero or more.";
    }
    if (noReport && enabled && channelIds.length === 0) {
      invalid.channels = "Select a delivery channel before enabling this rule.";
    }
    if (noReport && !fixedDomain) invalid.form = "This rule has no monitored domain to save.";
    setErrors(invalid);
    if (Object.keys(invalid).length > 0) return;
    const editableScope = allDomains ? "all" : selectedDomains;
    const scope = tenantWide
      ? "all"
      : noReport
        ? [fixedDomain]
        : fixedDomain
          ? rule.config.scope
          : editableScope;
    setBusy(true);
    try {
      const saved = await onSave(
        rule.ruleId,
        buildRulePatch({
          enabled,
          severity,
          delivery,
          scope,
          channelIds,
          threshold,
          parameters,
        }),
      );
      if (saved === false) throw new Error("The rule could not be saved.");
      dialog.close();
      onClose();
    } catch (error) {
      setErrors({
        form:
          error instanceof Error && error.message
            ? error.message
            : "The rule could not be saved. Your changes are still here.",
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <AlertDialog
      labelledBy="alert-rule-editor-heading"
      describedBy="alert-rule-editor-description"
      busy={busy}
      onClose={onClose}
    >
      <form
        aria-labelledby="alert-rule-editor-heading"
        className="grid max-h-[calc(100dvh_-_2rem)] min-w-0 grid-rows-[auto_minmax(0,1fr)_auto]"
        data-enabled={String(enabled)}
        data-rule-type={rule.ruleType}
        noValidate
        onSubmit={submit}
      >
        <header className="grid min-w-0 gap-2 border-b border-border px-4 py-3 sm:px-6">
          <div className="flex items-center gap-2">
            <RuleIcon aria-hidden="true" size={18} />
            <h2 className="m-0 wrap-anywhere" id="alert-rule-editor-heading">
              Edit {alertRuleDisplayName(rule.ruleType)}
            </h2>
          </div>
          <p className="m-0 text-sm text-ink-soft" id="alert-rule-editor-description">
            {presentation.description}
          </p>
        </header>
        <div className="grid min-w-0 content-start gap-4 overflow-y-auto px-4 py-4 sm:px-6">
          <fieldset className="grid min-w-0 gap-4" disabled={busy}>
            <legend className="sr-only">Rule settings</legend>
            <SwitchField
              label="Enabled"
              checked={enabled}
              onChange={(value) => {
                setEnabled(value);
                clearError("channels");
              }}
            />
            <div className="grid min-w-0 gap-3 sm:grid-cols-2">
              <Field id="alert-rule-severity" label="Severity">
                {(attributes) => (
                  <select
                    {...attributes}
                    value={severity}
                    onChange={(event) => setSeverity(event.target.value)}
                  >
                    {severities.map((value) => (
                      <option value={value} key={value}>
                        {severityLabel(value)}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
              <Field id="alert-rule-delivery" label="Delivery">
                {(attributes) => (
                  <select
                    {...attributes}
                    value={delivery}
                    onChange={(event) => setDelivery(event.target.value)}
                  >
                    {deliveryModes.map((value) => (
                      <option value={value} key={value}>
                        {value === "digest" ? "Daily digest" : "Immediate"}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
            </div>
            <fieldset className="grid min-w-0 gap-2 border-t border-border pt-2">
              <legend className="px-1 text-sm font-semibold">Domain scope</legend>
              {tenantWide || fixedDomain ? (
                <>
                  <ScopeChips scope={displayScope(rule)} />
                  <p className="m-0 text-sm text-ink-soft">
                    {tenantWide
                      ? "This rule always applies tenant-wide."
                      : "This rule is tied to its monitored domain."}
                  </p>
                </>
              ) : (
                <RuleScopePicker
                  allDomains={allDomains}
                  selected={selectedDomains}
                  onModeChange={setAllDomains}
                  onSelect={setSelectedDomains}
                  loadDomains={loadDomains}
                />
              )}
            </fieldset>
            <fieldset
              aria-describedby={errors.channels ? "alert-rule-channels-error" : undefined}
              className="grid min-w-0 gap-2 border-t border-border pt-2"
            >
              <legend className="px-1 text-sm font-semibold">Delivery channels</legend>
              <CheckChoices
                values={channelIds}
                choices={channels.map((channel) => ({
                  value: channel.channelId,
                  note: channel.enabled === false ? "Disabled" : undefined,
                }))}
                missingLabel={
                  channelsUnavailable
                    ? "Delivery channel list unavailable"
                    : "Not in the delivery channel list"
                }
                onChange={(values) => {
                  setChannelIds(values);
                  clearError("channels");
                }}
              />
              {channels.length === 0 ? (
                <p className="m-0 text-sm text-ink-soft">
                  {channelsUnavailable
                    ? "Delivery channels could not load."
                    : "No delivery channels configured."}
                </p>
              ) : null}
              {errors.channels ? (
                <FieldError id="alert-rule-channels-error">{errors.channels}</FieldError>
              ) : null}
            </fieldset>
            <fieldset className="grid min-w-0 gap-3 border-t border-border pt-2 sm:grid-cols-2">
              <legend className="px-1 text-sm font-semibold">Trigger settings</legend>
              <Field id="alert-rule-threshold" label="Threshold" error={errors.threshold}>
                {(attributes) => (
                  <input
                    {...attributes}
                    min="0"
                    onChange={(event) => {
                      setThreshold(event.target.value);
                      clearError("threshold");
                    }}
                    step="any"
                    type="number"
                    value={threshold}
                  />
                )}
              </Field>
              {fields.map((field) => (
                <Field
                  id={`alert-rule-${field.key}`}
                  error={errors[field.key]}
                  key={field.key}
                  label={field.label}
                >
                  {(attributes) => (
                    <input
                      {...attributes}
                      min={field.min}
                      max={field.max}
                      onChange={(event) => {
                        setDraftParameters({ ...draftParameters, [field.key]: event.target.value });
                        clearError(field.key);
                      }}
                      placeholder={
                        Object.hasOwn(storedParameters, field.key) || field.required
                          ? undefined
                          : "Rule default"
                      }
                      required={field.required}
                      step={field.integer ? "1" : "any"}
                      type="number"
                      value={parameterValue(field.key)}
                    />
                  )}
                </Field>
              ))}
              {legacySettings ? (
                <p className="m-0 text-sm text-ink-soft sm:col-span-2">
                  Other stored settings are kept when you save.
                </p>
              ) : null}
            </fieldset>
          </fieldset>
        </div>
        <footer className="grid gap-2 border-t border-border px-4 py-3 sm:px-6">
          {errors.form ? <FieldError>{errors.form}</FieldError> : null}
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              disabled={busy}
              intent="outline"
              onClick={(event) => closeAlertDialog(event, onClose)}
              type="button"
            >
              Cancel
            </Button>
            <Button disabled={busy} type="submit">
              {busy ? "Saving rule…" : "Save rule"}
            </Button>
          </div>
        </footer>
      </form>
    </AlertDialog>
  );
}

function RuleScopePicker({ allDomains, selected, onModeChange, onSelect, loadDomains }) {
  const [inventory, setInventory] = useState({ status: "loading", domains: [] });
  useEffect(() => {
    let active = true;
    void loadDomains().then(
      (domains) => {
        if (active) setInventory({ status: "ready", domains });
      },
      () => {
        if (active) setInventory({ status: "error", domains: [] });
      },
    );
    return () => {
      active = false;
    };
  }, [loadDomains]);
  return (
    <>
      <Field id="alert-rule-scope" label="Apply to">
        {(attributes) => (
          <select
            {...attributes}
            value={allDomains ? "all" : "selected"}
            onChange={(event) => onModeChange(event.target.value === "all")}
          >
            <option value="all">All monitored domains</option>
            <option disabled={allDomains && inventory.status !== "ready"} value="selected">
              Selected domains
            </option>
          </select>
        )}
      </Field>
      {inventory.status === "loading" ? <p role="status">Loading monitored domains…</p> : null}
      {inventory.status === "error" ? (
        <p role="status">
          Monitored domains could not load. Existing scope is kept unless you change it.
        </p>
      ) : null}
      {allDomains ? null : (
        <>
          {inventory.status === "ready" && inventory.domains.length === 0 ? (
            <p>No monitored domains are available.</p>
          ) : null}
          <CheckChoices
            values={selected}
            choices={[...new Set(inventory.domains)].sort().map((value) => ({ value }))}
            missingLabel={inventory.status === "ready" ? "Not in the monitored list" : undefined}
            onChange={onSelect}
          />
          {selected.length === 0 ? (
            <p className="m-0 text-sm text-ink-soft">This rule will not evaluate any domains.</p>
          ) : null}
        </>
      )}
    </>
  );
}

function CheckChoices({ values, choices, missingLabel, onChange }) {
  const unlisted = values.filter((value) => !choices.some((choice) => choice.value === value));
  const options = [...choices, ...unlisted.map((value) => ({ value, note: missingLabel }))];
  if (options.length === 0) return null;
  return (
    <div className="grid max-h-40 min-w-0 gap-1 overflow-y-auto border border-border bg-canvas px-2 py-1">
      {options.map(({ value, note }) => (
        <label className="flex min-h-8 min-w-0 items-center gap-2 text-sm text-ink" key={value}>
          <input
            checked={values.includes(value)}
            className="size-4 shrink-0 accent-primary"
            onChange={(event) =>
              onChange(
                event.target.checked ? [...values, value] : values.filter((item) => item !== value),
              )
            }
            type="checkbox"
          />
          <span className="wrap-anywhere">
            {value}
            {note ? <small className="ml-2 text-ink-muted">{note}</small> : null}
          </span>
        </label>
      ))}
    </div>
  );
}

function channelIdFromName(name) {
  return name
    .normalize("NFKD")
    .replace(/\p{Mark}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-|-$/gu, "");
}

function AddChannelForm({ channels, onAdd }) {
  const [name, setName] = useState("");
  const [kind, setKind] = useState("webhook");
  const [target, setTarget] = useState("");
  const [errors, setErrors] = useState(/** @type {Record<string,string>} */ ({}));
  const [busy, setBusy] = useState(false);
  const channelId = channelIdFromName(name);

  async function submit(event) {
    event.preventDefault();
    if (busy) return;
    const invalid = {};
    if (channelId === "") invalid.name = "Enter a name with at least one letter (A to Z) or digit.";
    else if (channelId.length > 64)
      invalid.name = "Shorten the name so its delivery channel ID is at most 64 characters.";
    else if (channels.some((channel) => channel.channelId === channelId))
      invalid.name = "That delivery channel ID is already in use. Choose a different name.";
    if (
      (kind !== "webhook" && kind !== "email" && kind !== "slack" && kind !== "teams") ||
      !isValidAlertChannelTarget(kind, target)
    ) {
      invalid.target =
        kind === "email"
          ? "Enter a valid email address."
          : "Enter a valid HTTPS endpoint on a public hostname.";
    }
    setErrors(invalid);
    if (Object.keys(invalid).length > 0) return;
    setBusy(true);
    try {
      if ((await onAdd({ channelId, kind, target })) === false)
        throw new Error("The delivery channel could not be added.");
      setName("");
      setTarget("");
    } catch (error) {
      setErrors({
        form:
          error instanceof Error && error.message
            ? error.message
            : "The delivery channel could not be added. Check that its destination is approved and that the delivery channel ID is still available.",
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Surface
      as="form"
      aria-labelledby="add-channel-heading"
      onSubmit={submit}
      noValidate
      className="grid min-w-0 gap-3"
    >
      <div className="grid gap-1">
        <h2 id="add-channel-heading">Add a delivery channel</h2>
        <p className="m-0 text-sm text-ink-soft">
          Use an approved email address or HTTPS endpoint. Chat requires a configured integration.
        </p>
      </div>
      <fieldset className="grid min-w-0 gap-3 md:grid-cols-2" disabled={busy}>
        <legend className="sr-only">New delivery channel details</legend>
        <Field id="alert-channel-name" label="Delivery channel name" error={errors.name}>
          {(attributes) => (
            <input
              {...attributes}
              autoComplete="off"
              onChange={(event) => {
                setName(event.target.value);
                setErrors((current) => ({ ...current, name: undefined, form: undefined }));
              }}
              required
              value={name}
            />
          )}
        </Field>
        <Field id="alert-channel-id" label="Delivery channel ID">
          {(attributes) => (
            <input
              {...attributes}
              aria-describedby="alert-channel-id-help"
              className="font-mono"
              readOnly
              value={channelId}
            />
          )}
        </Field>
        <p className="m-0 text-xs text-ink-muted md:col-span-2" id="alert-channel-id-help">
          The ID is made from the name. It is what rules and history will show.
        </p>
        <Field id="alert-channel-kind" label="Kind">
          {(attributes) => (
            <select
              {...attributes}
              onChange={(event) => {
                setKind(event.target.value);
                setTarget("");
                setErrors((current) => ({ ...current, target: undefined, form: undefined }));
              }}
              value={kind}
            >
              {channelKinds.map((value) => (
                <option value={value} key={value}>
                  {value}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field id="alert-channel-target" label="Target" error={errors.target}>
          {(attributes) => (
            <input
              {...attributes}
              autoComplete={kind === "email" ? "off" : "new-password"}
              onChange={(event) => {
                setTarget(event.target.value);
                setErrors((current) => ({ ...current, target: undefined, form: undefined }));
              }}
              required
              type={kind === "email" ? "email" : "password"}
              value={target}
            />
          )}
        </Field>
      </fieldset>
      {errors.form ? <FieldError>{errors.form}</FieldError> : null}
      <Button className="w-fit" disabled={busy} type="submit">
        {busy ? "Adding delivery channel…" : "Add delivery channel"}
      </Button>
    </Surface>
  );
}

function ChannelConfirmation({ action, onClose, onRemoved, onConfirm }) {
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState(null);
  const remove = action.kind === "remove";
  async function confirm(event) {
    if (busy) return;
    const dialog = event.currentTarget.closest("dialog");
    setBusy(true);
    setErrorMessage(null);
    try {
      if ((await onConfirm(action.channel.channelId)) === false)
        throw new Error(
          remove
            ? "The delivery channel could not be removed. Check whether an enabled no-report rule still needs it."
            : "A test attempt could not be recorded. Check the delivery channel before trying again.",
        );
      dialog.close();
      onClose();
      if (remove) onRemoved();
    } catch (error) {
      setErrorMessage(
        error instanceof Error && error.message
          ? error.message
          : remove
            ? "The delivery channel could not be removed. Check whether an enabled no-report rule still needs it."
            : "A test attempt could not be recorded. Check the delivery channel before trying again.",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <AlertDialog
      labelledBy="alert-channel-confirm-heading"
      describedBy="alert-channel-confirm-description"
      critical
      busy={busy}
      onClose={onClose}
    >
      <div className="grid gap-3 p-4 sm:p-5">
        <h2 id="alert-channel-confirm-heading">
          {remove ? "Remove delivery channel?" : "Send a test notification?"}
        </h2>
        <p className="m-0 wrap-anywhere font-medium">{action.channel.channelId}</p>
        <p className="m-0 text-sm text-ink-soft" id="alert-channel-confirm-description">
          {remove
            ? "This detaches the delivery channel from its rules. Rules with no other delivery channel will stop delivering alerts. Delivery history is retained."
            : "This sends a real test notification to the configured destination and records the delivery attempt."}
        </p>
        {errorMessage !== null ? <FieldError>{errorMessage}</FieldError> : null}
        <div className="flex flex-wrap justify-end gap-2">
          <Button
            data-dialog-initial-focus
            disabled={busy}
            intent="outline"
            onClick={(event) => closeAlertDialog(event, onClose)}
            type="button"
          >
            Cancel
          </Button>
          <Button
            disabled={busy}
            intent={remove ? "destructive" : "primary"}
            onClick={confirm}
            type="button"
          >
            {busy ? "Working…" : remove ? "Remove delivery channel" : "Send test"}
          </Button>
        </div>
      </div>
    </AlertDialog>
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
