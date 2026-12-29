import { buttonVariants, StatusWord } from "@m7kni/ui";
import { useEffect } from "react";
import { domainSectionHref } from "../domain-sections.js";
import { FieldError, FormError, validationControlClass } from "../form-validation.jsx";
import { useStatusAnnouncement } from "../status-announcer.jsx";
import { modeDetails } from "./model.js";

const controlClass =
  "min-h-9 w-full rounded-md border border-strong bg-raised px-3 py-2 text-md text-ink focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2";
const actionClass = buttonVariants({ variant: "outline" });
const rowLinkClass =
  "min-h-0 border-0 bg-transparent p-0 text-sm font-medium text-ink underline decoration-border hover:decoration-ink focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2";
const normalizedExampleDomain = (value) => value.trim().toLowerCase() || "your-domain.example";
const domainHelpId = "monitored-domain-help";
const domainsHelpId = "monitored-domains-help";

const MAX_BATCH_DOMAINS = 25;

export function domainInputWithoutUrl(value) {
  const trimmed = value.trim();
  // Strip only what can unambiguously be a web address around a DNS name.
  // Keep userinfo, ports and other schemes for the API to reject as before.
  const match = /^(?:https?:\/\/)?([a-z0-9.-]+)(?:[/?#].*)?$/iu.exec(trimmed);
  return match?.[1] ?? trimmed;
}

export function parseBatchDomains(rawValue, maxDomains = MAX_BATCH_DOMAINS) {
  const tokens = String(rawValue ?? "")
    .split(/[\r\n,]+/u)
    .map((part) => part.trim())
    .filter(Boolean);
  const seen = new Set();
  const entries = [];
  for (const raw of tokens) {
    const domain = domainInputWithoutUrl(raw);
    const normalized = domain.toLowerCase().replace(/\.$/u, "");
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    entries.push({ raw, domain, normalized });
  }
  if (entries.length === 0) {
    return { entries, error: "Enter at least one domain to add." };
  }
  if (entries.length > maxDomains) {
    return { entries, error: `Enter at most ${maxDomains} domains at a time.` };
  }
  return { entries, error: "" };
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
          aria-label="Close ingest mode explanation"
          onClick={onDismiss}
        >
          Close
        </button>
      </div>
      <div className="grid gap-4 md:grid-cols-2">
        <section>
          <h4 className="font-medium">Central routing</h4>
          <code>{`r-${label.replaceAll(".", "-")}@your-reporting-domain`}</code>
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
export function DomainAddOutcomes({
  outcomes = [],
  busy = false,
  headingRef = undefined,
  onClear = () => {},
}) {
  if (!Array.isArray(outcomes) || outcomes.length === 0) return null;
  const addedCount = outcomes.filter((item) => item.status === "added").length;
  const failedCount = outcomes.length - addedCount;
  return (
    <section
      data-v2-section="domain-add-outcomes"
      aria-labelledby="domain-add-outcomes-heading"
      className="mt-6 grid max-w-2xl gap-3 border-t border-border pt-5 text-md text-ink"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2
            id="domain-add-outcomes-heading"
            ref={headingRef}
            tabIndex={-1}
            className="text-base font-medium focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
          >
            Domain outcomes
          </h2>
          <p className="text-sm text-ink-muted">
            {addedCount} added{failedCount > 0 ? `, ${failedCount} not added` : ""}
          </p>
        </div>
        <button className={actionClass} type="button" disabled={busy} onClick={onClear}>
          Clear summary
        </button>
      </div>
      <ul className="grid divide-y divide-border border-y border-border">
        {outcomes.map((outcome) => (
          <li
            key={outcome.domain}
            className="flex flex-wrap items-start justify-between gap-3 py-3"
          >
            <div className="grid min-w-0 gap-1">
              <div className="flex flex-wrap items-center gap-2">
                <StatusWord
                  status={outcome.status === "added" ? "ok" : "fail"}
                  label={outcome.status === "added" ? "Added" : "Not added"}
                />
                <span className="font-medium break-all text-ink">{outcome.domain}</span>
              </div>
              <p className="text-sm text-ink-muted">{outcome.detail}</p>
            </div>
            {outcome.status === "added" ? (
              <div className="flex flex-wrap gap-3">
                <a
                  className={rowLinkClass}
                  href={domainSectionHref(outcome.domain)}
                  aria-label={`Open records for ${outcome.domain}`}
                >
                  Open records
                </a>
                <a
                  className={rowLinkClass}
                  href={domainSectionHref(outcome.domain, "journey")}
                  aria-label={`Open setup journey for ${outcome.domain}`}
                >
                  Open setup journey
                </a>
              </div>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}
export function DomainAddForm({
  busy = false,
  addMode = "single",
  onAddModeChange = (_mode) => {},
  draftDomain = "",
  draftDomains = "",
  ingestMode = "central",
  ingestModeHelpOpen = false,
  domainInputRef = undefined,
  domainsInputRef = undefined,
  batchProgress = null,
  onSubmit,
  onAddAnother = () => {},
  onDomainChange,
  onDomainsChange = (_value) => {},
  onIngestModeChange,
  onHelpToggle,
  onHelpDismiss,
  validation,
}) {
  const announce = useStatusAnnouncement();
  const position = batchProgress && Math.min(batchProgress.completed + 1, batchProgress.total);
  const progress =
    batchProgress &&
    `Adding ${batchProgress.currentDomain} (${position} of ${batchProgress.total})…`;
  useEffect(() => {
    if (progress) announce(progress);
  }, [announce, progress]);
  const disclosureDomain =
    addMode === "single" ? draftDomain : (parseBatchDomains(draftDomains).entries[0]?.domain ?? "");
  return (
    <form
      data-v2-editor="domain-add"
      aria-labelledby="domain-add-heading"
      className="grid min-w-0 max-w-2xl gap-5 pt-4 text-md text-ink"
      ref={validation.formRef}
      onSubmit={onSubmit}
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-4">
        <h2 className="text-base font-medium" id="domain-add-heading">
          Domain details
        </h2>
        <div className="flex flex-wrap gap-2" role="group" aria-label="Add mode">
          <button
            className={buttonVariants({
              variant: addMode === "single" ? "default" : "outline",
              size: "sm",
            })}
            type="button"
            aria-pressed={addMode === "single"}
            disabled={busy}
            onClick={() => onAddModeChange("single")}
          >
            One domain
          </button>
          <button
            className={buttonVariants({
              variant: addMode === "multiple" ? "default" : "outline",
              size: "sm",
            })}
            type="button"
            aria-pressed={addMode === "multiple"}
            disabled={busy}
            onClick={() => onAddModeChange("multiple")}
          >
            Multiple domains
          </button>
        </div>
      </div>
      {addMode === "single" ? (
        <div className="grid min-w-0 gap-1">
          <label className="font-medium" htmlFor="monitored-domain">
            Monitored domain
          </label>
          <input
            {...validation.fieldAttributes("domain", domainHelpId)}
            ref={domainInputRef}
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
      ) : (
        <div className="grid min-w-0 gap-1">
          <label className="font-medium" htmlFor="monitored-domains">
            Monitored domains
          </label>
          <textarea
            {...validation.fieldAttributes("domains", domainsHelpId)}
            ref={domainsInputRef}
            className={`${controlClass} ${validationControlClass} min-h-32 font-mono text-sm`}
            id="monitored-domains"
            name="monitored-domains"
            rows={5}
            placeholder={"one.example.invalid\ntwo.example.invalid"}
            value={draftDomains}
            onChange={(event) => onDomainsChange(event.target.value)}
            readOnly={busy}
            required
          />
          <p id={domainsHelpId} className="text-xs text-ink-muted">
            Enter up to {MAX_BATCH_DOMAINS} domains, separated by new lines or commas. If you paste
            a web address, only the domain is kept.
          </p>
          <FieldError {...validation.fieldError("domains")} />
        </div>
      )}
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
        domain={disclosureDomain}
        open={ingestModeHelpOpen}
        onDismiss={onHelpDismiss}
      />
      {addMode === "single" ? (
        <div className="flex flex-wrap gap-2">
          <button className={buttonVariants()} type="submit" disabled={busy}>
            Add domain
          </button>
          <button className={actionClass} type="button" disabled={busy} onClick={onAddAnother}>
            Add and add another
          </button>
        </div>
      ) : (
        <div className="grid justify-items-start gap-2">
          <button className={buttonVariants()} type="submit" disabled={busy}>
            {batchProgress ? `Adding ${position} of ${batchProgress.total}…` : "Add domains"}
          </button>
          {progress ? <p className="text-sm text-ink-muted">{progress}</p> : null}
        </div>
      )}
      <FormError feedback={validation.feedback} announcement={validation.announcement} />
    </form>
  );
}
