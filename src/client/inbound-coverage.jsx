import { INBOUND_EXTRACTION_REJECTION_REASONS } from "../shared/inbound-extraction-reasons";
import { inboundChannelLabel } from "./inbound-channel-labels.js";
import { formatOperatorTimestamp } from "./presentation.jsx";
import { calloutClass } from "./shell-primitives.jsx";

/** @type {ReadonlySet<string>} */
const inboundExtractionReasons = new Set(INBOUND_EXTRACTION_REJECTION_REASONS);

export function InboundCoverageDisclosure() {
  return (
    <section
      aria-label="Inbound evidence coverage"
      className={calloutClass({ tone: "warn" })}
      data-inbound-coverage="carried-sealed-chain-survival"
    >
      <h2 className="text-sm font-semibold text-ink">
        Coverage is incomplete and biased by copy route
      </h2>
      <p className="mt-2 text-sm text-ink-soft">
        This view contains only inbound copies that reached this service. It is not a complete
        record of inbound mail. A re-sent original can be rejected by the receiving service before
        this Worker runs when the original sender authentication or sealed-chain evidence does not
        survive forwarding.
      </p>
      <p className="mt-2 text-sm text-ink-soft">
        For re-sent originals, the selection effect is on whether an intact sealed chain survives
        forwarding, not on sender policy strictness. An enforcing-policy sender can survive when the
        forwarding service seals and the receiving edge honours that chain.
      </p>
      <p className="mt-2 text-sm text-ink-soft">
        Wrapped copies are biased by sender policy. A wrapper that is not signed or aligned for the
        original sender&apos;s domain, such as a journal report, is rejected by the receiving
        service whenever that sender publishes an enforcing DMARC policy. A wrapped-copy route can
        therefore observe only senders that do not enforce. Rejected copies have no stored row, so
        this service cannot calculate a full-flow denominator or loss rate from its evidence. Counts
        and first/last observations cover retained evidence within the configured retention window,
        not lifetime mail volume.
      </p>
    </section>
  );
}

export function InboundEvidenceNotes({
  quality = undefined,
  extractionLoss = undefined,
  channelDirectory = undefined,
  children = null,
}) {
  return (
    <details className="min-w-0 border-y border-border bg-surface" data-inbound-evidence-notes="">
      <summary className="min-h-10 cursor-pointer px-4 py-2 text-sm font-medium text-ink focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2 sm:px-6">
        Coverage and evidence limits
      </summary>
      <div className="grid gap-3 border-t border-border p-3">
        {children}
        <InboundCoverageDisclosure />
        {quality == null ? null : (
          <InboundVerdictQualityBanner channelDirectory={channelDirectory} quality={quality} />
        )}
        <InboundExtractionLossDisclosure extractionLoss={extractionLoss} />
      </div>
    </details>
  );
}

export function InboundVerdictQualityBanner({ quality, channelDirectory }) {
  const status =
    quality?.status === "partial"
      ? "partial"
      : validQualityStatus(quality?.status)
        ? quality.status
        : "unavailable";
  const excluded = status !== "assessable";
  const remediation = typeof quality?.remediation === "string" ? quality.remediation : null;
  return (
    <section
      aria-label="Inbound verdict quality"
      className={`border-l-2 bg-surface px-6 py-4 ${excluded ? "border-warn" : "border-ok"}`}
      data-inbound-verdict-quality={status}
    >
      <h2 className="text-sm font-semibold text-ink">Verdict quality</h2>
      <p className="mt-1 text-sm text-ink-soft">
        {status === "assessable"
          ? "All enabled receiving channels are assessable. Only eligible pass and fail observations enter the inbound rate."
          : status === "partial"
            ? "Partial receiving channel coverage: the tenant score is unavailable. The eligible-observation rate below is not a whole-tenant pass rate."
            : "Inbound evidence quality is unavailable. Its observed verdict counts are excluded from scores and rates. No skipped or unavailable observation counts as a pass."}
      </p>
      {typeof quality?.excludedCount === "number" ? (
        <p className="mt-1 text-sm text-ink-soft">
          {quality.channels?.length === 0 && quality.excludedCount === 0 ? (
            "No receiving channel observation counts available."
          ) : (
            <>
              {quality.eligiblePass} eligible pass, {quality.eligibleFail} eligible fail;{" "}
              {quality.excludedCount} excluded observations. Eligible-observation rate:{" "}
              {formatRate(quality.eligibleObservationRate)}.
            </>
          )}{" "}
          Tenant score: {formatRate(status === "assessable" ? quality.tenantScore : null)}.
        </p>
      ) : null}
      {quality?.omittedChannelCount > 0 ? (
        <p className="mt-1 text-sm text-ink-soft">
          Showing details for {quality.channels.length} of{" "}
          {quality.channels.length + quality.omittedChannelCount} enabled receiving channels.
        </p>
      ) : null}
      {quality?.channels?.length ? (
        <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-ink-soft">
          {quality.channels.map((channel) => (
            <li
              className="wrap-anywhere"
              key={channel.channelId}
              data-channel-quality={channel.channelId}
            >
              <strong className="font-medium text-ink">
                {inboundChannelLabel(channel.channelId, channelDirectory)}
              </strong>
              : {channel.status};{" "}
              {channel.exclusion?.fromScores
                ? "excluded from scores and rates"
                : "eligible observations only"}
              .{channel.reason ? ` ${channel.reason}.` : ""} {channel.remediation ?? ""}
            </li>
          ))}
        </ul>
      ) : null}
      {remediation === null ? null : <p className="mt-1 text-sm text-ink-soft">{remediation}</p>}
    </section>
  );
}

function formatRate(rate) {
  return Number.isFinite(rate) ? `${Math.round(rate * 100)}%` : "unavailable";
}

export function InboundExtractionLossDisclosure({ extractionLoss }) {
  const observation = inboundExtractionLoss(extractionLoss);
  if (observation === null) return null;
  const interval = `${formatOperatorTimestamp(observation.window.start)} to ${formatOperatorTimestamp(observation.window.end)}`;
  if (observation.observationState === "unavailable") {
    return (
      <section
        aria-label="Inbound extraction-loss observation"
        className={calloutClass({ tone: "warn" })}
        data-inbound-extraction-loss="unavailable"
      >
        <h2 className="text-sm font-semibold text-ink">Extraction-loss observation unavailable</h2>
        <p className="mt-2 text-sm text-ink-soft">
          No extraction-stage rejection count was recorded from {interval}. This does not show zero
          rejections or complete inbound coverage.
        </p>
      </section>
    );
  }
  return (
    <section
      aria-label="Inbound extraction-loss observation"
      className={calloutClass({ tone: "warn" })}
      data-inbound-extraction-loss="partial"
      data-inbound-extraction-recorded-count={observation.recordedRejections}
    >
      <h2 className="text-sm font-semibold text-ink">Recorded extraction loss</h2>
      <p className="mt-2 text-sm text-ink-soft">
        From {interval}, this service recorded at least {observation.recordedRejections}{" "}
        extraction-stage rejection{observation.recordedRejections === 1 ? "" : "s"} before inbound
        evidence could be retained. This is a lower bound because recording can be capped or
        unavailable.
      </p>
      <p className="mt-2 text-sm text-ink-soft">
        The service has no complete same-window denominator, so it cannot calculate an
        extraction-rejection share.
      </p>
      <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-ink-soft">
        {observation.byReason.map((item) => (
          <li key={item.reason}>
            {item.reason}: {item.count} recorded
          </li>
        ))}
      </ul>
    </section>
  );
}

export function inboundExtractionLoss(value) {
  if (value === null || typeof value !== "object") return null;
  if (
    !isWindow(value.window) ||
    value.rejectionShare !== null ||
    !Array.isArray(value.byReason) ||
    !value.byReason.every(isReasonCount)
  ) {
    return null;
  }
  if (value.observationState === "unavailable") {
    return value.recordedRejections === null && value.byReason.length === 0 ? value : null;
  }
  if (value.observationState !== "partial" || !positiveSafeInteger(value.recordedRejections))
    return null;
  const sum = value.byReason.reduce((total, item) => total + item.count, 0);
  return Number.isSafeInteger(sum) && sum === value.recordedRejections ? value : null;
}

function isWindow(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    validTimestamp(value.start) &&
    validTimestamp(value.end) &&
    Date.parse(value.end) > Date.parse(value.start)
  );
}

function validTimestamp(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function isReasonCount(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof value.reason === "string" &&
    inboundExtractionReasons.has(value.reason) &&
    positiveSafeInteger(value.count)
  );
}

function positiveSafeInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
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
          A new message generated by your tenant platform that carries the original as a{" "}
          <code className="font-mono text-xs text-ink">message/rfc822</code> attachment.
        </li>
        <li>The original message re-sent with its original sender and envelope identity.</li>
      </ul>
      <p className="mt-2 text-sm text-ink-soft">
        The re-sent-original mechanism can lose copies when the original authentication or
        sealed-chain evidence does not survive forwarding. The receiving service can reject those
        copies before this Worker runs and can send an undeliverable notice to the operator.
      </p>
      <p className="mt-2 text-sm text-ink-soft">
        A wrapper is not automatically safe. Some wrappers, journal reports among them, are neither
        signed nor aligned for the original sender&apos;s domain, so the receiving service rejects
        every wrapper whose original sender publishes an enforcing DMARC policy, and each rejection
        can also send an undeliverable notice. Such a route observes only non-enforcing senders. The
        attached original remains the evidence being examined.
      </p>
    </section>
  );
}

export function InboundSubnav({ current }) {
  const links = [
    { id: "correspondents", href: "/inbound", label: "Correspondents" },
    { id: "signals", href: "/inbound/signals", label: "Signals" },
    { id: "setup", href: "/inbound/setup", label: "Inbound setup" },
  ];
  return (
    <nav
      aria-label="Inbound analysis sections"
      className="flex flex-wrap items-center gap-2 border-b border-border pb-3 text-sm"
      data-inbound-subnav=""
    >
      {links.map((link) => (
        <a
          aria-current={current === link.id ? "page" : undefined}
          className="rounded-sm border border-transparent px-3 py-1.5 font-medium text-ink-soft hover:bg-hover hover:text-ink aria-[current=page]:border-primary aria-[current=page]:bg-accent-soft aria-[current=page]:text-ink focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
          href={link.href}
          key={link.id}
        >
          {link.label}
        </a>
      ))}
    </nav>
  );
}

function validQualityStatus(value) {
  return value === "assessable" || value === "not-assessable" || value === "unavailable";
}
