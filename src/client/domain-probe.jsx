import { Timestamp } from "./presentation.jsx";
import { CopyButton } from "./copy-button.jsx";
import { useStatusAnnouncement } from "./status-announcer.jsx";
import { useCallback, useEffect, useRef, useState } from "react";
import { defaultFetch } from "../shared/fetcher.ts";
import { Button, EmptySurface, Region, RouteLoadingState } from "./shell-primitives.jsx";
import { requestData, SurfaceError, useLoad } from "./surface-shared.jsx";

export function domainProbeHref(domain) {
  return `/api/v1/domains/${encodeURIComponent(domain)}/probe`;
}

export default function DomainProbePage({ domain, request = defaultFetch }) {
  const state = useLoad(
    useCallback(
      (signal) =>
        requestData(domainProbeHref(domain), {
          request,
          signal,
          validate: (data) => Array.isArray(data?.results),
          fallbackError: "Probe status could not be loaded.",
        }),
      [domain, request],
    ),
  );
  const [message, setMessage] = useState(null);
  const announce = useStatusAnnouncement();
  useEffect(() => {
    if (message !== null) announce(message);
  }, [announce, message]);
  const [busy, setBusy] = useState(false);
  const [issuedAddress, setIssuedAddress] = useState(null);
  const activeDomain = useRef(domain);
  activeDomain.current = domain;
  useEffect(() => {
    setBusy(false);
    setIssuedAddress(null);
    setMessage(null);
  }, [domain]);

  async function mutate(action) {
    if (busy) return;
    const requestedDomain = domain;
    setBusy(true);
    if (action === "issue") setIssuedAddress(null);
    setMessage(action === "issue" ? "Issuing a probe address…" : "Revoking probe address…");
    try {
      const response = await request(domainProbeHref(domain), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action }),
      });
      const body = await response.json().catch(() => null);
      if (activeDomain.current !== requestedDomain) return;
      if (!response.ok || body?.status !== "ok") {
        throw new Error(body?.error?.message ?? "Probe address could not be updated.");
      }
      if (action === "issue") {
        if (typeof body.data?.address !== "string") {
          throw new Error("Probe address response was invalid.");
        }
        setIssuedAddress(body.data.address);
      }
      setMessage(
        action === "issue"
          ? "Probe address issued. Copy it now; it is not shown again."
          : "Probe address revoked.",
      );
      state.retry();
    } catch (error) {
      if (activeDomain.current !== requestedDomain) return;
      setMessage(error instanceof Error ? error.message : "Probe address could not be updated.");
    } finally {
      if (activeDomain.current === requestedDomain) setBusy(false);
    }
  }

  return (
    <section
      aria-labelledby="probe-heading"
      className="grid min-w-0 gap-6 text-ink"
      data-screen="domain-probe"
      data-v2-list="probe"
    >
      <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
        Inbound authentication verification
      </p>
      <h1 className="text-lg font-semibold text-ink" id="probe-heading">
        Authentication probe for {domain}
      </h1>
      <p className="text-sm text-ink-soft">
        Send a normal message to the one-time probe address from the infrastructure you want to
        check. The probe records only bounded authentication-result headers; it never enters report
        analytics, source intelligence, or the raw archive.
      </p>
      {state.status === "loading" ? (
        <RouteLoadingState label="Loading authentication probe" />
      ) : null}
      {state.status === "error" ? (
        <SurfaceError detail={state.detail} onRetry={state.retry} title="Probe is unavailable" />
      ) : null}
      {state.status === "ready" ? (
        <>
          <Region aria-label="Probe address">
            <h2>Probe address</h2>
            {state.data.address === null ? (
              <p>No active probe address.</p>
            ) : (
              <p>
                Active until <Timestamp value={state.data.address.expiresAt} />.
              </p>
            )}
            <Button disabled={busy} onClick={() => void mutate("issue")}>
              {busy ? "Working…" : "Issue address"}
            </Button>
            {state.data.address === null ? null : (
              <Button disabled={busy} intent="secondary" onClick={() => void mutate("revoke")}>
                Revoke address
              </Button>
            )}
          </Region>
          {issuedAddress === null ? null : (
            <Region aria-label="New probe address">
              <h2>New probe address</h2>
              <p>This address is shown once. Copy it before leaving this page.</p>
              <code>{issuedAddress}</code>
              <CopyButton key={issuedAddress} name="probe address" value={issuedAddress} />
            </Region>
          )}
          {state.data.results.length === 0 ? (
            <EmptySurface title="No probe results">
              Results appear after the message arrives.
            </EmptySurface>
          ) : (
            <Region aria-label="Probe results">
              <h2>Latest results</h2>
              <ul>
                {state.data.results.map((result, resultIndex) => (
                  <li key={`${result.receivedAt ?? "unknown"}-${resultIndex}`}>
                    <strong>
                      <Timestamp value={result.receivedAt} />
                    </strong>
                    <ul>
                      {(Array.isArray(result.explanations) ? result.explanations : []).map(
                        (explanation, explanationIndex) => (
                          <li key={`${String(explanation)}-${explanationIndex}`}>
                            {typeof explanation === "string"
                              ? explanation
                              : "Explanation unavailable."}
                          </li>
                        ),
                      )}
                    </ul>
                  </li>
                ))}
              </ul>
            </Region>
          )}
        </>
      ) : null}
      {message === null ? null : <p>{message}</p>}
    </section>
  );
}
