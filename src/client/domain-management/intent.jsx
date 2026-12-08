import { Button } from "@m7kni/ui";
import { useEffect, useRef } from "react";

export function SendingIntentSuggestion({ detail, evidence, busy, onReview }) {
  const count = evidence?.observedMessageCount;
  if (
    !detail.isActive ||
    detail.intentionallyNonSending != null ||
    detail.recommendation?.evidenceAvailability !== "available" ||
    !Number.isSafeInteger(count) ||
    count < 0
  ) {
    return null;
  }
  const nonSending = count === 0;
  if (
    nonSending &&
    (evidence.applicability !== "no-mx" ||
      detail.health?.status !== "verified" ||
      detail.health.isStale !== false ||
      !detail.recommendation.group.records.some(
        (record) => record.id === "spf" && record.current?.state === "absent",
      ))
  ) {
    return null;
  }
  return (
    <section
      aria-labelledby="sending-intent-suggestion-heading"
      className="grid min-w-0 items-start justify-items-start gap-3 border-s-2 border-primary bg-accent-soft p-4 sm:grid-cols-[1fr_auto]"
      data-domain-sending-intent-suggestion={nonSending ? "non-sending" : "sending"}
    >
      <div className="min-w-0">
        <h4 id="sending-intent-suggestion-heading" className="font-semibold">
          {nonSending
            ? "Is this domain intentionally non-sending?"
            : "Is this domain meant to send mail?"}
        </h4>
        <p className="mt-1">
          {nonSending ? (
            "No MX or SPF record was found, and retained reports show no messages. Reports do not cover all mail. Choose this only if you know the domain neither sends nor receives mail."
          ) : (
            <>
              DMARC reports counted{" "}
              <span className="font-mono tabular-nums">{count.toLocaleString()}</span>{" "}
              {count === 1 ? "message" : "messages"} using this domain. That can include spoofing;
              only you can confirm whether the domain is meant to send.
            </>
          )}
        </p>
      </div>
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={busy}
        onClick={() => onReview(nonSending)}
      >
        {nonSending ? "Review as non-sending" : "Review as sending"}
      </Button>
    </section>
  );
}

const intentLabel = (value) =>
  value === true
    ? "Intentionally non-sending"
    : value === false
      ? "Intended to send mail"
      : "Intent unknown";

export function SendingIntentConfirmation({ preview, busy, canApply, onApply, onCancel }) {
  const heading = useRef(null);
  useEffect(() => {
    heading.current?.focus();
  }, []);
  return (
    <section
      aria-labelledby="sending-intent-confirmation-heading"
      className="grid min-w-0 gap-3 border-t border-border pt-4"
    >
      <h4
        ref={heading}
        tabIndex={-1}
        id="sending-intent-confirmation-heading"
        className="font-semibold"
      >
        Review sending intent
      </h4>
      <dl className="grid gap-2 sm:grid-cols-2">
        <div>
          <dt className="text-ink-muted">Current intent</dt>
          <dd>{intentLabel(preview.currentIntentionallyNonSending)}</dd>
        </div>
        <div>
          <dt className="text-ink-muted">Requested intent</dt>
          <dd>{intentLabel(preview.requestedIntentionallyNonSending)}</dd>
        </div>
      </dl>
      <p>{preview.consequence}</p>
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
        <Button type="button" size="sm" disabled={busy || !canApply} onClick={onApply}>
          Save sending intent
        </Button>
      </div>
    </section>
  );
}
