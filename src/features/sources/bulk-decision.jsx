import { Button } from "@m7kni/ui";

import { AlertDialog, closeAlertDialog } from "../../client/alert-dialog.jsx";
import {
  bulkDecisionEffects,
  networkSourceCopy,
  sourceDecisionLabel,
} from "../../shared/operator-copy.ts";

const actions = [
  { decision: "authorized", label: "Mark selected authorized", variant: "default" },
  { decision: "forwarder", label: "Mark selected forwarder", variant: "outline" },
  { decision: "unauthorized", label: "Mark selected unauthorized", variant: "destructive" },
];

/** "2 named sources and 1 address" */
export function selectionLabel({ sources, addresses }) {
  const parts = [];
  if (sources > 0) parts.push(`${sources} named ${sources === 1 ? "source" : "sources"}`);
  if (addresses > 0) parts.push(`${addresses} ${addresses === 1 ? "address" : "addresses"}`);
  return parts.length === 0 ? "Nothing" : parts.join(" and ");
}

export function BulkDecisionBar({ selected, busy, onDecide, onClear }) {
  const empty = selected.sources.length + selected.addresses.length === 0;
  return (
    <div
      aria-label="Bulk source actions"
      className={`flex flex-wrap items-center gap-2 border-y border-border bg-surface px-4 py-3 ${
        empty ? "" : "sticky bottom-0 z-10 shadow-sm"
      }`}
      data-bulk-source-actions=""
      role="group"
    >
      <p aria-live="polite" className="mr-auto text-sm font-semibold text-ink max-md:w-full">
        {empty
          ? "Select sources or addresses to decide on several at once"
          : `${selectionLabel({
              sources: selected.sources.length,
              addresses: selected.addresses.length,
            })} selected`}
      </p>
      {empty
        ? null
        : actions.map(({ decision, label, variant }) => (
            <Button
              disabled={busy}
              key={decision}
              onClick={() => onDecide(decision)}
              size="sm"
              variant={/** @type {"default"|"outline"|"destructive"} */ (variant)}
            >
              {label}
            </Button>
          ))}
      {empty ? null : (
        <Button disabled={busy} onClick={onClear} size="sm" variant="ghost">
          Clear selection
        </Button>
      )}
    </div>
  );
}

export function BulkDecisionDialog({ decision, selected, busy, onCancel, onConfirm }) {
  const { sources, addresses } = selected;
  const word = sourceDecisionLabel(decision);
  const what = selectionLabel({ sources: sources.length, addresses: addresses.length });
  return (
    <AlertDialog
      busy={busy}
      critical
      describedBy="bulk-decision-effect"
      labelledBy="bulk-decision-heading"
      onClose={onCancel}
    >
      <div className="grid gap-3 p-4 sm:p-5">
        <h2 className="text-md font-semibold text-ink" id="bulk-decision-heading">
          Mark {what} as {word}?
        </h2>
        <p className="text-sm text-ink-soft" id="bulk-decision-effect">
          {bulkDecisionEffects[decision]}
          {sources.length === 0 ? "" : ` ${bulkDecisionEffects.addressWins}`}
        </p>
        <ul
          aria-label="What will change"
          className="grid max-h-64 divide-y divide-border overflow-y-auto border-y border-border text-sm focus-visible:outline-2 focus-visible:outline-ring"
          // Long lists scroll, so the keyboard must be able to reach them.
          tabIndex={0}
        >
          {sources.map((source) => (
            <li className="grid gap-1 py-2" key={source.key}>
              <strong className="font-semibold wrap-anywhere text-ink">{source.name}</strong>
              <span className="text-xs text-ink-muted">
                Named source - now {sourceDecisionLabel(source.decision)}
              </span>
              {source.weak && decision === "authorized" ? (
                <span className="border-l-2 border-warn pl-2 text-xs text-ink-soft">
                  {networkSourceCopy.bulkNote}
                </span>
              ) : null}
            </li>
          ))}
          {addresses.map((address) => (
            <li className="grid gap-1 py-2" key={address.ip}>
              <code className="font-semibold wrap-anywhere text-ink">{address.ip}</code>
              <span className="text-xs text-ink-muted">
                Address of {address.sourceName}
                {address.decision === undefined
                  ? ""
                  : ` - now ${sourceDecisionLabel(address.decision)}`}
              </span>
            </li>
          ))}
        </ul>
        <div className="flex flex-wrap justify-end gap-2">
          <Button
            data-dialog-initial-focus
            disabled={busy}
            onClick={(event) => closeAlertDialog(event, onCancel)}
            variant="outline"
          >
            Cancel
          </Button>
          <Button
            disabled={busy}
            onClick={onConfirm}
            variant={decision === "unauthorized" ? "destructive" : "default"}
          >
            {busy ? "Saving..." : `Mark ${sources.length + addresses.length} as ${word}`}
          </Button>
        </div>
      </div>
    </AlertDialog>
  );
}

/** Says exactly what was stored, what was not, and what is not known. */
export function bulkDecisionFeedback(outcome, decision, nameOf) {
  const { applied, rejected, unconfirmed } = outcome;
  const total = applied.length + rejected.length + unconfirmed.length;
  const word = sourceDecisionLabel(decision);
  if (applied.length === total) {
    const count = (kind) => applied.filter((item) => item.kind === kind).length;
    return {
      outcome: "success",
      message: `${selectionLabel({ sources: count("source"), addresses: count("address") })} marked as ${word}.`,
    };
  }
  const list = (items) =>
    items.map((item) => `${nameOf(item)} (${String(item.reason).replace(/\.$/u, "")})`).join(", ");
  return {
    outcome: "failure",
    message: [
      `${applied.length} of ${total} marked as ${word}.`,
      rejected.length === 0 ? "" : `Not changed: ${list(rejected)}.`,
      unconfirmed.length === 0
        ? ""
        : `Not confirmed, so check the current decision before you try again: ${list(unconfirmed)}.`,
    ]
      .filter(Boolean)
      .join(" "),
  };
}
