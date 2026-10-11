import { useCallback, useEffect, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { Button, calloutClass, ErrorState, RouteLoadingState } from "./shell-primitives.jsx";

const relayPath = "/api/v1/relay";

export default function RelayPage({ request = defaultFetch }) {
  const [state, setState] = useState({ status: "loading" });
  const [message, setMessage] = useState(null);
  const [issuedCredential, setIssuedCredential] = useState(null);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({
    fromDomain: "",
    envelopeRecipient: "",
    rateLimitPerMinute: "5",
  });
  const refresh = useCallback(async () => {
    setState({ status: "loading" });
    try {
      const response = await request(relayPath, { headers: { accept: "application/json" } });
      const body = await response.json().catch(() => null);
      if (!response.ok || body?.status !== "ok" || !Array.isArray(body.data?.credentials)) {
        throw new Error(body?.error?.message ?? "Relay credentials could not be loaded.");
      }
      setState({ status: "ready", credentials: body.data.credentials });
    } catch (error) {
      setState({
        status: "error",
        message: error instanceof Error ? error.message : "Relay credentials could not be loaded.",
      });
    }
  }, [request]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function revoke(credentialId) {
    if (busy) return;
    setBusy(true);
    setMessage("Revoking credential…");
    try {
      const response = await request(relayPath, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "revoke", credentialId }),
      });
      const body = await response.json().catch(() => null);
      if (!response.ok || body?.status !== "ok") {
        throw new Error(body?.error?.message ?? "Credential could not be revoked.");
      }
      setMessage("Credential revoked.");
      await refresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Credential could not be revoked.");
    } finally {
      setBusy(false);
    }
  }

  async function issue(event) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setMessage("Issuing credential…");
    setIssuedCredential(null);
    try {
      const response = await request(relayPath, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "issue",
          fromDomain: form.fromDomain,
          envelopeAllowlist: [form.envelopeRecipient],
          rateLimitPerMinute: Number(form.rateLimitPerMinute),
        }),
      });
      const body = await response.json().catch(() => null);
      if (!response.ok || body?.status !== "ok" || typeof body.data?.credentialValue !== "string") {
        throw new Error(body?.error?.message ?? "Credential could not be issued.");
      }
      setIssuedCredential(body.data.credentialValue);
      setMessage("Credential issued. It will not be displayed after this page is refreshed.");
      await refresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Credential could not be issued.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      aria-labelledby="relay-heading"
      className="grid min-w-0 gap-6 text-ink"
      data-screen="relay"
      data-v2-list="relay"
    >
      <header className="grid min-w-0 gap-1 border-b border-border pb-5">
        <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
          Authenticated application sending
        </p>
        <h1 className="text-lg font-semibold text-ink" id="relay-heading">
          Secure relay
        </h1>
        <p className="mt-1 text-sm text-ink-soft">
          Credentials are scoped to one sending domain, an exact envelope recipient allowlist, and a
          rate limit. A newly issued credential is shown once; save it in the application’s secret
          store before leaving this page.
        </p>
        <p className="mt-2 text-sm text-ink-soft">
          A provider hand-off can remain delivery-uncertain. Never retry an uncertain submission
          unless an authenticated provider lookup proves that exact invocation was not accepted, the
          evidence is recorded, and a separate new send is authorised.
        </p>
      </header>
      {state.status === "loading" ? <RouteLoadingState label="Loading relay credentials" /> : null}
      {state.status === "error" ? (
        <ErrorState
          title="Relay is unavailable"
          action={
            <Button aria-label="Retry loading relay credentials" onClick={() => void refresh()}>
              Try again
            </Button>
          }
        >
          {state.message}
        </ErrorState>
      ) : null}
      {state.status === "ready" && state.credentials.length === 0 ? (
        <section className={calloutClass()} role="status">
          <h2 className="text-sm font-semibold text-ink">No relay credentials</h2>
          <p className="mt-1 text-sm text-ink-soft">
            An administrator can issue the first credential.
          </p>
        </section>
      ) : null}
      <section
        aria-labelledby="relay-editor-heading"
        className="grid gap-4 border-y border-border bg-surface px-6 py-5"
      >
        <h2 className="text-sm font-semibold text-ink" id="relay-editor-heading">
          Issue credential
        </h2>
        <form onSubmit={(event) => void issue(event)}>
          <div className="grid gap-4 sm:grid-cols-2">
            <label className="grid min-w-0 gap-1 text-xs text-ink-muted">
              Sending domain
              <input
                className={controlClass}
                required
                value={form.fromDomain}
                onChange={(event) => setForm({ ...form, fromDomain: event.target.value })}
              />
            </label>
            <label className="grid min-w-0 gap-1 text-xs text-ink-muted">
              Allowed envelope recipient
              <input
                className={controlClass}
                required
                type="email"
                value={form.envelopeRecipient}
                onChange={(event) => setForm({ ...form, envelopeRecipient: event.target.value })}
              />
            </label>
            <label className="grid min-w-0 gap-1 text-xs text-ink-muted">
              Sends per minute
              <input
                className={controlClass}
                required
                min="1"
                max="60"
                type="number"
                value={form.rateLimitPerMinute}
                onChange={(event) => setForm({ ...form, rateLimitPerMinute: event.target.value })}
              />
            </label>
          </div>
          <Button className="mt-4" disabled={busy} type="submit">
            {busy ? "Working…" : "Issue credential"}
          </Button>
        </form>
        {issuedCredential === null ? null : (
          <section
            className={calloutClass({ tone: "warn", surface: "raised", density: "compact" })}
            role="status"
          >
            <h3 className="text-sm font-semibold text-ink">New credential</h3>
            <p className="mt-1 font-mono text-xs text-ink break-all">{issuedCredential}</p>
          </section>
        )}
      </section>
      {state.status === "ready" && state.credentials.length > 0 ? (
        <section aria-labelledby="relay-credentials-heading" className="grid gap-3">
          <h2 className="text-sm font-semibold text-ink" id="relay-credentials-heading">
            Credentials
          </h2>
          <ul aria-label="Relay credentials" className="grid gap-3">
            {state.credentials.map((credential) => (
              <li
                className="grid gap-2 border-y border-border bg-surface px-6 py-4"
                key={credential.credentialId}
              >
                <p className="font-mono text-sm font-semibold text-ink">{credential.fromDomain}</p>
                <p className="text-sm text-ink-soft">
                  {credential.state}; {credential.rateLimitPerMinute} per minute
                </p>
                <p className="text-sm text-ink-soft">
                  Allowed envelope recipients:{" "}
                  {Array.isArray(credential.envelopeAllowlist)
                    ? credential.envelopeAllowlist
                        .filter((value) => typeof value === "string")
                        .join(", ")
                    : "Unavailable"}
                </p>
                {credential.state === "active" ? (
                  <div>
                    <Button
                      disabled={busy}
                      intent="outline"
                      onClick={() => void revoke(credential.credentialId)}
                    >
                      Revoke
                    </Button>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <p aria-live="polite" className="text-sm text-ink-soft">
        {message ?? ""}
      </p>
    </section>
  );
}

const controlClass =
  "h-7 min-h-0 min-w-0 rounded-sm border border-strong bg-raised px-2 py-0 font-mono text-xs text-ink focus-visible:border-primary focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none";
