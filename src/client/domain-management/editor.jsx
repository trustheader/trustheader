import { modeDetails } from "./model.js";

const controlClass =
  "min-h-0 w-full border border-border bg-raised px-3 py-2 text-sm text-ink focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2";
const actionClass =
  "min-h-0 border border-border bg-raised px-3 py-1.5 text-sm font-medium text-ink hover:bg-hover focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2";
const normalizedExampleDomain = (value) => value.trim().toLowerCase() || "your-domain.example";
export function IngestModeDisclosure({ domain, open, onDismiss }) {
  if (!open) return null;
  const label = normalizedExampleDomain(domain);
  return (
    <section
      id="ingest-mode-explanation"
      className="grid gap-4 border-y border-border py-4"
      aria-labelledby="ingest-mode-explanation-heading"
    >
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 id="ingest-mode-explanation-heading" className="font-medium">
            Where report mail lands
          </h3>
          <p className="text-ink-muted">
            These are address patterns for the entered domain, not DNS changes or an address
            reserved before you add it.
          </p>
        </div>
        <button
          className={actionClass}
          type="button"
          aria-label="Dismiss ingest mode explanation"
          onClick={onDismiss}
        >
          Close
        </button>
      </div>
      <div className="grid gap-4 md:grid-cols-2">
        <section>
          <h4 className="font-medium">Central routing</h4>
          <code>{`r-${label.replaceAll(".", "-")}@reports.trustheader.example`}</code>
          <p className="text-ink-muted">
            Report mail lands at TrustHeader reporting mail. Central routing does not require you to
            operate inbound mail.
          </p>
        </section>
        <section>
          <h4 className="font-medium">Per-domain routing</h4>
          <code>{`reports@${label}`}</code>
          <p className="text-ink-muted">
            Report mail lands in your inbound mail. Per-domain routing requires you to operate
            inbound mail for {label}.
          </p>
        </section>
      </div>
    </section>
  );
}
export function DomainAddForm({
  busy,
  draftDomain,
  ingestMode,
  ingestModeHelpOpen,
  onSubmit,
  onDomainChange,
  onIngestModeChange,
  onHelpToggle,
  onHelpDismiss,
}) {
  return (
    <form
      data-v2-editor="domain-add"
      className="grid min-w-0 gap-5 text-sm text-ink"
      onSubmit={onSubmit}
    >
      <div className="border-b border-border pb-4">
        <h2 className="text-base font-medium">Domain details</h2>
        <p className="text-ink-muted">Choose how reports reach the platform.</p>
      </div>
      <label className="grid gap-1" htmlFor="monitored-domain">
        <span className="font-medium">Monitored domain</span>
        <input
          className={controlClass}
          id="monitored-domain"
          name="monitored-domain"
          autoComplete="off"
          placeholder="your-domain.example"
          value={draftDomain}
          onChange={(event) => onDomainChange(event.target.value)}
          required
        />
      </label>
      <fieldset className="grid gap-3 border-0 p-0">
        <legend className="font-medium">Ingest mode</legend>
        {Object.entries(modeDetails).map(([value, option]) => (
          <label
            className="grid grid-cols-[auto_1fr] gap-x-3 border border-border p-3 has-[:checked]:border-primary has-[:checked]:bg-selected"
            key={value}
          >
            <input
              className="min-h-0"
              type="radio"
              name="ingest-mode"
              value={value}
              checked={ingestMode === value}
              onChange={() => onIngestModeChange(value)}
            />
            <strong>{option.name}</strong>
            <small className="col-start-2 text-ink-muted">{option.detail}</small>
          </label>
        ))}
      </fieldset>
      <button
        className={actionClass}
        type="button"
        aria-expanded={ingestModeHelpOpen}
        aria-controls="ingest-mode-explanation"
        onClick={onHelpToggle}
      >
        Compare where report mail lands
      </button>
      <IngestModeDisclosure
        domain={draftDomain}
        open={ingestModeHelpOpen}
        onDismiss={onHelpDismiss}
      />
      <button className={actionClass} type="submit" disabled={busy}>
        Add domain
      </button>
    </form>
  );
}
