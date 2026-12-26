import {
  Button,
  Input,
  StatusWord,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Textarea,
} from "@m7kni/ui";
import { useEffect, useId, useRef, useState } from "react";

import { formatOperatorTimestamp, Timestamp } from "../../client/presentation.jsx";
import { sourceDecisionLabel, sourceInclusionCopy } from "../../shared/operator-copy.ts";
import { SourceInclusionLegend } from "./source-inclusion-legend.jsx";

export default function SourceDrilldown({
  data,
  forwarding,
  evidence = null,
  actionsAvailable = true,
  busy = false,
  onAuthorize,
  onTag,
  onMarkForwarder,
  onForwardingDecision,
  decision = null,
  decisionHistory = [],
  historyHasMore = false,
  historyLoading = false,
  historyError = null,
  onLoadMoreHistory,
}) {
  const { source, history, selectors, labels } = data;
  const [activeTab, setActiveTab] = useState("evidence");
  const [contextEditorOpen, setContextEditorOpen] = useState(false);
  const [focusMute, setFocusMute] = useState(false);

  function openContextEditor(shouldFocusMute) {
    setFocusMute(shouldFocusMute);
    setContextEditorOpen(true);
    setActiveTab("operator-context");
  }

  return (
    <article
      aria-labelledby="source-heading"
      className="grid min-w-0 gap-6 text-ink"
      data-v2-detail="sources"
    >
      <header className="grid min-w-0 gap-4 border-b border-border pb-5 lg:grid-cols-[minmax(0,1fr)_auto] lg:items-start">
        <div className="grid min-w-0 gap-1">
          <p className={microLabelClass}>Source drilldown</p>
          <h1 className="break-all font-mono text-lg font-semibold text-ink" id="source-heading">
            {source.ip}
          </h1>
          <p className="mt-1 text-sm text-ink-soft">
            Full retained detail history. This view shows recent activity. Older reports remain
            available in the archive.
          </p>
          {decision === null ? null : <DecisionStatus decision={decision.decision} />}
        </div>
        <div aria-label="Source actions" className="flex flex-wrap gap-2" role="group">
          <Button
            disabled={
              !actionsAvailable ||
              busy ||
              typeof onAuthorize !== "function" ||
              decision === null ||
              decision.decision === "authorized"
            }
            onClick={() => onAuthorize?.(source.ip)}
            size="sm"
          >
            Mark authorized
          </Button>
          <Button
            disabled={!actionsAvailable || busy || typeof onTag !== "function" || decision === null}
            onClick={() =>
              onTag?.(source.ip, {
                mutedUntil: thirtyDaysFromNow(),
              })
            }
            size="sm"
            variant="outline"
          >
            Mute 30d
          </Button>
          <Button
            aria-controls="source-context-editor"
            aria-expanded={contextEditorOpen}
            disabled={!actionsAvailable || busy || typeof onTag !== "function" || decision === null}
            onClick={() =>
              contextEditorOpen ? setContextEditorOpen(false) : openContextEditor(false)
            }
            size="sm"
            variant="outline"
          >
            Add tag or note
          </Button>
          <Button
            disabled={
              !actionsAvailable ||
              busy ||
              typeof onMarkForwarder !== "function" ||
              decision === null ||
              decision.decision === "forwarder"
            }
            onClick={() => onMarkForwarder?.(source.ip)}
            size="sm"
            variant="outline"
          >
            Mark forwarder
          </Button>
        </div>
      </header>

      <Tabs className="min-w-0 flex-col" onValueChange={setActiveTab} value={activeTab}>
        <TabsList
          aria-label="Source detail views"
          className="w-full justify-start border-b border-border"
          variant="line"
        >
          <TabsTrigger
            aria-controls="source-evidence-panel"
            id="source-evidence-tab"
            value="evidence"
          >
            Evidence
          </TabsTrigger>
          <TabsTrigger
            aria-controls="source-authentication-panel"
            id="source-authentication-tab"
            value="authentication"
          >
            Authentication
          </TabsTrigger>
          <TabsTrigger
            aria-controls="source-operator-context-panel"
            id="source-operator-context-tab"
            value="operator-context"
          >
            Operator context
          </TabsTrigger>
        </TabsList>

        <TabsContent
          aria-labelledby="source-evidence-tab"
          className="min-w-0 grid gap-6"
          id="source-evidence-panel"
          keepMounted
          value="evidence"
        >
          <Enrichment source={source} />
          {!actionsAvailable ? (
            <p className={noteClass} role="note">
              Source decision actions are unavailable in this view.
            </p>
          ) : null}
          {evidence}
          <ForwardingPanel
            actionsAvailable={actionsAvailable && !busy}
            decision={decision}
            forwarding={forwarding}
            onDecision={onForwardingDecision}
            sourceIp={source.ip}
          />
        </TabsContent>

        <TabsContent
          aria-labelledby="source-authentication-tab"
          className="min-w-0 grid gap-6"
          id="source-authentication-panel"
          keepMounted
          value="authentication"
        >
          <SelectorEvidence selectors={selectors} />
          <AuthenticationHistory
            data={data}
            history={history}
            historyError={historyError}
            historyHasMore={historyHasMore}
            historyLoading={historyLoading}
            onLoadMoreHistory={onLoadMoreHistory}
            source={source}
          />
        </TabsContent>

        <TabsContent
          aria-labelledby="source-operator-context-tab"
          className="min-w-0 grid gap-6"
          id="source-operator-context-panel"
          keepMounted
          value="operator-context"
        >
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
                actionsAvailable={actionsAvailable && !busy && typeof onTag === "function"}
                decision={decision}
                history={decisionHistory}
                onEditMute={() => openContextEditor(true)}
              />
            </>
          )}
          <OperatorLabels labels={labels} />
        </TabsContent>
      </Tabs>
    </article>
  );
}

function Enrichment({ source }) {
  return (
    <section aria-labelledby="enrichment-heading" className="grid gap-3">
      <h2 className={sectionHeadingClass} id="enrichment-heading">
        Enrichment
      </h2>
      <dl className="grid divide-y divide-border border-y border-border sm:grid-cols-4 sm:divide-x sm:divide-y-0">
        <Fact label="Network">
          {source.asn === null ? "ASN unavailable" : `AS${source.asn}`}
          {source.networkOperator ? ` - ${source.networkOperator}` : ""}
        </Fact>
        <Fact label="PTR">{source.ptr ?? "Not available"}</Fact>
        <Fact label="Forward-confirmed DNS">{formatBoolean(source.fcrdnsOk)}</Fact>
        <Fact label="Observed">
          <Timestamp value={source.firstSeen} /> to <Timestamp value={source.lastSeen} />
        </Fact>
      </dl>
    </section>
  );
}

function Fact({ label, children }) {
  return (
    <div className="min-w-0 px-5 py-3 first:pl-0 last:pr-0">
      <dt className="text-xs text-ink-muted">{label}</dt>
      <dd className="mt-1 min-w-0 break-words text-sm text-ink">{children}</dd>
    </div>
  );
}

function OperatorLabels({ labels }) {
  return (
    <section aria-labelledby="labels-heading" className="grid gap-3 border-t border-border pt-5">
      <h2 className={sectionHeadingClass} id="labels-heading">
        Operator context
      </h2>
      {labels.length === 0 ? (
        <p className="text-sm text-ink-soft">No operator tags or notes have been recorded.</p>
      ) : (
        <ul className="grid divide-y divide-border border-y border-border text-sm text-ink-soft">
          {labels.map((label) => (
            <li className="py-3" key={label.label}>
              <strong className="text-ink">{label.label}</strong>
              {label.note ? ` - ${label.note}` : ""}
              <small className="ml-2 text-xs text-ink-muted">
                Updated <Timestamp value={label.updatedAt} />
              </small>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function SelectorEvidence({ selectors }) {
  return (
    <section aria-labelledby="selectors-heading" className="grid gap-3">
      <h2 className={sectionHeadingClass} id="selectors-heading">
        DKIM selectors seen from this source
      </h2>
      {selectors.length === 0 ? (
        <p className="text-sm text-ink-soft">
          No selector was reported in the retained detail window.
        </p>
      ) : (
        <ul className="grid divide-y divide-border border-y border-border text-sm text-ink-soft">
          {selectors.map((selector) => (
            <li className="py-3" key={`${selector.domain}:${selector.selector}`}>
              <strong className="font-mono text-ink">{selector.selector}</strong> for{" "}
              <span className="font-mono text-ink">{selector.domain}</span> -{" "}
              {selector.results.join(", ")} - {formatEpoch(selector.firstSeen)} to{" "}
              {formatEpoch(selector.lastSeen)}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function AuthenticationHistory({
  data,
  source,
  history,
  historyHasMore,
  historyLoading,
  historyError,
  onLoadMoreHistory,
}) {
  return (
    <section aria-labelledby="history-heading" className="grid min-w-0 gap-3">
      <h2 className={sectionHeadingClass} id="history-heading">
        Authentication history
      </h2>
      <SourceInclusionLegend />
      {data.detailTruncated ? (
        <p className={noteClass} role="note">
          This view shows the newest 100 retained detail rows. Use the filtered export path for a
          larger bounded extract.
        </p>
      ) : null}
      <div
        aria-label="Scrollable source authentication history"
        className="w-full max-w-full min-w-0 overflow-x-auto focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
        role="region"
        tabIndex={0}
      >
        <table className="w-full min-w-[64rem] border-collapse text-sm text-ink-soft">
          <caption className="sr-only">Retained report rows for {source.ip}</caption>
          <thead className="sticky top-0 bg-surface">
            <tr>
              {[
                "Period",
                "Domain",
                "Messages",
                sourceInclusionCopy.label,
                "Aligned DKIM",
                "Aligned SPF",
                "Raw authentication",
                "Override reason",
              ].map((heading) => (
                <th className={tableHeadClass} key={heading} scope="col">
                  {heading}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {history.map((point) => (
              <tr className="border-b border-border hover:bg-hover" key={point.rowId}>
                <th
                  className={`${tableCellClass} text-left font-mono text-xs font-normal`}
                  scope="row"
                >
                  {formatEpoch(point.periodStart)} - {formatEpoch(point.periodEnd)}
                </th>
                <th
                  className={`${tableCellClass} text-left font-mono text-xs font-normal`}
                  scope="row"
                >
                  {point.policyDomain}
                </th>
                <td className={`${tableCellClass} font-mono tabular-nums`}>{point.messageCount}</td>
                <td
                  className={tableCellClass}
                  data-report-inclusion-origin={point.inclusionOrigin ?? "unavailable"}
                >
                  {inclusionOriginLabel(point.inclusionOrigin)}
                </td>
                <td className={tableCellClass}>{point.dkimEvaluated}</td>
                <td className={tableCellClass}>{point.spfEvaluated}</td>
                <td className={tableCellClass}>
                  {formatAuth(point.dkimAuthResults, "DKIM")}
                  {point.dkimAuthResults.length > 0 && point.spfAuthResults.length > 0 ? "; " : ""}
                  {formatAuth(point.spfAuthResults, "SPF")}
                </td>
                <td className={tableCellClass}>
                  {point.overrideReasons.length === 0
                    ? "None reported"
                    : point.overrideReasons.map((reason) => (
                        <span className="block" key={`${reason.value}:${reason.comment ?? ""}`}>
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
        <Button
          className="w-fit"
          disabled={historyLoading}
          onClick={() => onLoadMoreHistory?.()}
          size="sm"
        >
          {historyLoading ? "Loading older observations..." : "Load older observations"}
        </Button>
      ) : null}
      {historyError ? (
        <p
          className="border-l-2 border-fail bg-surface px-6 py-4 text-sm text-ink-soft"
          role="alert"
        >
          Older observations could not be loaded. Use the button to retry.
        </p>
      ) : null}
    </section>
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
    return { field: "tags", error: "Use no more than 16 tags." };
  }
  if (noteText.length > 1000) {
    return { field: "note", error: "Keep the note to 1,000 characters or fewer." };
  }
  const note = noteText.trim();
  const mutedUntil = normalizedMuteTimestamp(mutedUntilText);
  if (mutedUntil === undefined) {
    return { field: "mutedUntil", error: "Choose a valid mute end time or clear the field." };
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
  const errorId = useId();
  const muteInput = useRef(null);
  const errorAttributes = (field) =>
    error?.field === field ? { "aria-invalid": true, "aria-describedby": errorId } : {};

  useEffect(() => {
    if (focusMute) muteInput.current?.focus();
  }, [focusMute]);

  function submit(event) {
    event.preventDefault();
    const normalized = normalizeSourceContext(tagsText, noteText, mutedUntilText);
    if (normalized.error !== undefined) {
      setError(normalized);
      return;
    }
    setError(null);
    onSave(normalized.patch);
  }

  return (
    <form
      aria-labelledby="source-context-editor-heading"
      className="grid gap-4 border-y border-border bg-surface px-6 py-4"
      hidden={hidden}
      id="source-context-editor"
      onSubmit={submit}
    >
      <h2 className={sectionHeadingClass} id="source-context-editor-heading">
        Tag or annotate this source
      </h2>
      <Field
        controlId="source-tags"
        label="Tags"
        hint="Comma-separated. Tags are saved lowercase and deduplicated; maximum 16."
      >
        <Input
          autoComplete="off"
          className="h-7 min-h-0"
          id="source-tags"
          name="source-tags"
          {...errorAttributes("tags")}
          onChange={(event) => setTagsText(event.currentTarget.value)}
          value={tagsText}
        />
      </Field>
      <Field
        controlId="source-muted-until"
        label="Mute alerts until"
        hint="Leave blank for not muted. Muting suppresses alerts, never source data."
      >
        <Input
          className="h-7 min-h-0"
          id="source-muted-until"
          name="source-muted-until"
          {...errorAttributes("mutedUntil")}
          onChange={(event) => setMutedUntilText(event.currentTarget.value)}
          ref={muteInput}
          type="datetime-local"
          value={mutedUntilText}
        />
      </Field>
      <Button
        className="w-fit"
        onClick={() => setMutedUntilText("")}
        size="sm"
        type="button"
        variant="ghost"
      >
        Clear mute
      </Button>
      <Field
        controlId="source-note"
        label="Operator note"
        hint={`${String(noteText.length)} of 1,000 characters.`}
      >
        <Textarea
          autoComplete="off"
          className="min-h-20"
          id="source-note"
          maxLength={1000}
          name="source-note"
          {...errorAttributes("note")}
          onChange={(event) => setNoteText(event.currentTarget.value)}
          value={noteText}
        />
      </Field>
      {error === null ? null : (
        <p className="text-sm text-fail" id={errorId} role="alert">
          {error.error}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" type="submit">
          Save context
        </Button>
        <Button onClick={onCancel} size="sm" type="button" variant="ghost">
          Cancel
        </Button>
      </div>
    </form>
  );
}

function Field({ controlId, label, hint, children }) {
  return (
    <label className="grid gap-1 text-xs text-ink-muted" htmlFor={controlId}>
      <span>{label}</span>
      {children}
      <small className="text-xs text-ink-muted">{hint}</small>
    </label>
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
    <section aria-labelledby="forwarding-heading" className={findingRegionClass}>
      <p className={microLabelClass}>Heuristic, not certainty</p>
      <h2 className={sectionHeadingClass} id="forwarding-heading">
        {forwardingLabel(forwarding.label)}
      </h2>
      <p className="mt-1 text-sm text-ink-soft">
        Confidence: <strong>{forwarding.confidence}</strong>. Most failure traffic is forwarding,
        not attack, so the two patterns are kept separate and the evidence is shown.
      </p>
      <ul className="mt-3 grid gap-1 pl-5 text-sm text-ink-soft">
        {forwarding.signals.map((signal) => (
          <li key={signal}>{signal}</li>
        ))}
      </ul>
      <p className="mt-3 font-mono text-xs text-ink-muted">
        Likely forwarded: {forwarding.likelyForwardedMessages} messages. Likely unauthorised:{" "}
        {forwarding.likelyUnauthorisedMessages} messages.
      </p>
      <div className="mt-4 flex flex-wrap gap-2">
        <Button
          disabled={
            !actionsAvailable ||
            typeof onDecision !== "function" ||
            decision === null ||
            decision.forwardingVerdict === "confirmed"
          }
          onClick={() => onDecision?.(sourceIp, "confirmed")}
          size="sm"
          variant="outline"
        >
          Confirm classification
        </Button>
        <Button
          disabled={
            !actionsAvailable ||
            typeof onDecision !== "function" ||
            decision === null ||
            decision.forwardingVerdict === "rejected"
          }
          onClick={() => onDecision?.(sourceIp, "rejected")}
          size="sm"
          variant="outline"
        >
          Reject classification
        </Button>
      </div>
    </section>
  );
}

function DecisionPanel({ decision, history, actionsAvailable, onEditMute }) {
  const neverReviewed = decision.decidedAt === null;
  return (
    <section aria-labelledby="source-decision-heading" className="grid gap-3">
      <h2 className={sectionHeadingClass} id="source-decision-heading">
        Operator decision
      </h2>
      <div>
        <DecisionStatus decision={decision.decision} />
        <p className="mt-1 text-sm text-ink-soft">
          {neverReviewed
            ? "Never reviewed."
            : `Decided ${formatOperatorTimestamp(decision.decidedAt)} by ${decision.decidedBy}.`}
        </p>
      </div>
      <p className="text-sm text-ink-soft">
        Tags: {decision.tags.length === 0 ? "None" : decision.tags.join(", ")} - Note:{" "}
        {decision.note ?? "None"}
      </p>
      <p className="text-sm text-ink-soft">
        Alert mute:{" "}
        {decision.mutedUntil === null ? "Not muted" : `Muted until ${decision.mutedUntil}`}
      </p>
      <Button
        className="w-fit"
        disabled={!actionsAvailable}
        onClick={onEditMute}
        size="sm"
        variant="ghost"
      >
        Set alert mute
      </Button>
      <h3 className="text-sm font-semibold text-ink">Decision history</h3>
      {history.length === 0 ? (
        <p className="text-sm text-ink-soft">No operator decision has been recorded.</p>
      ) : (
        <ol className="grid divide-y divide-border border-y border-border text-sm text-ink-soft">
          {history.map((entry) => (
            <li className="py-3" key={`${entry.at}:${entry.by}`}>
              {entry.at} - {entry.by} - {sourceDecisionLabel(entry.fromDecision)} to{" "}
              {sourceDecisionLabel(entry.toDecision)}
              {entry.tagsAdded.length > 0 ? ` - tags added: ${entry.tagsAdded.join(", ")}` : ""}
              {entry.tagsRemoved.length > 0
                ? ` - tags removed: ${entry.tagsRemoved.join(", ")}`
                : ""}
              {entry.noteChanged ? " - note changed" : ""}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

function DecisionStatus({ decision }) {
  const status = decisionStatus(decision);
  if (status === null) {
    return <StatusWord status="info" label={sourceDecisionLabel("uncategorized")} />;
  }
  return <StatusWord note={sourceDecisionLabel(decision)} status={status} />;
}

function decisionStatus(decision) {
  if (decision === "authorized" || decision === "forwarder") return "ok";
  if (decision === "unauthorized") return "fail";
  return null;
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

const microLabelClass = "font-mono text-2xs font-medium tracking-label text-ink-muted uppercase";
const sectionHeadingClass = "text-md font-semibold text-ink";
const findingRegionClass = "border-l-2 border-strong bg-surface px-6 py-4";
const noteClass = "border-l-2 border-strong bg-surface px-6 py-4 text-sm text-ink-soft";
const tableHeadClass =
  "h-8 border-b border-border px-2 text-left text-xs font-medium text-ink-muted";
const tableCellClass = "px-2 py-3 align-top text-sm text-ink";
