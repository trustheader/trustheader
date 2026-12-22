import { StatusWord } from "@m7kni/ui";
import { formatOperatorTimestamp } from "./presentation.jsx";
import { useEffect, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import InboundCaptureWindow from "./inbound-capture.jsx";
import {
  InboundCopyMechanismGuidance,
  InboundCoverageDisclosure,
  InboundExtractionLossDisclosure,
  InboundSubnav,
  inboundExtractionLoss,
} from "./inbound-coverage.jsx";
import { Button, calloutClass, ErrorState, RouteLoadingState } from "./shell-primitives.jsx";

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

export default function InboundSetupPage({ request = defaultFetch }) {
  const [state, setState] = useState(
    /** @type {{status:string,setup?:{enabled:boolean,extractionLoss:object},detail?:string}} */ ({
      status: "loading",
    }),
  );
  const [retryToken, setRetryToken] = useState(0);
  const [providerPath, setProviderPath] = useState("microsoft-365");
  const [busy, setBusy] = useState(false);
  const [enableError, setEnableError] = useState(null);
  const [quality, setQuality] = useState(null);

  useEffect(() => {
    let active = true;
    setQuality(null);
    void request("/api/v1/inbound/signals", { headers: { accept: "application/json" } })
      .then(async (response) => (response.ok ? response.json() : null))
      .then((body) => {
        if (active) setQuality(body?.status === "ok" ? (body.data?.quality ?? null) : null);
      })
      .catch(() => {
        if (active) setQuality(null);
      });
    return () => {
      active = false;
    };
  }, [request, retryToken]);

  useEffect(() => {
    let active = true;
    setState({ status: "loading" });
    void loadInboundSetup(request).then(
      (setup) => {
        if (active) setState({ status: "ready", setup });
      },
      (error) =>
        active &&
        setState({
          status: "error",
          detail: error instanceof Error ? error.message : "Inbound setup could not be loaded.",
        }),
    );
    return () => {
      active = false;
    };
  }, [request, retryToken]);

  async function enable(event, createAdditional = false) {
    event.preventDefault();
    setBusy(true);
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
      setState({ status: "ready", setup });
    } catch (error) {
      setEnableError(
        error instanceof Error ? error.message : "Inbound setup could not be enabled.",
      );
    } finally {
      setBusy(false);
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
      </header>
      <InboundSubnav current="setup" />
      <PrivacyBoundary />
      <InboundCopyMechanismGuidance />
      <InboundCoverageDisclosure />
      {state.status === "ready" ? (
        <InboundExtractionLossDisclosure extractionLoss={state.setup.extractionLoss} />
      ) : null}
      {state.status === "loading" ? <RouteLoadingState label="Loading inbound setup" /> : null}
      {state.status === "error" ? (
        <ErrorState
          title="Inbound setup could not load"
          action={
            <Button
              aria-label="Try again to load inbound setup"
              onClick={() => setRetryToken((current) => current + 1)}
            >
              Try again
            </Button>
          }
        >
          {state.detail}
        </ErrorState>
      ) : null}
      {state.status === "ready" && !state.setup.enabled ? (
        <EnableForm
          busy={busy}
          error={enableError}
          onChange={setProviderPath}
          onSubmit={enable}
          providerPath={providerPath}
        />
      ) : null}
      {state.status === "ready" && state.setup.enabled ? (
        <>
          <SetupGuide quality={quality} request={request} setup={state.setup} />
          <EnableForm
            additional
            busy={busy}
            error={enableError}
            onChange={setProviderPath}
            onSubmit={enable}
            providerPath={providerPath}
          />
        </>
      ) : null}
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

function EnableForm({ providerPath, onChange, onSubmit, busy, error, additional = false }) {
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
        <Button disabled={busy} type="submit">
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

export function SetupGuide({ setup, quality, request = defaultFetch }) {
  const [selectedChannelId, setSelectedChannelId] = useState(setup.channels[0]?.channelId ?? "");
  const channel =
    setup.channels.find((candidate) => candidate.channelId === selectedChannelId) ??
    setup.channels[0] ??
    null;
  if (channel === null) return null;
  const provider = providerGuidance[channel.providerPath];
  return (
    <div className="grid gap-6">
      {setup.channels.length > 1 ? (
        <label
          className="grid gap-1 text-sm font-medium text-ink"
          htmlFor="inbound-channel-selection"
        >
          <span>Receiving channel</span>
          <select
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
          .
          {setup.receivingRoutes.find((route) => route.channelId === channel.channelId)
            ?.receivingDomain
            ? ` Receiving route: ${setup.receivingRoutes.find((route) => route.channelId === channel.channelId).receivingDomain}.`
            : " No current receiving route."}
        </p>
      </section>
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
  const headers = new Headers(init.headers);
  if (!headers.has("accept")) headers.set("accept", "application/json");
  const response = await request(setupPath, { ...init, headers });
  const body = await response.json().catch(() => null);
  const setup = inboundSetupResponse(body);
  if (!response.ok || setup === null)
    throw new Error(body?.error?.message ?? "Inbound setup could not be loaded.");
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
