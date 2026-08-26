import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { Button, EmptyState, ErrorState, LoadingState, Panel } from "./design-system.jsx";

export function domainProbeHref(domain) {
  return `/api/v1/domains/${encodeURIComponent(domain)}/probe`;
}

export function createDomainProbeRequestCoordinator(request) {
  let generation = 0;
  return {
    invalidate() {
      generation += 1;
    },
    async load(domain) {
      const currentGeneration = ++generation;
      try {
        const response = await request(domainProbeHref(domain), {
          headers: { accept: "application/json" },
        });
        const body = await response.json().catch(() => null);
        if (!response.ok || body?.status !== "ok" || !Array.isArray(body.data?.results)) {
          throw new Error(body?.error?.message ?? "Probe status could not be loaded.");
        }
        return currentGeneration === generation
          ? { current: true, data: body.data }
          : { current: false };
      } catch (error) {
        return currentGeneration === generation
          ? {
              current: true,
              error: error instanceof Error ? error.message : "Probe status could not be loaded.",
            }
          : { current: false };
      }
    },
  };
}

export default function DomainProbePage({ domain, request = defaultFetch }) {
  const [state, setState] = useState({ status: "loading" });
  const [message, setMessage] = useState(null);
  const [busy, setBusy] = useState(false);
  const [issuedAddress, setIssuedAddress] = useState(null);
  const activeDomain = useRef(domain);
  activeDomain.current = domain;
  const coordinator = useMemo(() => createDomainProbeRequestCoordinator(request), [request]);
  const refresh = useCallback(async () => {
    setState({ status: "loading" });
    const result = await coordinator.load(domain);
    if (!result.current) return;
    setState(
      result.error === undefined
        ? { status: "ready", data: result.data }
        : { status: "error", message: result.error },
    );
  }, [coordinator, domain]);
  useEffect(() => {
    void refresh();
    return () => coordinator.invalidate();
  }, [coordinator, refresh]);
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
      await refresh();
    } catch (error) {
      if (activeDomain.current !== requestedDomain) return;
      setMessage(error instanceof Error ? error.message : "Probe address could not be updated.");
    } finally {
      if (activeDomain.current === requestedDomain) setBusy(false);
    }
  }

  return (
    <section aria-labelledby="probe-heading" data-screen="domain-probe">
      <p className="eyebrow">Inbound authentication verification</p>
      <h1 id="probe-heading">Authentication probe for {domain}</h1>
      <p>
        Send a normal message to the one-time probe address from the infrastructure you want to
        check. The probe records only bounded authentication-result headers; it never enters report
        analytics, source intelligence, or the raw archive.
      </p>
      {state.status === "loading" ? <LoadingState label="Loading authentication probe" /> : null}
      {state.status === "error" ? (
        <ErrorState title="Probe is unavailable">{state.message}</ErrorState>
      ) : null}
      {state.status === "ready" ? (
        <>
          <Panel aria-label="Probe address">
            <h2>Probe address</h2>
            {state.data.address === null ? (
              <p>No active probe address.</p>
            ) : (
              <p>Active until {state.data.address.expiresAt}.</p>
            )}
            <Button disabled={busy} onClick={() => void mutate("issue")}>
              {busy ? "Working…" : "Issue address"}
            </Button>
            {state.data.address === null ? null : (
              <Button disabled={busy} intent="secondary" onClick={() => void mutate("revoke")}>
                Revoke address
              </Button>
            )}
          </Panel>
          {issuedAddress === null ? null : (
            <Panel aria-label="New probe address">
              <h2>New probe address</h2>
              <p>This address is shown once. Copy it before leaving this page.</p>
              <code>{issuedAddress}</code>
            </Panel>
          )}
          {state.data.results.length === 0 ? (
            <EmptyState title="No probe results">
              Results appear after the message arrives.
            </EmptyState>
          ) : (
            <Panel aria-label="Probe results">
              <h2>Latest results</h2>
              <ul>
                {state.data.results.map((result, resultIndex) => (
                  <li key={`${result.receivedAt ?? "unknown"}-${resultIndex}`}>
                    <strong>{result.receivedAt}</strong>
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
            </Panel>
          )}
        </>
      ) : null}
      {message === null ? null : <p aria-live="polite">{message}</p>}
    </section>
  );
}
