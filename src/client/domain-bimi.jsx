import { useCallback, useEffect, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { EmptyState, Panel } from "./design-system.jsx";

export function domainHostedBimiHref(domain) {
  return `/api/v1/domains/${encodeURIComponent(domain)}/hosted-bimi`;
}

export default function DomainBimiPage({ domain, request = defaultFetch }) {
  const [state, setState] = useState({ status: "loading" });
  const refresh = useCallback(async () => {
    const normalized = domain?.trim().toLowerCase() ?? "";
    if (normalized === "") {
      setState({ status: "error", message: "The monitored domain is invalid." });
      return;
    }
    setState({ status: "loading" });
    try {
      const response = await request(domainHostedBimiHref(normalized), {
        headers: { accept: "application/json" },
      });
      const body = await response.json().catch(() => null);
      if (!response.ok || body?.status !== "ok" || !validHostedBimi(body.data)) {
        throw new Error(body?.error?.message ?? "Hosted BIMI could not be loaded.");
      }
      setState({ status: "ready", data: body.data });
    } catch (error) {
      setState({
        status: "error",
        message: error instanceof Error ? error.message : "Hosted BIMI could not be loaded.",
      });
    }
  }, [domain, request]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  return (
    <section aria-label="Hosted BIMI" data-screen="domain-bimi">
      <p className="eyebrow">Hosted brand indicator</p>
      <h1>Hosted BIMI for {domain}</h1>
      <p>
        Upload SVG Tiny P/S and a mark certificate. The logo profile and the certificate’s PEM
        structure, validity window, chain linkage, and leaf DNS name are checked before storage.
        Certificate authority trust is not established because this runtime has no receiver trust
        store.
      </p>
      {state.status === "loading" ? <p aria-live="polite">Loading hosted BIMI…</p> : null}
      {state.status === "error" ? <p role="alert">{state.message}</p> : null}
      {state.status === "ready" ? (
        <HostedBimiAssets data={state.data} request={request} refresh={refresh} />
      ) : null}
    </section>
  );
}

function HostedBimiAssets({ data, request, refresh }) {
  const [message, setMessage] = useState(null);
  const upload = async (event, kind) => {
    const input = event.currentTarget;
    const file = input.files?.[0];
    if (file === undefined) return;
    input.value = "";
    setMessage(`Uploading ${kind}…`);
    try {
      const uploadPath =
        kind === "logo"
          ? `${domainHostedBimiHref(data.domain)}/logo`
          : `${domainHostedBimiHref(data.domain)}/certificate`;
      const response = await request(uploadPath, {
        method: "PUT",
        headers: {
          "content-type": kind === "logo" ? "image/svg+xml" : "application/pem-certificate-chain",
        },
        body: file,
      });
      const body = await response.json().catch(() => null);
      if (!response.ok || body?.status !== "ok") {
        throw new Error(body?.error?.message ?? "Asset upload was rejected.");
      }
      setMessage(`${kind === "logo" ? "Logo" : "Certificate"} uploaded and validated.`);
      await refresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Asset upload was rejected.");
    }
  };
  return (
    <div>
      <Panel aria-label="Hosted BIMI assets">
        <h2>Assets</h2>
        <label>
          SVG Tiny P/S logo{" "}
          <input
            type="file"
            accept="image/svg+xml"
            onChange={(event) => void upload(event, "logo")}
          />
        </label>
        <p>{data.logoUploaded ? "Validated logo stored." : "No validated logo stored."}</p>
        <label>
          Mark certificate chain{" "}
          <input
            type="file"
            accept="application/pem-certificate-chain,.pem"
            onChange={(event) => void upload(event, "certificate")}
          />
        </label>
        <p>
          {data.certificateUploaded
            ? "Validated certificate stored."
            : "No validated certificate stored."}
        </p>
        {message === null ? null : <p aria-live="polite">{message}</p>}
      </Panel>
      <Panel aria-label="Generated BIMI DNS record">
        <h2>Generated BIMI DNS record</h2>
        {data.record === null ? (
          <EmptyState title="Record not ready">
            <p>Upload both validated assets before a record can be generated.</p>
          </EmptyState>
        ) : (
          <>
            <code>{data.record}</code>
            <p>{data.publishing}</p>
          </>
        )}
      </Panel>
    </div>
  );
}

function validHostedBimi(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof value.domain === "string" &&
    typeof value.logoUploaded === "boolean" &&
    typeof value.certificateUploaded === "boolean" &&
    typeof value.ready === "boolean" &&
    (typeof value.record === "string" || value.record === null) &&
    typeof value.publishing === "string"
  );
}
