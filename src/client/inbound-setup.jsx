import { useEffect, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { Button, ErrorState, LoadingState, Panel, StatusPill } from "./design-system.jsx";
import { InboundCopyMechanismGuidance, InboundCoverageDisclosure } from "./inbound-coverage.jsx";

const setupPath = "/api/v1/inbound/setup";

export function inboundSetupResponse(value) {
  const data = value?.status === "ok" ? value.data : null;
  if (
    data === null ||
    typeof data !== "object" ||
    typeof data.enabled !== "boolean" ||
    data.privacy !== "metadata-only-bodies-discarded-before-any-write" ||
    !isChannel(data.channel) ||
    (data.enabled && data.channel === null)
  ) {
    return null;
  }
  return data;
}

export default function InboundSetupPage({ request = defaultFetch }) {
  const [state, setState] = useState({ status: "loading" });
  const [retryToken, setRetryToken] = useState(0);
  const [providerPath, setProviderPath] = useState("microsoft-365");
  const [busy, setBusy] = useState(false);
  const [enableError, setEnableError] = useState(null);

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

  async function enable(event) {
    event.preventDefault();
    setBusy(true);
    setEnableError(null);
    try {
      const setup = await loadInboundSetup(request, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ providerPath }),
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
    <section data-screen="inbound-setup" aria-labelledby="inbound-setup-heading">
      <p className="eyebrow">Inbound analysis</p>
      <h1 id="inbound-setup-heading">Set up inbound copy analysis</h1>
      <PrivacyBoundary />
      <InboundCopyMechanismGuidance />
      <InboundCoverageDisclosure />
      {state.status === "loading" ? <LoadingState label="Loading inbound setup" count={3} /> : null}
      {state.status === "error" ? (
        <ErrorState
          title="Inbound setup could not load"
          action={
            <Button
              aria-label="Retry loading inbound setup"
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
          providerPath={providerPath}
          onChange={setProviderPath}
          onSubmit={enable}
          busy={busy}
          error={enableError}
        />
      ) : null}
      {state.status === "ready" && state.setup.enabled ? <SetupGuide setup={state.setup} /> : null}
    </section>
  );
}

export function PrivacyBoundary() {
  return (
    <Panel
      variant="warning"
      aria-label="Inbound privacy boundary"
      data-inbound-privacy="body-discard"
    >
      <h2>Metadata only. Bodies are discarded.</h2>
      <p>
        The provider sends a full message copy, but this service discards its body before any
        archive, queue, database, analytics, log, triage, or dead-letter write. Subjects and address
        local parts are not retained.
      </p>
    </Panel>
  );
}

function EnableForm({ providerPath, onChange, onSubmit, busy, error }) {
  return (
    <Panel aria-label="Enable inbound analysis">
      <h2>Choose a provider setup path</h2>
      <p>
        Enablement creates a private routing address. It does not prove provider receipt or header
        survival.
      </p>
      <form onSubmit={onSubmit}>
        {error === null ? null : <p role="alert">{error}</p>}
        <label className="field" htmlFor="inbound-provider-path">
          <span>Provider</span>
          <select
            id="inbound-provider-path"
            value={providerPath}
            onChange={(event) => onChange(event.target.value)}
          >
            <option value="microsoft-365">Microsoft 365 / Exchange Online journal rule</option>
            <option value="google-workspace">Google Workspace / Gmail dual delivery</option>
          </select>
        </label>
        <Button type="submit" disabled={busy}>
          {busy ? "Creating inbound address…" : "Enable inbound analysis"}
        </Button>
      </form>
    </Panel>
  );
}

export function SetupGuide({ setup }) {
  const { channel } = setup;
  if (channel === null) return null;
  const provider = providerGuidance[channel.providerPath];
  return (
    <>
      <Panel aria-label="Inbound routing address" data-inbound-address={channel.address}>
        <h2>Route copies to this address</h2>
        <p>
          <code>{channel.address}</code>
        </p>
        <p>Keep this routing capability private. It is not sender authentication.</p>
      </Panel>
      <Panel aria-label="Provider setup steps" data-provider-path={channel.providerPath}>
        <h2>{provider.title}</h2>
        <ol>
          {provider.steps.map((step) => (
            <li key={step}>{step}</li>
          ))}
        </ol>
      </Panel>
      <ReceiptVerification verification={channel.receiptVerification} />
    </>
  );
}

export function ReceiptVerification({ verification }) {
  const observed = verification.state === "receipt-observed";
  return (
    <Panel aria-label="Inbound receipt verification">
      <h2>Receipt verification</h2>
      <StatusPill tone={observed ? "success" : "warn"}>
        {observed ? "Receipt observed" : "Receipt unverified"}
      </StatusPill>
      <p data-receipt-verification={verification.state}>
        {observed
          ? `A receipt was observed at ${verification.receiptObservedAt}. This does not independently verify copied authentication headers.`
          : "No receipt has been observed yet. Provider configuration is not end-to-end receipt proof."}
      </p>
    </Panel>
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
      "Select Inbound messages only; do not copy internal outbound messages into this channel.",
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
    value === null ||
    (typeof value === "object" &&
      typeof value.address === "string" &&
      (value.providerPath === "microsoft-365" || value.providerPath === "google-workspace") &&
      value.receiptVerification !== null &&
      typeof value.receiptVerification === "object" &&
      (value.receiptVerification.state === "unverified" ||
        value.receiptVerification.state === "receipt-observed") &&
      typeof value.receiptVerification.enabledAt === "string" &&
      (value.receiptVerification.receiptObservedAt === null ||
        typeof value.receiptVerification.receiptObservedAt === "string"))
  );
}
