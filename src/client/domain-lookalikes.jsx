import { Button } from "@m7kni/ui";
import { useEffect, useState } from "react";
import { defaultFetch } from "../shared/fetcher.ts";

export default function DomainLookalikes({ domain, request = defaultFetch }) {
  return <Findings key={domain} domain={domain} request={request} />;
}
function Findings({ domain, request }) {
  const [rows, setRows] = useState(null);
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const url = `/api/v1/domains/${encodeURIComponent(domain)}/lookalikes`;
  useEffect(() => {
    let current = true;
    async function load() {
      try {
        const response = await request(url);
        const body = await response.json();
        if (!response.ok || !Array.isArray(body?.data?.findings)) throw new Error();
        if (current) setRows(body.data.findings);
      } catch {
        if (current) setError(true);
      }
    }
    void load();
    return () => {
      current = false;
    };
  }, [url, request]);
  async function dismiss(id) {
    setBusy(true);
    setError(false);
    try {
      const response = await request(
        `/api/v1/domains/${encodeURIComponent(domain)}/lookalikes/${id}/dismiss`,
        { method: "POST" },
      );
      if (!response.ok || (await response.json())?.data?.dismissed !== true) throw new Error();
      setRows((items) => items.filter((item) => item.id !== id));
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="space-y-4">
      <h1>Lookalike certificates</h1>
      <p>
        Review the 100 most recent open findings for {domain}. Dismissing a certificate leaves
        future issuances visible.
      </p>
      {error && <p role="alert">Could not load or update findings. Refresh to retry.</p>}
      {!rows && !error && <p>Loading findings…</p>}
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
            onClick={() => dismiss(row.id)}
            aria-label={"Dismiss certificate for " + row.candidate}
          >
            Dismiss
          </Button>
        </article>
      ))}
    </section>
  );
}
