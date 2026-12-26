import { Button } from "@m7kni/ui";
import { useCallback, useRef, useState } from "react";
import { defaultFetch } from "../shared/fetcher.ts";
import { FieldError, RouteLoadingState } from "./shell-primitives.jsx";
import { useStatusAnnouncement } from "./status-announcer.jsx";
import { requestData, SurfaceError, useLoad } from "./surface-shared.jsx";

export default function DomainLookalikes({ domain, request = defaultFetch }) {
  const announce = useStatusAnnouncement();
  const [dismissFailed, setDismissFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const headingRef = useRef(null);
  const state = useLoad(
    useCallback(
      (signal) =>
        requestData(`/api/v1/domains/${encodeURIComponent(domain)}/lookalikes`, {
          request,
          signal,
          validate: (data) => Array.isArray(data?.findings),
          fallbackError: "Lookalike findings could not be loaded.",
        }),
      [domain, request],
    ),
  );
  const rows = state.data?.findings;
  async function dismiss(id, trigger) {
    setBusy(true);
    setDismissFailed(false);
    try {
      const response = await request(
        `/api/v1/domains/${encodeURIComponent(domain)}/lookalikes/${id}/dismiss`,
        { method: "POST" },
      );
      if (!response.ok || (await response.json())?.data?.dismissed !== true) throw new Error();
      const { activeElement, body } = trigger.ownerDocument;
      if (activeElement === trigger || activeElement === body) headingRef.current?.focus();
      state.setData({ ...state.data, findings: rows.filter((item) => item.id !== id) });
      announce("Lookalike certificate dismissed.");
    } catch {
      setDismissFailed(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="space-y-4">
      <h1 ref={headingRef} tabIndex={-1}>
        Lookalike certificates
      </h1>
      <p>
        Review the 100 most recent open findings for {domain}. Dismissing a certificate leaves
        future issuances visible.
      </p>
      {dismissFailed && (
        <FieldError>The finding could not be dismissed. Choose Dismiss to try again.</FieldError>
      )}
      {state.status === "loading" && <RouteLoadingState label="Loading lookalike findings" />}
      {state.status === "error" && (
        <SurfaceError
          detail={state.detail}
          onRetry={state.retry}
          title="Lookalike findings are unavailable"
        />
      )}
      {rows?.length === 0 && <p>No open findings.</p>}
      {rows?.map((row) => (
        <article key={row.id} className="space-y-2 rounded-lg border p-4">
          <h2>{row.candidate}</h2>
          <p>
            {row.techniques} · {row.source} · Observed {row.observed_at} · Expires {row.expires_at}
          </p>
          <p>
            {["mx", "a", "spf", "dmarc"]
              .map(
                (key) =>
                  key.toUpperCase() +
                  " " +
                  (row[key] === 1 ? "present" : row[key] === 0 ? "absent" : "unknown"),
              )
              .join(" · ")}
          </p>
          <Button
            disabled={busy}
            onClick={(event) => dismiss(row.id, event.currentTarget)}
            aria-label={"Dismiss certificate for " + row.candidate}
          >
            Dismiss
          </Button>
        </article>
      ))}
    </section>
  );
}
