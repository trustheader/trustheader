import { useEffect, useRef, useState } from "react";

import { Button, Panel, StatusPill, TextField } from "../../client/design-system.jsx";
import { formatOperatorTimestamp, Timestamp } from "../../client/presentation.jsx";

export default function SourceDrilldown({
  data,
  forwarding,
  actionsAvailable = true,
  onApprove,
  onTag,
  onMarkThirdParty,
  onForwardingDecision,
  decision = null,
  decisionHistory = [],
  historyHasMore = false,
  historyLoading = false,
  historyError = null,
  onLoadMoreHistory,
}) {
  const { source, history, selectors, labels } = data;
  const [contextEditorOpen, setContextEditorOpen] = useState(false);
  const [focusMute, setFocusMute] = useState(false);

  return (
    <article aria-labelledby="source-heading">
      <div className="page-heading page-heading-with-action">
        <div>
          <p className="eyebrow">Source drilldown</p>
          <h1 id="source-heading">{source.ip}</h1>
          <p>
            Full retained detail history. Permanent raw reports remain in the archive, while this
            view follows the rolling D1 detail window.
          </p>
        </div>
        <div aria-label="Source actions">
          <Button
            disabled={
              !actionsAvailable ||
              typeof onApprove !== "function" ||
              decision === null ||
              decision.decision === "approved"
            }
            onClick={() => onApprove?.(source.ip)}
          >
            Approve source
          </Button>{" "}
          <Button
            intent="secondary"
            disabled={!actionsAvailable || typeof onTag !== "function" || decision === null}
            onClick={() =>
              onTag?.(source.ip, {
                mutedUntil: thirtyDaysFromNow(),
              })
            }
          >
            Mute 30d
          </Button>{" "}
          <Button
            intent="secondary"
            disabled={!actionsAvailable || typeof onTag !== "function" || decision === null}
            aria-expanded={contextEditorOpen}
            aria-controls="source-context-editor"
            onClick={() => {
              setFocusMute(false);
              setContextEditorOpen((open) => !open);
            }}
          >
            Add tag or note
          </Button>{" "}
          <Button
            intent="secondary"
            disabled={
              !actionsAvailable ||
              typeof onMarkThirdParty !== "function" ||
              decision === null ||
              decision.decision === "third-party"
            }
            onClick={() => onMarkThirdParty?.(source.ip)}
          >
            Mark third-party
          </Button>
        </div>
        {decision === null ? null : (
          <p className="muted">Decision: {decisionLabel(decision.decision)}</p>
        )}
      </div>

      <Panel aria-labelledby="enrichment-heading">
        <h2 id="enrichment-heading">Enrichment</h2>
        <dl className="boundary-list">
          <div>
            <dt>Network</dt>
            <dd>
              {source.asn === null ? "ASN unavailable" : `AS${source.asn}`}
              {source.networkOperator ? ` · ${source.networkOperator}` : ""}
            </dd>
          </div>
          <div>
            <dt>PTR</dt>
            <dd>{source.ptr ?? "Not available"}</dd>
          </div>
          <div>
            <dt>Forward-confirmed DNS</dt>
            <dd>{formatBoolean(source.fcrdnsOk)}</dd>
          </div>
          <div>
            <dt>Observed</dt>
            <dd>
              <Timestamp value={source.firstSeen} /> to <Timestamp value={source.lastSeen} />
            </dd>
          </div>
        </dl>
      </Panel>

      {!actionsAvailable ? (
        <p className="notice" role="note">
          Source decision actions are unavailable in this view.
        </p>
      ) : null}

      <ForwardingPanel
        forwarding={forwarding}
        sourceIp={source.ip}
        actionsAvailable={actionsAvailable}
        decision={decision}
        onDecision={onForwardingDecision}
      />

      {decision === null ? null : (
        <>
          <SourceContextEditor
            key={`${decision.sourceIp}:${decision.decidedAt ?? "never"}`}
            decision={decision}
            focusMute={focusMute}
            hidden={!contextEditorOpen}
            onCancel={() => {
              setFocusMute(false);
              setContextEditorOpen(false);
            }}
            onSave={(patch) => {
              onTag?.(source.ip, patch);
              setFocusMute(false);
              setContextEditorOpen(false);
            }}
          />
          <DecisionPanel
            decision={decision}
            history={decisionHistory}
            actionsAvailable={actionsAvailable && typeof onTag === "function"}
            onEditMute={() => {
              setFocusMute(true);
              setContextEditorOpen(true);
            }}
          />
        </>
      )}

      <section aria-labelledby="labels-heading">
        <h2 id="labels-heading">Operator context</h2>
        {labels.length === 0 ? (
          <p>No operator tags or notes have been recorded.</p>
        ) : (
          <ul>
            {labels.map((label) => (
              <li key={label.label}>
                <strong>{label.label}</strong>
                {label.isApproved ? " · approved" : ""}
                {label.note ? ` — ${label.note}` : ""}
                <small>
                  {" "}
                  Updated <Timestamp value={label.updatedAt} />
                </small>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="selectors-heading">
        <h2 id="selectors-heading">DKIM selectors seen from this source</h2>
        {selectors.length === 0 ? (
          <p>No selector was reported in the retained detail window.</p>
        ) : (
          <ul>
            {selectors.map((selector) => (
              <li key={`${selector.domain}:${selector.selector}`}>
                <strong>{selector.selector}</strong> for {selector.domain} ·{" "}
                {selector.results.join(", ")} · {formatEpoch(selector.firstSeen)} to{" "}
                {formatEpoch(selector.lastSeen)}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="history-heading">
        <h2 id="history-heading">Authentication history</h2>
        <p className="muted" role="note">
          Inclusion origin records how each report row entered analytics: authentic receipt
          admission, operator review, or an unassessed receipt. Operator-included rows are not
          authentic receipt proof.
        </p>
        {data.detailTruncated ? (
          <p className="notice" role="note">
            This view shows the newest 100 retained detail rows. Use the filtered export path for a
            larger bounded extract.
          </p>
        ) : null}
        <div
          className="table-scroll"
          tabIndex="0"
          aria-label="Scrollable source authentication history"
        >
          <table>
            <caption>Retained report rows for {source.ip}</caption>
            <thead>
              <tr>
                <th scope="col">Period</th>
                <th scope="col">Domain</th>
                <th scope="col">Messages</th>
                <th scope="col">Report inclusion origin</th>
                <th scope="col">Aligned DKIM</th>
                <th scope="col">Aligned SPF</th>
                <th scope="col">Raw authentication</th>
                <th scope="col">Override reason</th>
              </tr>
            </thead>
            <tbody>
              {history.map((point) => (
                <tr key={point.rowId}>
                  <td>
                    {formatEpoch(point.periodStart)}–{formatEpoch(point.periodEnd)}
                  </td>
                  <td>{point.policyDomain}</td>
                  <td>{point.messageCount}</td>
                  <td data-report-inclusion-origin={point.inclusionOrigin ?? "unavailable"}>
                    {inclusionOriginLabel(point.inclusionOrigin)}
                  </td>
                  <td>{point.dkimEvaluated}</td>
                  <td>{point.spfEvaluated}</td>
                  <td>
                    {formatAuth(point.dkimAuthResults, "DKIM")}
                    {point.dkimAuthResults.length > 0 && point.spfAuthResults.length > 0
                      ? "; "
                      : ""}
                    {formatAuth(point.spfAuthResults, "SPF")}
                  </td>
                  <td>
                    {point.overrideReasons.length === 0
                      ? "None reported"
                      : point.overrideReasons.map((reason) => (
                          <span key={`${reason.value}:${reason.comment ?? ""}`}>
                            <strong>{reason.name}</strong>: {reason.meaning}
                            {reason.comment ? ` Receiver note: ${reason.comment}` : ""}
                          </span>
                        ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {historyHasMore ? (
          <Button disabled={historyLoading} onClick={() => onLoadMoreHistory?.()}>
            {historyLoading ? "Loading older observations…" : "Load older observations"}
          </Button>
        ) : null}
        {historyError ? (
          <p className="notice" role="alert">
            Older observations could not be loaded. Use the button to retry.
          </p>
        ) : null}
      </section>
    </article>
  );
}

function thirtyDaysFromNow() {
  return new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000).toISOString();
}

function inclusionOriginLabel(value) {
  if (value === "authentically-included") return "Authentically included";
  if (value === "operator-included") return "Operator included";
  if (value === "unassessed") return "Unassessed";
  return "Unavailable";
}

export function normalizeSourceContext(tagsText, noteText, mutedUntilText) {
  const tags = [
    ...new Set(
      tagsText
        .split(",")
        .map((tag) => tag.trim().toLowerCase())
        .filter((tag) => tag !== ""),
    ),
  ];
  if (tags.length > 16) {
    return { error: "Use no more than 16 tags." };
  }
  if (noteText.length > 1000) {
    return { error: "Keep the note to 1,000 characters or fewer." };
  }
  const note = noteText.trim();
  const mutedUntil = normalizedMuteTimestamp(mutedUntilText);
  if (mutedUntil === undefined) {
    return { error: "Choose a valid mute end time or clear the field." };
  }
  return {
    patch: { tags, note: note === "" ? null : note, mutedUntil },
  };
}

export function SourceContextEditor({ decision, focusMute, hidden = false, onSave, onCancel }) {
  const [tagsText, setTagsText] = useState(decision.tags.join(", "));
  const [noteText, setNoteText] = useState(decision.note ?? "");
  const [mutedUntilText, setMutedUntilText] = useState(localDateTime(decision.mutedUntil));
  const [error, setError] = useState(null);
  const muteInput = useRef(null);

  useEffect(() => {
    if (focusMute) muteInput.current?.focus();
  }, [focusMute]);

  function submit(event) {
    event.preventDefault();
    const normalized = normalizeSourceContext(tagsText, noteText, mutedUntilText);
    if (normalized.error !== undefined) {
      setError(normalized.error);
      return;
    }
    setError(null);
    onSave(normalized.patch);
  }

  return (
    <Panel
      as="form"
      id="source-context-editor"
      aria-labelledby="source-context-editor-heading"
      hidden={hidden}
      onSubmit={submit}
    >
      <h2 id="source-context-editor-heading">Tag or annotate this source</h2>
      <TextField
        label="Tags"
        name="source-tags"
        value={tagsText}
        onChange={(event) => setTagsText(event.currentTarget.value)}
        hint="Comma-separated. Tags are saved lowercase and deduplicated; maximum 16."
        autoComplete="off"
      />
      <TextField
        ref={muteInput}
        label="Mute alerts until"
        name="source-muted-until"
        type="datetime-local"
        value={mutedUntilText}
        onChange={(event) => setMutedUntilText(event.currentTarget.value)}
        hint="Leave blank for not muted. Muting suppresses alerts, never source data."
      />
      <Button intent="ghost" onClick={() => setMutedUntilText("")}>
        Clear mute
      </Button>
      <TextField
        label="Operator note"
        name="source-note"
        value={noteText}
        maxLength={1000}
        onChange={(event) => setNoteText(event.currentTarget.value)}
        hint={`${String(noteText.length)} of 1,000 characters.`}
        autoComplete="off"
      />
      {error === null ? null : (
        <p className="notice" role="alert">
          {error}
        </p>
      )}
      <Button type="submit">Save context</Button>{" "}
      <Button intent="ghost" onClick={onCancel}>
        Cancel
      </Button>
    </Panel>
  );
}

function localDateTime(value) {
  if (value === null) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

function normalizedMuteTimestamp(value) {
  if (value === "") return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function ForwardingPanel({ forwarding, sourceIp, actionsAvailable, decision, onDecision }) {
  return (
    <Panel aria-labelledby="forwarding-heading">
      <p className="eyebrow">Heuristic, not certainty</p>
      <h2 id="forwarding-heading">{forwardingLabel(forwarding.label)}</h2>
      <p>
        Confidence: <strong>{forwarding.confidence}</strong>. Most failure traffic is forwarding,
        not attack, so the two patterns are kept separate and the evidence is shown.
      </p>
      <ul>
        {forwarding.signals.map((signal) => (
          <li key={signal}>{signal}</li>
        ))}
      </ul>
      <p>
        Likely forwarded: {forwarding.likelyForwardedMessages} messages. Likely unauthorised:{" "}
        {forwarding.likelyUnauthorisedMessages} messages.
      </p>
      <Button
        intent="secondary"
        disabled={
          !actionsAvailable ||
          typeof onDecision !== "function" ||
          decision === null ||
          decision.forwardingVerdict === "confirmed"
        }
        onClick={() => onDecision?.(sourceIp, "confirmed")}
      >
        Confirm classification
      </Button>{" "}
      <Button
        intent="secondary"
        disabled={
          !actionsAvailable ||
          typeof onDecision !== "function" ||
          decision === null ||
          decision.forwardingVerdict === "rejected"
        }
        onClick={() => onDecision?.(sourceIp, "rejected")}
      >
        Reject classification
      </Button>
    </Panel>
  );
}

function DecisionPanel({ decision, history, actionsAvailable, onEditMute }) {
  const neverReviewed = decision.decidedAt === null;
  return (
    <Panel aria-labelledby="source-decision-heading">
      <h2 id="source-decision-heading">Operator decision</h2>
      <p>
        <StatusPill tone={decisionTone(decision.decision)}>
          {decisionLabel(decision.decision)}
        </StatusPill>
        {neverReviewed
          ? " Never reviewed."
          : ` Decided ${formatOperatorTimestamp(decision.decidedAt)} by ${decision.decidedBy}.`}
      </p>
      <p>
        Tags: {decision.tags.length === 0 ? "None" : decision.tags.join(", ")}
        {" · "}Note: {decision.note ?? "None"}
      </p>
      <p>
        Alert mute:{" "}
        {decision.mutedUntil === null ? "Not muted" : `Muted until ${decision.mutedUntil}`}
      </p>
      <Button intent="ghost" disabled={!actionsAvailable} onClick={onEditMute}>
        Set alert mute
      </Button>
      <h3>Decision history</h3>
      {history.length === 0 ? (
        <p>No operator decision has been recorded.</p>
      ) : (
        <ol>
          {history.map((entry) => (
            <li key={`${entry.at}:${entry.by}`}>
              {entry.at} · {entry.by} · {decisionLabel(entry.fromDecision)} to{" "}
              {decisionLabel(entry.toDecision)}
              {entry.tagsAdded.length > 0 ? ` · tags added: ${entry.tagsAdded.join(", ")}` : ""}
              {entry.tagsRemoved.length > 0
                ? ` · tags removed: ${entry.tagsRemoved.join(", ")}`
                : ""}
              {entry.noteChanged ? " · note changed" : ""}
            </li>
          ))}
        </ol>
      )}
    </Panel>
  );
}

function decisionLabel(decision) {
  if (decision === "third-party") return "Third-party";
  if (decision === "unauthorized") return "Unauthorised";
  return `${decision.slice(0, 1).toUpperCase()}${decision.slice(1)}`;
}

function decisionTone(decision) {
  if (decision === "approved" || decision === "third-party") return "success";
  if (decision === "unauthorized") return "ember";
  return "neutral";
}

function formatBoolean(value) {
  if (value === null) return "Not available";
  return value ? "Confirmed" : "Not confirmed";
}

function formatEpoch(value) {
  return formatOperatorTimestamp(new Date(value * 1_000).toISOString());
}

function formatAuth(results, mechanism) {
  if (results.length === 0) return "";
  return results
    .map((result) => {
      const identity = result.selector
        ? `${result.selector}.${result.domain}`
        : `${result.scope ?? mechanism}.${result.domain}`;
      return `${mechanism} ${identity}: ${result.result}`;
    })
    .join(", ");
}

function forwardingLabel(label) {
  if (label === "likely-forwarded") return "Likely forwarded traffic";
  if (label === "likely-unauthorised") return "Likely unauthorised traffic";
  return "Inconclusive forwarding pattern";
}
