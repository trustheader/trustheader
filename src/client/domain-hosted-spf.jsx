import { InfoIcon } from "@phosphor-icons/react";

export default function DomainHostedSpfPage({ domain }) {
  return (
    <section
      aria-labelledby="hosted-spf-heading"
      className="grid min-w-0 gap-6 text-ink"
      data-screen="domain-hosted-spf"
      data-v2-list="hosted-spf"
    >
      <header className="grid min-w-0 gap-1 border-b border-border pb-5">
        <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
          Hosted policy
        </p>
        <h1 className="text-lg font-semibold text-ink" id="hosted-spf-heading">
          Hosted SPF
        </h1>
        <p className="mt-1 text-sm text-ink-soft">
          Hosted SPF adds one tail include to a customer-controlled record. It does not flatten or
          replace the customer policy: their terms and final <code>all</code> mechanism remain in
          place, while the hosted target contains only packed IP ranges and <code>-all</code>.
        </p>
      </header>
      <section className="border-y border-border bg-surface px-6 py-4">
        <p className="text-sm text-ink-soft">
          A change remains pending until the exact hosted TXT value is read back from the
          authoritative service and an independent recursive resolver. If verification is stale or
          fails, the last known-good record remains active and no customer-zone record is changed.
        </p>
      </section>
      <section className="flex gap-3 border-l-2 border-strong bg-surface px-6 py-4" role="status">
        <InfoIcon aria-hidden="true" className="mt-0.5 size-4 text-ink-muted" />
        <div>
          <h2 className="text-sm font-semibold text-ink">Hosted SPF is not configured</h2>
          <p className="mt-1 text-sm text-ink-soft">
            No hosted target is active for {domain?.trim() || "this domain"}.
          </p>
        </div>
      </section>
    </section>
  );
}
