export function InboundCoverageDisclosure() {
  return (
    <section
      aria-label="Inbound evidence coverage"
      className="border-l-2 border-warn bg-surface px-6 py-4"
      data-inbound-coverage="incomplete-policy-biased"
    >
      <h2 className="text-sm font-semibold text-ink">Coverage is incomplete and policy-biased</h2>
      <p className="mt-2 text-sm text-ink-soft">
        This view contains only inbound copies that reached this service. It is not a complete
        record of inbound mail. A re-sent original can be rejected by the receiving service before
        this Worker runs when the original sender authentication or sealed-chain evidence does not
        survive forwarding.
      </p>
      <p className="mt-2 text-sm text-ink-soft">
        The missing subset is biased by authentication policy and evidence survival, not random.
        Rejected copies have no stored row, so this service cannot calculate a full-flow denominator
        or loss rate from its evidence.
      </p>
    </section>
  );
}

export function InboundVerdictQualityBanner({ quality }) {
  const status = validQualityStatus(quality?.qualityState) ? quality.qualityState : "unavailable";
  const excluded = quality?.exclusion?.fromScores === true || status !== "assessable";
  const remediation = typeof quality?.remediation === "string" ? quality.remediation : null;
  return (
    <section
      aria-label="Inbound verdict quality"
      className={`border-l-2 bg-surface px-6 py-4 ${excluded ? "border-warn" : "border-success"}`}
      data-inbound-verdict-quality={status}
    >
      <h2 className="text-sm font-semibold text-ink">Verdict quality</h2>
      <p className="mt-1 text-sm text-ink-soft">
        {status === "assessable"
          ? "This receiving path is assessable. Only pass and fail verdicts are eligible for inbound scores and rates."
          : status === "not-assessable"
            ? "This receiving path is not assessable. Its observed verdict counts are excluded from scores and rates."
            : "Inbound evidence quality is unavailable. Its observed verdict counts are excluded from scores and rates."}
      </p>
      {remediation === null ? null : <p className="mt-1 text-sm text-ink-soft">{remediation}</p>}
    </section>
  );
}

export function InboundCopyMechanismGuidance() {
  return (
    <section
      aria-label="Inbound copy mechanism guidance"
      className="border-y border-border bg-surface px-6 py-4"
      data-inbound-copy-mechanisms="explained"
    >
      <h2 className="text-sm font-semibold text-ink">
        Identify the copy mechanism before enabling it
      </h2>
      <p className="mt-2 text-sm text-ink-soft">
        Provider feature names vary. Check the provider documentation and a controlled copy&apos;s
        message shape for one of these mechanisms:
      </p>
      <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-ink-soft">
        <li>
          A new message authenticated by your tenant that carries the original as a{" "}
          <code className="font-mono text-xs text-ink">message/rfc822</code> attachment.
        </li>
        <li>The original message re-sent with its original sender and envelope identity.</li>
      </ul>
      <p className="mt-2 text-sm text-ink-soft">
        The re-sent-original mechanism can lose copies when the original authentication or
        sealed-chain evidence does not survive forwarding. The receiving service can reject those
        copies before this Worker runs and can send an undeliverable notice to the operator. A
        wrapper&apos;s new outer message authenticates as the tenant; the attached original remains
        the evidence being examined.
      </p>
    </section>
  );
}

function validQualityStatus(value) {
  return value === "assessable" || value === "not-assessable" || value === "unavailable";
}
