import { Timestamp } from "./presentation.jsx";
import { CopyButton } from "./copy-button.jsx";
import { Button, Skeleton } from "@m7kni/ui";
import { CircleNotchIcon, InfoIcon, WarningIcon } from "@phosphor-icons/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { defaultFetch } from "../shared/fetcher.ts";
import { calloutClass } from "./shell-primitives.jsx";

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
  const [state, setState] = useState(
    /** @type {{status:string,message?:string,data?:{address:{expiresAt:string},results:{receivedAt:string,explanations:string[]}[]}}} */ ({
      status: "loading",
    }),
  );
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
      {state.status === "loading" ? <V2LoadingState label="Loading authentication probe" /> : null}
      {state.status === "error" ? (
        <V2ErrorState onRetry={() => void refresh()} title="Probe is unavailable">
          {state.message}
        </V2ErrorState>
      ) : null}
      {state.status === "ready" ? (
        <>
          <V2Region aria-label="Probe address">
            <h2>Probe address</h2>
            {state.data.address === null ? (
              <p>No active probe address.</p>
            ) : (
              <p>
                Active until <Timestamp value={state.data.address.expiresAt} />.
              </p>
            )}
            <V2Button disabled={busy} onClick={() => void mutate("issue")}>
              {busy ? "Working…" : "Issue address"}
            </V2Button>
            {state.data.address === null ? null : (
              <V2Button disabled={busy} intent="secondary" onClick={() => void mutate("revoke")}>
                Revoke address
              </V2Button>
            )}
          </V2Region>
          {issuedAddress === null ? null : (
            <V2Region aria-label="New probe address">
              <h2>New probe address</h2>
              <p>This address is shown once. Copy it before leaving this page.</p>
              <code>{issuedAddress}</code>
              <CopyButton key={issuedAddress} label="Copy probe address" value={issuedAddress} />
            </V2Region>
          )}
          {state.data.results.length === 0 ? (
            <V2EmptyState title="No probe results">
              Results appear after the message arrives.
            </V2EmptyState>
          ) : (
            <V2Region aria-label="Probe results">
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
            </V2Region>
          )}
        </>
      ) : null}
      {message === null ? null : <p aria-live="polite">{message}</p>}
    </section>
  );
}

function V2Region({ children, ...props }) {
  return (
    <section className="border-y border-border bg-surface px-6 py-4" {...props}>
      {children}
    </section>
  );
}
function V2Button({ intent = "primary", children, ...props }) {
  const tone =
    intent === "secondary"
      ? "border border-strong bg-raised text-ink hover:bg-hover"
      : "bg-primary text-primary-foreground hover:bg-primary/80";
  return (
    <button
      className={
        "mr-2 mt-3 inline-flex h-7 min-h-0 items-center rounded-sm px-3 text-sm font-medium focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2 " +
        tone
      }
      type="button"
      {...props}
    >
      {children}
    </button>
  );
}
function V2LoadingState({ label }) {
  return (
    <section className="grid gap-3 border-y border-border bg-surface px-6 py-4" role="status">
      <Skeleton aria-label={label} className="h-24 w-full" role="status" />
      <span className="flex items-center gap-2 text-sm text-ink-soft">
        <CircleNotchIcon aria-hidden="true" className="size-4 animate-spin" />
        {label}
      </span>
    </section>
  );
}
function V2ErrorState({ title, children, onRetry }) {
  return (
    <section className={calloutClass({ tone: "fail", className: "flex gap-3" })} role="alert">
      <WarningIcon aria-hidden="true" className="mt-0.5 size-4 text-fail" />
      <div>
        <h2 className="text-sm font-semibold text-ink">{title}</h2>
        <div className="mt-1 text-sm text-ink-soft">{children}</div>
        {typeof onRetry === "function" ? (
          <Button aria-label="Try again to load this view" className="mt-3 w-fit" onClick={onRetry}>
            Try again
          </Button>
        ) : null}
      </div>
    </section>
  );
}
function V2EmptyState({ title, children }) {
  return (
    <section className={calloutClass({ className: "flex gap-3" })} role="status">
      <InfoIcon aria-hidden="true" className="mt-0.5 size-4 text-ink-muted" />
      <div>
        <h2 className="text-sm font-semibold text-ink">{title}</h2>
        <div className="mt-1 text-sm text-ink-soft">{children}</div>
      </div>
    </section>
  );
}
