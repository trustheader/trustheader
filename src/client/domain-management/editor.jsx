import { buttonVariants } from "@m7kni/ui";
import { FieldError, FormError, validationControlClass } from "../form-validation.jsx";
import { modeDetails } from "./model.js";

const controlClass =
  "min-h-9 w-full rounded-md border border-strong bg-raised px-3 py-2 text-md text-ink focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2";
const actionClass = buttonVariants({ variant: "outline" });
const normalizedExampleDomain = (value) => value.trim().toLowerCase() || "your-domain.example";
const domainHelpId = "monitored-domain-help";

export function domainInputWithoutUrl(value) {
  const trimmed = value.trim();
  // Strip only what can unambiguously be a web address around a DNS name.
  // Keep userinfo, ports and other schemes for the API to reject as before.
  const match = /^(?:https?:\/\/)?([a-z0-9.-]+)(?:[/?#].*)?$/iu.exec(trimmed);
  return match?.[1] ?? trimmed;
}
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
  validation,
}) {
  return (
    <form
      data-v2-editor="domain-add"
      aria-labelledby="domain-add-heading"
      className="grid min-w-0 max-w-2xl gap-5 pt-4 text-md text-ink"
      ref={validation.formRef}
      onSubmit={onSubmit}
    >
      <h2 className="border-b border-border pb-4 text-base font-medium" id="domain-add-heading">
        Domain details
      </h2>
      <div className="grid min-w-0 gap-1">
        <label className="font-medium" htmlFor="monitored-domain">
          Monitored domain
        </label>
        <input
          {...validation.fieldAttributes("domain", domainHelpId)}
          className={`${controlClass} ${validationControlClass}`}
          id="monitored-domain"
          name="monitored-domain"
          autoComplete="off"
          placeholder="your-domain.example"
          value={draftDomain}
          onChange={(event) => onDomainChange(event.target.value)}
          onBlur={(event) => {
            const value = event.target.value;
            const domain = domainInputWithoutUrl(value);
            if (domain !== value) onDomainChange(domain);
          }}
          readOnly={busy}
          required
        />
        <p id={domainHelpId} className="text-xs text-ink-muted">
          If you paste a web address, only the domain is kept.
        </p>
        <FieldError {...validation.fieldError("domain")} />
      </div>
      <fieldset className="grid gap-3 border-0 p-0" disabled={busy}>
        <legend className="font-medium">Ingest mode</legend>
        {Object.entries(modeDetails).map(([value, option]) => (
          <label
            className="grid grid-cols-[auto_1fr] gap-x-3 rounded-md border border-border p-3 has-[:checked]:border-primary has-[:checked]:bg-selected"
            key={value}
          >
            <input
              {...validation.fieldAttributes("ingestMode")}
              className={`min-h-0 ${validationControlClass}`}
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
        <FieldError {...validation.fieldError("ingestMode")} />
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
      <button
        className={buttonVariants({ className: "justify-self-start" })}
        type="submit"
        disabled={busy}
      >
        Add domain
      </button>
      <FormError feedback={validation.feedback} announcement={validation.announcement} />
    </form>
  );
}
