import { EmptyState, Panel } from "./design-system.jsx";

export default function DomainHostedSpfPage({ domain }) {
  return (
    <section aria-label="Hosted SPF" data-screen="domain-hosted-spf">
      <Panel>
        <h2>Hosted SPF</h2>
        <p>
          Hosted SPF adds one tail include to a customer-controlled record. It does not flatten or
          replace the customer policy: their terms and final <code>all</code> mechanism remain in
          place, while the hosted target contains only packed IP ranges and <code>-all</code>.
        </p>
        <p>
          A change remains pending until the exact hosted TXT value is read back from the
          authoritative service and an independent recursive resolver. If verification is stale or
          fails, the last known-good record remains active and no customer-zone record is changed.
        </p>
        <EmptyState title="Hosted SPF is not configured">
          No hosted target is active for {domain ?? "this domain"}.
        </EmptyState>
      </Panel>
    </section>
  );
}
