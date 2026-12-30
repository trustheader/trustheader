import { StatusWord } from "@m7kni/ui";
import { formatOperatorTimestamp } from "./presentation.jsx";
import { useCallback, useId, useState } from "react";

import { parseDomain } from "../shared/domain.ts";
import { defaultFetch } from "../shared/fetcher.ts";
import { documentationLink } from "./documentation-link.js";
import {
  FieldError,
  FormError,
  FormValidationError,
  useFormValidation,
  validationControlClass,
} from "./form-validation.jsx";
import InboundCaptureWindow from "./inbound-capture.jsx";
import {
  InboundCopyMechanismGuidance,
  InboundEvidenceNotes,
  InboundSubnav,
  inboundExtractionLoss,
} from "./inbound-coverage.jsx";
import { Button, calloutClass, ErrorState, RouteLoadingState } from "./shell-primitives.jsx";
import { useStatusAnnouncement } from "./status-announcer.jsx";
import { fetchJson, requestData, useLoad } from "./surface-shared.jsx";

const setupPath = "/api/v1/inbound/setup";

export function inboundSetupResponse(value) {
  const data = value?.status === "ok" ? value.data : null;
  if (
    data === null ||
    typeof data !== "object" ||
    typeof data.enabled !== "boolean" ||
    data.privacy !== "metadata-only-bodies-discarded-before-any-write" ||
    inboundExtractionLoss(data.extractionLoss) === null ||
    !Array.isArray(data.channels) ||
    !data.channels.every(isChannel) ||
    !Array.isArray(data.receivingRoutes) ||
    !data.receivingRoutes.every(isReceivingRoute) ||
    ["legacyReceivingRoute", "channel", "receivingRoute"].some((key) => Object.hasOwn(data, key))
  ) {
    return null;
  }
  return data;
}

export default function InboundSetupPage({ request = defaultFetch, canEditRoute = false }) {
  const announce = useStatusAnnouncement();
  const state = useLoad(useCallback((signal) => loadInboundSetup(request, { signal }), [request]));
  const quality = useLoad(
    useCallback((signal) => requestData("/api/v1/inbound/signals", { request, signal }), [request]),
  );
  const [providerPath, setProviderPath] = useState("microsoft-365");
  const [pending, setPending] = useState(null);
  const [enableError, setEnableError] = useState(null);

  async function enable(event, createAdditional = false) {
    event.preventDefault();
    setPending("enable");
    setEnableError(null);
    try {
      const setup = await loadInboundSetup(request, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          providerPath,
          ...(createAdditional ? { createAdditional: true } : {}),
        }),
      });
      state.setData(setup);
      announce(createAdditional ? "Receiving channel added." : "Inbound setup enabled.");
    } catch (error) {
      setEnableError(
        error instanceof Error ? error.message : "Inbound setup could not be enabled.",
      );
    } finally {
      setPending(null);
    }
  }

  async function saveReceivingRoute(route) {
    const fallbackError = "Receiving route could not be saved.";
    setPending("receiving-route");
    try {
      await requestData(setupPath, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(route),
        request,
        fallbackError,
        validate: (data) =>
          isReceivingRoute(data?.receivingRoute) &&
          data.receivingRoute.channelId === route.channelId,
      });
      const setup = await loadInboundSetup(request).catch(() => {
        throw new Error("Receiving route saved, but setup could not refresh. Reload to check it.");
      });
      state.setData(setup);
      quality.retry();
      if (!setup.receivingRoutes.some(({ channelId }) => channelId === route.channelId)) {
        throw routeFieldError(
          "receivingDomain",
          "Receiving route saved but not active. Use an active monitored domain.",
        );
      }
      announce("Receiving route saved.");
    } finally {
      setPending(null);
    }
  }

  return (
    <section
      aria-labelledby="inbound-setup-heading"
      className="grid min-w-0 gap-6 text-ink"
      data-screen="inbound-setup"
      data-v2-editor="inbound-setup"
      data-v2-list="inbound-setup"
    >
      <header className="grid min-w-0 gap-1 border-b border-border pb-5">
        <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
          Inbound analysis
        </p>
        <h1 className="text-lg font-semibold text-ink" id="inbound-setup-heading">
          Set up inbound copy analysis
        </h1>
        <p className="mt-1 text-sm text-ink-soft">
          <a className="inline-link" {...documentationLink("data-sources/inbound-channel-setup/")}>
            Receiving channel setup guide
          </a>
        </p>
      </header>
      <InboundSubnav current="setup" />
      <PrivacyBoundary />
      {state.status === "loading" ? <RouteLoadingState label="Loading inbound setup" /> : null}
      {state.status === "error" ? (
        <ErrorState
          title="Inbound setup could not load"
          action={
            <Button
              aria-label="Try again to load inbound setup"
              onClick={() => {
                state.retry();
                quality.retry();
              }}
            >
              Try again
            </Button>
          }
        >
          {state.detail}
        </ErrorState>
      ) : null}
      {state.status === "ready" && !state.data.enabled ? (
        <EnableForm
          busy={pending === "enable"}
          disabled={pending !== null}
          error={enableError}
          onChange={setProviderPath}
          onSubmit={enable}
          providerPath={providerPath}
        />
      ) : null}
      {state.status === "ready" && state.data.enabled ? (
        <>
          <SetupGuide
            disabled={pending !== null}
            onSaveReceivingRoute={canEditRoute ? saveReceivingRoute : null}
            quality={quality.data?.quality ?? null}
            request={request}
            setup={state.data}
          />
          <EnableForm
            additional
            busy={pending === "enable"}
            disabled={pending !== null}
            error={enableError}
            onChange={setProviderPath}
            onSubmit={enable}
            providerPath={providerPath}
          />
        </>
      ) : null}
      <InboundEvidenceNotes
        extractionLoss={state.status === "ready" ? state.data.extractionLoss : undefined}
      >
        <InboundCopyMechanismGuidance />
      </InboundEvidenceNotes>
    </section>
  );
}

export function PrivacyBoundary() {
  return (
    <section
      aria-label="Inbound privacy boundary"
      className={calloutClass({ tone: "warn" })}
      data-inbound-privacy="body-discard"
    >
      <h2 className="text-sm font-semibold text-ink">Metadata only. Bodies are discarded.</h2>
      <p className="mt-2 text-sm text-ink-soft">
        The provider sends a full message copy, but this service discards its body before any
        archive, queue, database, analytics, log, triage, or dead-letter write. Subjects and address
        local parts are not retained.
      </p>
    </section>
  );
}

function EnableForm({
  providerPath,
  onChange,
  onSubmit,
  busy,
  disabled,
  error,
  additional = false,
}) {
  return (
    <section
      aria-label="Enable inbound analysis"
      className="grid gap-4 border-y border-border bg-surface px-6 py-4"
    >
      <div>
        <h2 className="text-sm font-semibold text-ink">
          {additional ? "Add another inbound route" : "Choose a provider setup path"}
        </h2>
        <p className="mt-1 text-sm text-ink-soft">
          Enablement creates a private routing address. It does not prove provider receipt or header
          survival.
        </p>
      </div>
      <form className="grid gap-4" onSubmit={(event) => onSubmit(event, additional)}>
        {error === null ? null : (
          <p className="text-sm text-fail" role="alert">
            {error}
          </p>
        )}
        <label className="grid gap-1 text-sm font-medium text-ink" htmlFor="inbound-provider-path">
          <span>Provider</span>
          <select
            className="h-7 min-h-0 w-full border border-border bg-surface px-2 py-0 font-mono text-xs text-ink focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
            id="inbound-provider-path"
            onChange={(event) => onChange(event.target.value)}
            value={providerPath}
          >
            <option value="microsoft-365">Microsoft 365 / Exchange Online journal rule</option>
            <option value="google-workspace">Google Workspace / Gmail dual delivery</option>
          </select>
        </label>
        <Button disabled={disabled} type="submit">
          {busy
            ? "Creating inbound address…"
            : additional
              ? "Add inbound address"
              : "Enable inbound analysis"}
        </Button>
      </form>
    </section>
  );
}

export function SetupGuide({
  setup,
  quality,
  request = defaultFetch,
  onSaveReceivingRoute = null,
  disabled = false,
}) {
  const [selectedChannelId, setSelectedChannelId] = useState(setup.channels[0]?.channelId ?? "");
  const channel =
    setup.channels.find((candidate) => candidate.channelId === selectedChannelId) ??
    setup.channels[0] ??
    null;
  if (channel === null) return null;
  const provider = providerGuidance[channel.providerPath];
  const route = setup.receivingRoutes.find((entry) => entry.channelId === channel.channelId);
  return (
    <div className="grid gap-6">
      {setup.channels.length > 1 ? (
        <label
          className="grid gap-1 text-sm font-medium text-ink"
          htmlFor="inbound-channel-selection"
        >
          <span>Receiving channel</span>
          <select
            disabled={disabled}
            id="inbound-channel-selection"
            onChange={(event) => setSelectedChannelId(event.target.value)}
            value={channel.channelId}
          >
            {setup.channels.map((candidate) => (
              <option key={candidate.channelId} value={candidate.channelId}>
                {candidate.address}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      <section
        aria-label="Inbound routing address"
        className="border-y border-border bg-surface px-6 py-4"
        data-inbound-address={channel.address}
      >
        <h2 className="text-sm font-semibold text-ink">Route copies to this address</h2>
        <p className="mt-2">
          <code className="font-mono text-xs text-ink">{channel.address}</code>
        </p>
        <p className="mt-1 text-sm text-ink-soft">
          Keep this routing capability private. It is not sender authentication.
        </p>
        <p className="mt-1 text-sm text-ink-soft" data-route-quality={channel.channelId}>
          Receiving channel quality:{" "}
          {quality?.channels?.find((item) => item.channelId === channel.channelId)?.status ??
            "unavailable"}
          .{route ? ` Receiving route: ${route.receivingDomain}.` : " No current receiving route."}
        </p>
      </section>
      {onSaveReceivingRoute === null ? null : (
        <ReceivingRouteForm
          key={channel.channelId}
          channel={channel}
          disabled={disabled}
          onSave={onSaveReceivingRoute}
          route={route}
        />
      )}
      <section
        aria-label="Provider setup steps"
        className="border-y border-border bg-surface px-6 py-4"
        data-provider-path={channel.providerPath}
      >
        <h2 className="text-sm font-semibold text-ink">{provider.title}</h2>
        <ol className="mt-2 list-decimal space-y-1 pl-5 text-sm text-ink-soft">
          {provider.steps.map((step) => (
            <li key={step}>{step}</li>
          ))}
        </ol>
      </section>
      <ReceiptVerification verification={channel.receiptVerification} />
      <InboundCaptureWindow request={request} />
    </div>
  );
}

const domainFieldClass = `min-w-0 w-full border border-border bg-surface px-2 py-1 font-mono text-sm text-ink focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2 ${validationControlClass}`;
const receivingRouteFields = [
  "receivingDomain",
  "expectedMailboxDomains",
  "approvedGatewayDomains",
];

function ReceivingRouteForm({ channel, disabled, onSave, route }) {
  const id = useId();
  const [draft, setDraft] = useState(null);
  const validation = useFormValidation();
  const fixedMailboxDomains = channel.providerPath === "microsoft-365";
  const fields = draft ?? {
    receivingDomain: route?.receivingDomain ?? "",
    expectedMailboxDomains:
      route?.expectedMailboxDomains.join("\n") ??
      (fixedMailboxDomains ? "mail.protection.outlook.com" : ""),
    approvedGatewayDomains: route?.approvedGatewayDomains.join("\n") ?? "",
  };

  function edit(field, value) {
    validation.clearField(field);
    setDraft({ ...fields, [field]: value });
  }

  async function save(event) {
    event.preventDefault();
    if (disabled) return;
    validation.clear();
    try {
      const receivingDomain = parseDomain(fields.receivingDomain, { minLabels: 2 });
      if (receivingDomain === null)
        throw routeFieldError("receivingDomain", "Enter a valid receiving domain.");
      await onSave({
        channelId: channel.channelId,
        receivingDomain,
        expectedMailboxDomains: readRouteDomains(
          fields.expectedMailboxDomains,
          "expectedMailboxDomains",
          "mailbox",
          true,
        ),
        approvedGatewayDomains: readRouteDomains(
          fields.approvedGatewayDomains,
          "approvedGatewayDomains",
          "gateway",
        ),
      });
      setDraft(null);
    } catch (error) {
      validation.showError(error, receivingRouteFields, "Receiving route could not be saved.");
    }
  }

  return (
    <form
      aria-labelledby={`${id}-heading`}
      className="grid min-w-0 gap-3 border-y border-border bg-surface px-6 py-4"
      noValidate
      onSubmit={save}
      ref={validation.formRef}
    >
      <h2 className="text-sm font-semibold text-ink" id={`${id}-heading`}>
        Receiving route
      </h2>
      <FormError feedback={validation.feedback} announcement={validation.announcement} />
      <fieldset className="grid min-w-0 gap-3" disabled={disabled}>
        <label className="grid gap-1 text-sm font-medium text-ink">
          Receiving domain
          <input
            {...validation.fieldAttributes("receivingDomain", `${id}-receiving-hint`)}
            className={domainFieldClass}
            onChange={(event) => edit("receivingDomain", event.target.value)}
            required
            value={fields.receivingDomain}
          />
        </label>
        <p className="text-sm text-ink-soft" id={`${id}-receiving-hint`}>
          Use an active monitored domain that receives this mail.
        </p>
        <FieldError {...validation.fieldError("receivingDomain")} />
        <label className="grid gap-1 text-sm font-medium text-ink">
          Expected mailbox domains
          <textarea
            {...validation.fieldAttributes("expectedMailboxDomains", `${id}-mailbox-hint`)}
            className={domainFieldClass}
            onChange={(event) => edit("expectedMailboxDomains", event.target.value)}
            readOnly={fixedMailboxDomains}
            required={!fixedMailboxDomains}
            rows={fixedMailboxDomains ? 1 : 2}
            value={fields.expectedMailboxDomains}
          />
        </label>
        <p className="text-sm text-ink-soft" id={`${id}-mailbox-hint`}>
          {fixedMailboxDomains
            ? "Microsoft 365 uses this fixed mailbox domain."
            : "Enter up to 16 domains, separated by commas or new lines."}
        </p>
        <FieldError {...validation.fieldError("expectedMailboxDomains")} />
        <label className="grid gap-1 text-sm font-medium text-ink">
          Approved gateway domains (optional)
          <textarea
            {...validation.fieldAttributes("approvedGatewayDomains", `${id}-gateway-hint`)}
            className={domainFieldClass}
            onChange={(event) => edit("approvedGatewayDomains", event.target.value)}
            rows={2}
            value={fields.approvedGatewayDomains}
          />
        </label>
        <p className="text-sm text-ink-soft" id={`${id}-gateway-hint`}>
          Enter up to 16 domains, separated by commas or new lines.
        </p>
        <FieldError {...validation.fieldError("approvedGatewayDomains")} />
        <Button className="w-fit" type="submit">
          Save receiving route
        </Button>
      </fieldset>
    </form>
  );
}

function routeFieldError(field, message) {
  return new FormValidationError(message, { [field]: message });
}

function readRouteDomains(value, field, label, required = false) {
  const entries = value
    .split(/[,\r\n]+/u)
    .map((entry) => entry.trim())
    .filter(Boolean);
  const domains = entries.map((entry) => parseDomain(entry, { minLabels: 2 }));
  if (required && domains.length === 0)
    throw routeFieldError(field, `Enter at least one ${label} domain.`);
  if (domains.length > 16 || domains.includes(null) || new Set(domains).size !== domains.length) {
    throw routeFieldError(field, `Enter up to 16 valid, distinct ${label} domains.`);
  }
  return domains;
}

export function ReceiptVerification({ verification }) {
  const observed = verification.state === "receipt-observed";
  return (
    <section
      aria-label="Inbound receipt verification"
      className="border-y border-border bg-surface px-6 py-4"
    >
      <h2 className="text-sm font-semibold text-ink">Receipt verification</h2>
      <StatusWord
        className="mt-2"
        label={observed ? "Receipt observed" : "Receipt unverified"}
        status={observed ? "ok" : "warn"}
      />
      <p className="mt-1 text-sm text-ink-soft" data-receipt-verification={verification.state}>
        {observed
          ? `A receipt was observed at ${formatOperatorTimestamp(verification.receiptObservedAt)}. This does not independently verify copied authentication headers.`
          : "No receipt has been observed yet. Provider configuration is not end-to-end receipt proof."}
      </p>
    </section>
  );
}

const providerGuidance = {
  "microsoft-365": {
    title: "Microsoft 365 / Exchange Online journal rule",
    steps: [
      "In Microsoft Purview, open Solutions, Data lifecycle management, Exchange (legacy), then Journal rules.",
      "Create a rule and set Send journal reports to the generated inbound address.",
      "Choose Global scope so self-spoofed inbound mail is not excluded as internal.",
      "Review the full-copy privacy impact and journal non-delivery handling before enabling the rule.",
      "Send a controlled inbound message and wait for receipt. Do not infer header survival from journal delivery.",
    ],
  },
  "google-workspace": {
    title: "Google Workspace / Gmail dual delivery",
    steps: [
      "Add the reporting route as a non-Gmail host using Add Route, with the generated address as recipient.",
      "In Apps, Google Workspace, Gmail, Routing, create a rule at the smallest suitable scope.",
      "Select Inbound messages only; do not copy internal outbound messages into this receiving channel.",
      "Under Modify message and Also deliver to, choose Advanced, enable Change route, and select the route.",
      "Allow time for configuration to apply, then send a controlled external message and wait for receipt.",
    ],
  },
};

export async function loadInboundSetup(request = defaultFetch, init = {}) {
  const fallbackError = "Inbound setup could not be loaded.";
  const setup = inboundSetupResponse(
    await fetchJson(setupPath, { ...init, request, fallbackError }),
  );
  if (setup === null) throw new Error(fallbackError);
  return setup;
}

function isChannel(value) {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof value.address === "string" &&
    typeof value.channelId === "string" &&
    (value.providerPath === "microsoft-365" || value.providerPath === "google-workspace") &&
    value.receiptVerification !== null &&
    typeof value.receiptVerification === "object" &&
    (value.receiptVerification.state === "unverified" ||
      value.receiptVerification.state === "receipt-observed") &&
    typeof value.receiptVerification.enabledAt === "string" &&
    (value.receiptVerification.receiptObservedAt === null ||
      typeof value.receiptVerification.receiptObservedAt === "string")
  );
}

function isReceivingRoute(value) {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof value.channelId === "string" &&
    typeof value.receivingDomain === "string" &&
    Array.isArray(value.expectedMailboxDomains) &&
    Array.isArray(value.approvedGatewayDomains) &&
    typeof value.updatedAt === "string"
  );
}
