import { StatusWord } from "@m7kni/ui";
import { useEffect, useId, useMemo, useState } from "react";

import { CopyButton } from "./copy-button.jsx";
import {
  buildDmarcPreview,
  createInitialDmarcDraft,
  dmarcDraftsEqual,
  toggleFailureOption,
  toggleLegacySamplingRemoval,
} from "./dmarc-editor-model.ts";
import { Button, FieldError, calloutClass } from "./shell-primitives.jsx";

const controlClass =
  "min-h-9 w-full rounded-md border border-strong bg-raised px-3 py-2 text-md text-ink focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2";

/** @type {readonly {value: import("./dmarc-editor-model.ts").DmarcFailureOption, label: string}[]} */
const FAILURE_OPTIONS = [
  { value: "0", label: "0 (all mechanisms fail)" },
  { value: "1", label: "1 (any mechanism fails)" },
  { value: "d", label: "d (DKIM fails)" },
  { value: "s", label: "s (SPF fails)" },
];

export function DmarcRecordEditor({
  domain,
  observedRecord = null,
  multipleObserved = false,
  suggestedReportAddress = undefined,
  headingLevel = "h2",
  className = "grid min-w-0 gap-4 rounded-xl border border-border bg-surface p-5",
}) {
  const baseId = useId();
  const headingId = `${baseId}-heading`;
  const Heading = headingLevel === "h3" ? "h3" : "h2";

  const initial = useMemo(() => createInitialDmarcDraft(observedRecord), [observedRecord]);
  const [draft, setDraft] = useState(initial.draft);

  useEffect(() => {
    setDraft(initial.draft);
  }, [domain, initial]);

  const preview = useMemo(() => buildDmarcPreview(draft), [draft]);
  const previewErrorId = `${baseId}-preview-error`;
  const invalidField = preview.valid === false ? preview.errorField : undefined;
  const ruaHintId = `${baseId}-rua-hint`;
  const rufHintId = `${baseId}-ruf-hint`;
  const failureOptionsHintId = `${baseId}-fo-hint`;
  const dirty = !dmarcDraftsEqual(draft, initial.draft);
  const legacySamplingRemoved = draft.pct === undefined;
  const actionableObservedWarnings = initial.observedWarnings.filter(
    (warning) => warning !== "The record uses only tags common to both DMARC generations.",
  );

  function updateField(field, value) {
    setDraft((current) => ({ ...current, [field]: value }));
  }

  return (
    <section aria-labelledby={headingId} className={className} data-dmarc-editor="">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="grid min-w-0 gap-1">
          <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
            DMARC record builder
          </p>
          <Heading id={headingId} className="text-base font-semibold">
            Guided DMARC record editor
          </Heading>
          <p className="text-sm text-ink-soft">
            Draft a DMARC TXT record for{" "}
            <code className="[overflow-wrap:anywhere]">_dmarc.{domain}</code>
            {initial.hasObservedRecord
              ? " starting from the observed record."
              : ". No observed DMARC record was loaded, so this draft starts from monitoring."}
          </p>
        </div>
        <StatusWord status="info" label="Preview only, not published" />
      </div>

      {multipleObserved ? (
        <div className={calloutClass({ tone: "warn", density: "compact" })} role="status">
          <p className="text-sm text-ink-soft">
            More than one DMARC record was observed for <code>_dmarc.{domain}</code>. This draft
            starts from the first observed record so you can consolidate them into one record.
          </p>
        </div>
      ) : null}

      {initial.observedErrors.length > 0 ? (
        <div className={calloutClass({ tone: "warn", density: "compact" })} role="status">
          <p className="text-sm font-medium text-ink">
            The observed DMARC record has syntax errors:
          </p>
          <ul className="mt-1 list-disc ps-5 text-sm text-ink-soft">
            {initial.observedErrors.map((error) => (
              <li key={error}>{error}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {actionableObservedWarnings.length > 0 ? (
        <div
          className={calloutClass({ tone: "warn", density: "compact" })}
          data-dmarc-observed-warnings=""
          role="status"
        >
          <p className="text-sm font-medium text-ink">Observed DMARC record warnings:</p>
          <ul className="mt-1 list-disc ps-5 text-sm text-ink-soft">
            {actionableObservedWarnings.map((warning) => (
              <li key={warning}>{warning}</li>
            ))}
          </ul>
        </div>
      ) : null}

      <div className="grid min-w-0 gap-4 sm:grid-cols-2">
        <div className="grid min-w-0 gap-1">
          <label className="text-sm font-medium text-ink" htmlFor={`${baseId}-p`}>
            Policy (p)
          </label>
          <select
            id={`${baseId}-p`}
            className={controlClass}
            value={draft.p}
            onChange={(event) => updateField("p", event.target.value)}
          >
            <option value="none">none (monitor only)</option>
            <option value="quarantine">quarantine (treat failing mail as suspicious)</option>
            <option value="reject">reject (block failing mail)</option>
          </select>
        </div>

        <div className="grid min-w-0 gap-1">
          <label className="text-sm font-medium text-ink" htmlFor={`${baseId}-sp`}>
            Subdomain policy (sp)
          </label>
          <select
            id={`${baseId}-sp`}
            className={controlClass}
            value={draft.sp}
            onChange={(event) => updateField("sp", event.target.value)}
          >
            <option value="">Inherit from p (omitted)</option>
            <option value="none">none</option>
            <option value="quarantine">quarantine</option>
            <option value="reject">reject</option>
          </select>
        </div>

        <div className="grid min-w-0 gap-1">
          <label className="text-sm font-medium text-ink" htmlFor={`${baseId}-np`}>
            Non-existent subdomain policy (np)
          </label>
          <select
            id={`${baseId}-np`}
            className={controlClass}
            value={draft.np}
            onChange={(event) => updateField("np", event.target.value)}
          >
            <option value="">Inherit from sp or p (omitted)</option>
            <option value="none">none</option>
            <option value="quarantine">quarantine</option>
            <option value="reject">reject</option>
          </select>
        </div>

        <div className="grid min-w-0 gap-1">
          <label className="text-sm font-medium text-ink" htmlFor={`${baseId}-adkim`}>
            DKIM alignment (adkim)
          </label>
          <select
            id={`${baseId}-adkim`}
            className={controlClass}
            value={draft.adkim}
            onChange={(event) => updateField("adkim", event.target.value)}
          >
            <option value="">Default (relaxed, omitted)</option>
            <option value="r">r (relaxed)</option>
            <option value="s">s (strict)</option>
          </select>
        </div>

        <div className="grid min-w-0 gap-1">
          <label className="text-sm font-medium text-ink" htmlFor={`${baseId}-aspf`}>
            SPF alignment (aspf)
          </label>
          <select
            id={`${baseId}-aspf`}
            className={controlClass}
            value={draft.aspf}
            onChange={(event) => updateField("aspf", event.target.value)}
          >
            <option value="">Default (relaxed, omitted)</option>
            <option value="r">r (relaxed)</option>
            <option value="s">s (strict)</option>
          </select>
        </div>

        <div className="grid min-w-0 gap-1">
          <label className="text-sm font-medium text-ink" htmlFor={`${baseId}-t`}>
            Test mode (t)
          </label>
          <select
            id={`${baseId}-t`}
            className={controlClass}
            value={draft.t}
            onChange={(event) => updateField("t", event.target.value)}
          >
            <option value="">Not set (omitted)</option>
            <option value="n">n (enforcement active)</option>
            <option value="y">y (test mode)</option>
          </select>
        </div>
      </div>

      <div className="grid min-w-0 gap-1">
        <label className="text-sm font-medium text-ink" htmlFor={`${baseId}-rua`}>
          Aggregate reporting URIs (rua)
        </label>
        <input
          id={`${baseId}-rua`}
          aria-describedby={invalidField === "rua" ? `${ruaHintId} ${previewErrorId}` : ruaHintId}
          aria-invalid={invalidField === "rua" || undefined}
          className={controlClass}
          type="text"
          value={draft.rua}
          placeholder={
            suggestedReportAddress
              ? `mailto:${suggestedReportAddress}`
              : "mailto:dmarc@example.invalid"
          }
          onChange={(event) => updateField("rua", event.target.value)}
        />
        <p id={ruaHintId} className="text-xs text-ink-muted">
          Comma-separated reporting URIs (<code>mailto:</code> or <code>https://</code>).
          {suggestedReportAddress ? (
            <>
              {" "}
              Platform reporting address: <code>mailto:{suggestedReportAddress}</code>.
            </>
          ) : null}
        </p>
      </div>

      <div className="grid min-w-0 gap-1">
        <label className="text-sm font-medium text-ink" htmlFor={`${baseId}-ruf`}>
          Failure reporting URIs (ruf)
        </label>
        <input
          id={`${baseId}-ruf`}
          aria-describedby={invalidField === "ruf" ? `${rufHintId} ${previewErrorId}` : rufHintId}
          aria-invalid={invalidField === "ruf" || undefined}
          className={controlClass}
          type="text"
          value={draft.ruf}
          placeholder="mailto:failure-reports@example.invalid"
          onChange={(event) => updateField("ruf", event.target.value)}
        />
        <p id={rufHintId} className="text-xs text-ink-muted">
          Optional comma-separated URIs for individual failure reports.
        </p>
      </div>

      <fieldset
        aria-describedby={failureOptionsHintId}
        className="grid min-w-0 gap-2 border border-border p-3"
      >
        <legend className="px-1 text-sm font-medium text-ink">
          Failure reporting options (fo)
        </legend>
        <div className="grid gap-2 sm:grid-cols-2">
          {FAILURE_OPTIONS.map((option) => (
            <label className="flex min-w-0 items-center gap-2 text-sm text-ink" key={option.value}>
              <input
                className="min-h-0"
                type="checkbox"
                checked={draft.fo.includes(option.value)}
                onChange={(event) =>
                  updateField(
                    "fo",
                    toggleFailureOption(draft.fo, option.value, event.target.checked),
                  )
                }
              />
              <span>{option.label}</span>
            </label>
          ))}
        </div>
        <p id={failureOptionsHintId} className="text-xs text-ink-muted">
          <code>0</code> and <code>1</code> cannot be combined. Leave all unchecked to omit{" "}
          <code>fo</code>.
        </p>
      </fieldset>

      {initial.observedLegacyPct !== null ? (
        <div
          className={calloutClass({
            tone: legacySamplingRemoved ? "warn" : "neutral",
            density: "compact",
            surface: "canvas",
          })}
          data-dmarc-legacy-sampling=""
        >
          <label className="flex min-w-0 items-center gap-2 text-sm font-medium text-ink">
            <input
              className="min-h-0"
              type="checkbox"
              checked={legacySamplingRemoved}
              onChange={(event) =>
                setDraft((current) =>
                  toggleLegacySamplingRemoval(
                    current,
                    event.target.checked,
                    initial.observedLegacyPct,
                  ),
                )
              }
            />
            <span>Remove legacy sampling (pct={String(initial.observedLegacyPct)})</span>
          </label>
          {legacySamplingRemoved ? (
            <p className="mt-2 text-sm text-ink-soft" role="status">
              {draft.p === "none"
                ? `Legacy sampling pct=${String(initial.observedLegacyPct)} has been removed from this draft. RFC 9989 removed per-message percentage sampling; if you raise p to quarantine or reject, enforcement will apply to 100% of failing mail.`
                : `Removing pct=${String(initial.observedLegacyPct)} increases enforcement to 100% of failing mail under p=${draft.p}. RFC 9989 removed per-message percentage sampling; publish this converted record only after readiness evidence is complete and affected senders are resolved.`}
            </p>
          ) : (
            <p className="mt-2 text-xs text-ink-muted">
              Preserving <code>pct={String(initial.observedLegacyPct)}</code> from the observed
              record so the preview does not silently increase enforcement. RFC 9989 removed
              per-message percentage sampling; remove legacy <code>pct</code> only after readiness
              evidence is complete.
            </p>
          )}
        </div>
      ) : null}

      {draft.unknownTags.length > 0 ? (
        <div className={calloutClass({ density: "compact", surface: "canvas" })} role="note">
          <p className="text-sm font-medium text-ink">
            Unrecognised tags preserved from the observed record
          </p>
          <p className="mt-1 text-sm text-ink-soft">
            <code className="[overflow-wrap:anywhere]">
              {draft.unknownTags.map((tag) => `${tag.name}=${tag.value}`).join("; ")}
            </code>
          </p>
        </div>
      ) : null}

      <div className="grid min-w-0 gap-3 border border-border bg-canvas p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm font-semibold text-ink">
            Preview TXT record for <code className="[overflow-wrap:anywhere]">_dmarc.{domain}</code>
          </p>
          <span className="text-xs font-medium text-ink-muted">
            Preview only: this record has not been published to DNS.
          </span>
        </div>

        {preview.valid ? (
          <>
            <code className="min-w-0 break-all text-sm text-ink" data-dmarc-preview-value="">
              {preview.value}
            </code>
            <div className="flex flex-wrap items-center gap-2">
              <CopyButton key={preview.value} value={preview.value} name="DMARC record preview" />
              {dirty ? (
                <Button
                  className="min-h-0"
                  intent="outline"
                  type="button"
                  onClick={() => setDraft(initial.draft)}
                >
                  Reset to observed
                </Button>
              ) : null}
            </div>
            {preview.warnings.length > 0 ? (
              <ul className="list-disc ps-5 text-xs text-ink-muted">
                {preview.warnings.map((warning) => (
                  <li key={warning}>{warning}</li>
                ))}
              </ul>
            ) : null}
          </>
        ) : (
          <FieldError id={previewErrorId}>{preview.error}</FieldError>
        )}
      </div>
    </section>
  );
}
