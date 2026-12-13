export function sourceEntityForIp(entities, sourceIp) {
  return (
    entities.find((entity) => entity.addresses.some((address) => address.ip === sourceIp)) ?? null
  );
}

export function forwardedMailPresentation(forwarding, entity, entityEvidenceAvailable = true) {
  const forwardedMessages = nonnegativeCount(forwarding?.likelyForwardedMessages);
  const unauthorisedMessages = nonnegativeCount(forwarding?.likelyUnauthorisedMessages);
  const availableEntity = entityEvidenceAvailable ? (entity ?? null) : null;
  const entityDecision = availableEntity?.decision ?? "uncategorized";
  const entityMarksForwarder =
    entityDecision === "forwarder" || availableEntity?.proposedDecision === "forwarder";
  const entityMarksUnauthorised =
    entityDecision === "unauthorized" || entityDecision === "suspicious";
  const forwardedPattern = forwarding?.label === "likely-forwarded";
  const bothFailedPattern = forwarding?.label === "likely-unauthorised";
  const evidence = [...(forwarding?.signals ?? [])];

  if (forwardedMessages > 0) {
    evidence.unshift(
      `${formatCount(forwardedMessages)} messages passed aligned DKIM while aligned SPF failed.`,
    );
  }
  if (unauthorisedMessages > 0) {
    evidence.unshift(
      `For ${formatCount(unauthorisedMessages)} messages, both aligned DKIM and aligned SPF failed.`,
    );
  }
  if (!entityEvidenceAvailable) {
    evidence.push(
      "Source-entity evidence is unavailable, so this explanation uses authentication evidence only.",
    );
  } else if (availableEntity === null) {
    evidence.push("No matching source-entity attribution or operator decision is recorded.");
  } else {
    evidence.push(entityEvidence(availableEntity));
  }

  if (entityMarksUnauthorised && bothFailedPattern) {
    return {
      kind: "spoofing-evidence",
      heading: "Treat this as spoofing evidence, not benign forwarding",
      summary:
        "Both aligned SPF and aligned DKIM failed, so no surviving aligned identity explains the traffic as benign forwarding.",
      evidence,
      action:
        "Investigate whether this source was expected and preserve a representative message if available. Do not whitelist it as a forwarder. Aggregate reports support this treatment but do not prove sender intent.",
    };
  }

  if (entityMarksForwarder && bothFailedPattern) {
    return {
      kind: "signature-breaking-intermediary",
      heading: "A forwarding intermediary may be breaking DKIM",
      summary:
        "SPF commonly fails after forwarding, but DKIM also failed here. A forwarder that rewrites signed headers or the signed body can break the signature that would otherwise preserve DMARC alignment.",
      evidence,
      action:
        "Confirm that this intermediary is expected, then configure it to preserve the original signature or apply a new aligned DKIM signature. Do not add it to the original sender's SPF merely to hide the forwarded SPF failure.",
    };
  }

  if (forwardedPattern) {
    return {
      kind: "benign-forwarding",
      heading: "Benign forwarding is likely",
      summary:
        "SPF checks the forwarding server against the original envelope sender, so that server is usually not authorised by the original sender's SPF record. DMARC alignment survived because an aligned DKIM signature still passed after the forwarding hop.",
      evidence,
      action:
        "If this is an expected intermediary, no SPF change is needed. Monitor whether aligned DKIM continues to survive. Do not add the forwarder to the original sender's SPF solely to make forwarded mail pass SPF.",
    };
  }

  return {
    kind: "unresolved",
    heading: "The failure pattern is not classified yet",
    summary:
      "SPF failure can be caused by forwarding, while simultaneous SPF and DKIM failure can also be caused by signature rewriting, misconfiguration, or spoofing. The retained evidence does not distinguish them safely.",
    evidence,
    action:
      "Do not classify this as forwarding or spoofing yet. Check whether the source is expected and look for a repeated DKIM-pass/SPF-fail pattern or a corroborating operator decision.",
  };
}

export function ForwardedMailExplanation({
  forwarding,
  entity,
  entityEvidenceAvailable = true,
  idPrefix = "forwarded-mail",
}) {
  const presentation = forwardedMailPresentation(forwarding, entity, entityEvidenceAvailable);
  const headingId = `${idPrefix}-heading`;
  return (
    <section
      aria-labelledby={headingId}
      className={findingRegionClass}
      data-forwarded-mail-explanation=""
      data-forwarded-mail-kind={presentation.kind}
      data-forwarded-mail-status={presentation.kind === "unresolved" ? "unresolved" : "info"}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className={microLabelClass}>Forwarded-mail triage</p>
        <span className="font-mono text-xs font-semibold tracking-label text-ink-muted">
          {presentation.kind === "unresolved" ? "○ UNRESOLVED" : "▫ INFO"}
        </span>
      </div>
      <h2 className={findingHeadingClass} id={headingId}>
        {presentation.heading}
      </h2>
      <h3 className={findingSubheadingClass}>Why SPF fails after forwarding</h3>
      <p className="mt-1 text-sm text-ink-soft">{presentation.summary}</p>
      <h3 className={findingSubheadingClass}>Evidence behind this classification</h3>
      <ul className="mt-2 grid gap-1 pl-5 text-sm text-ink-soft">
        {presentation.evidence.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
      <h3 className={findingSubheadingClass}>What to do</h3>
      <p className="mt-1 text-sm text-ink-soft">{presentation.action}</p>
      <ForwardedMailDecisionGuide />
    </section>
  );
}

function ForwardedMailDecisionGuide() {
  return (
    <details className="mt-4 text-sm text-ink-soft">
      <summary className="cursor-pointer font-medium text-ink focus-visible:rounded-sm focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none">
        How the three cases differ
      </summary>
      <dl
        className="mt-3 grid divide-y divide-border border-y border-border"
        aria-label="Forwarded mail decision guide"
      >
        <div className="py-3">
          <dt className="font-medium text-ink">Benign forwarding</dt>
          <dd className="mt-1">
            Aligned SPF fails at the new sending server, while aligned DKIM still passes.
          </dd>
        </div>
        <div className="py-3">
          <dt className="font-medium text-ink">Signature-breaking intermediary</dt>
          <dd className="mt-1">
            The source is known or proposed as a forwarder, but both aligned SPF and aligned DKIM
            fail after the intermediary handled the message.
          </dd>
        </div>
        <div className="py-3">
          <dt className="font-medium text-ink">Spoofing evidence</dt>
          <dd className="mt-1">
            Both mechanisms fail and an operator decision identifies the source entity as
            unauthorised or suspicious. Aggregate evidence still does not prove intent.
          </dd>
        </div>
      </dl>
    </details>
  );
}

function entityEvidence(entity) {
  const strength = entity.weak ? "weak attribution" : `${entity.attribution} attribution`;
  if (entity.decision === "unauthorized" || entity.decision === "suspicious") {
    return `Source-entity evidence: the operator classified this source entity as ${entity.decision}; ${strength}.`;
  }
  if (entity.decision === "forwarder") {
    return `Source-entity evidence: the operator classified this source entity as a forwarder; ${strength}.`;
  }
  if (entity.proposedDecision === "forwarder") {
    return `Source-entity evidence proposes a forwarder classification; ${strength}.`;
  }
  return `Source-entity evidence is ${entity.decision}; ${strength}.`;
}

function nonnegativeCount(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

export const microLabelClass =
  "font-mono text-2xs font-medium tracking-label text-ink-muted uppercase";
export const findingRegionClass = "border-l-2 border-strong bg-surface px-6 py-4 text-ink";
export const findingHeadingClass = "mt-1 text-md font-semibold text-ink";
export const findingSubheadingClass = "mt-4 text-sm font-semibold text-ink";

function formatCount(value) {
  return Number(value).toLocaleString("en-GB");
}
