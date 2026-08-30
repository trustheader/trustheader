import { useCallback, useEffect, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { Button, EmptyState, ErrorState, LoadingState, Panel } from "./design-system.jsx";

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
    <section aria-labelledby="relay-heading" data-screen="relay">
      <p className="eyebrow">Authenticated application sending</p>
      <h1 id="relay-heading">Secure relay</h1>
      <p>
        Credentials are scoped to one sending domain, an exact envelope recipient allowlist, and a
        rate limit. A newly issued credential is shown once; save it in the application’s secret
        store before leaving this page.
      </p>
      <p>
        A provider hand-off can remain delivery-uncertain. Never retry an uncertain submission
        unless an authenticated provider lookup proves that exact invocation was not accepted, the
        evidence is recorded, and a separate new send is authorised.
      </p>
      {state.status === "loading" ? <LoadingState label="Loading relay credentials" /> : null}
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
        <EmptyState title="No relay credentials">
          An administrator can issue the first credential.
        </EmptyState>
      ) : null}
      <Panel aria-label="Issue relay credential">
        <h2>Issue credential</h2>
        <form onSubmit={(event) => void issue(event)}>
          <label>
            Sending domain
            <input
              required
              value={form.fromDomain}
              onChange={(event) => setForm({ ...form, fromDomain: event.target.value })}
            />
          </label>
          <label>
            Allowed envelope recipient
            <input
              required
              type="email"
              value={form.envelopeRecipient}
              onChange={(event) => setForm({ ...form, envelopeRecipient: event.target.value })}
            />
          </label>
          <label>
            Sends per minute
            <input
              required
              min="1"
              max="60"
              type="number"
              value={form.rateLimitPerMinute}
              onChange={(event) => setForm({ ...form, rateLimitPerMinute: event.target.value })}
            />
          </label>
          <Button disabled={busy} type="submit">
            {busy ? "Working…" : "Issue credential"}
          </Button>
        </form>
        {issuedCredential === null ? null : (
          <p>
            <code>{issuedCredential}</code>
          </p>
        )}
      </Panel>
      {state.status === "ready" && state.credentials.length > 0 ? (
        <Panel aria-label="Relay credentials">
          <h2>Credentials</h2>
          <ul>
            {state.credentials.map((credential) => (
              <li key={credential.credentialId}>
                <strong>{credential.fromDomain}</strong> — {credential.state};{" "}
                {credential.rateLimitPerMinute} per minute
                <br />
                Allowed envelope recipients:{" "}
                {Array.isArray(credential.envelopeAllowlist)
                  ? credential.envelopeAllowlist
                      .filter((value) => typeof value === "string")
                      .join(", ")
                  : "Unavailable"}
                {credential.state === "active" ? (
                  <div>
                    <Button
                      disabled={busy}
                      intent="secondary"
                      onClick={() => void revoke(credential.credentialId)}
                    >
                      Revoke
                    </Button>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        </Panel>
      ) : null}
      <p aria-live="polite">{message ?? ""}</p>
    </section>
  );
}
