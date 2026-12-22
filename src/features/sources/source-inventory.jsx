import { Button, Checkbox, Meter, StatusWord } from "@m7kni/ui";

import * as PhoneTable from "../../client/phone-table.jsx";
import { formatOperatorTimestamp } from "../../client/presentation.jsx";
import {
  networkSourceCopy,
  sourceDecisionLabel,
  sourceInclusionCopy,
} from "../../shared/operator-copy.ts";
import { SourceInclusionLegend } from "./source-inclusion-legend.jsx";
import { availableAsnFilters, groupSourcesByAsn } from "./model";

const controlClass =
  "h-7 min-h-0 min-w-0 rounded-sm border border-strong bg-raised px-2 py-0 font-mono text-xs text-ink focus-visible:border-primary focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none";
const tableClass = "w-full min-w-[68rem] border-collapse text-sm text-ink-soft";
const tableHeadClass =
  "h-8 border-b border-border bg-surface px-2 text-left text-xs font-medium text-ink-muted";
const tableCellClass = "border-b border-border px-2 py-3 align-top text-sm text-ink";

export function NamedSourceInventory({ entities, onDecision, busyKey = null }) {
  if (entities.length === 0) {
    return (
      <section className="border-l-2 border-strong bg-surface px-6 py-4" role="status">
        <h2 className="text-sm font-semibold text-ink">No sending sources observed</h2>
        <p className="mt-1 text-sm text-ink-soft">
          Named sources appear after report observations have been attributed.
        </p>
      </section>
    );
  }

  const maxVolume = Math.max(...entities.map((entity) => entity.messageCount), 1);
  return (
    <section aria-labelledby="source-entity-heading" className="grid min-w-0 gap-6">
      <header className="grid min-w-0 gap-1">
        <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
          Sending infrastructure
        </p>
        <h1 className="text-lg font-semibold text-ink" id="source-entity-heading">
          Sending sources
        </h1>
        <p className="mt-1 text-sm text-ink-soft">
          One row represents one attributed sending service. Addresses remain evidence beneath it.
        </p>
      </header>

      <SourceInclusionLegend />
      <div
        aria-label="Scrollable sending sources"
        className="phone-list relative w-full max-w-full min-w-0 overflow-x-auto focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
        data-v2-list="sources"
        role="region"
        tabIndex={0}
      >
        <PhoneTable.Table aria-label="Named sending sources" className={tableClass}>
          <PhoneTable.Head className="sticky top-0 bg-surface">
            <PhoneTable.Row>
              {[
                "Source",
                "Addresses",
                "Compliance",
                "Volume",
                sourceInclusionCopy.label,
                "Status",
                "Decision",
              ].map((label) => (
                <PhoneTable.Heading className={tableHeadClass} key={label} scope="col">
                  {label}
                </PhoneTable.Heading>
              ))}
            </PhoneTable.Row>
          </PhoneTable.Head>
          <PhoneTable.Body>
            {entities.map((entity) => {
              const status = entityStatus(entity);
              return (
                <PhoneTable.Row className="hover:bg-hover" key={entity.key}>
                  <PhoneTable.Cell className={`${tableCellClass} pl-6`}>
                    <strong className="font-semibold text-ink">{entity.name}</strong>
                    <span className="mt-1 block text-xs text-ink-muted">
                      {attributionLabel(entity)}
                    </span>
                    {entity.weak ? (
                      <span className="mt-1 block text-xs text-ink-muted">
                        {networkSourceCopy.explanation}
                      </span>
                    ) : null}
                    {entity.decisionConflict === null ? null : (
                      <span className="mt-2 block border-l-2 border-warn pl-2 text-xs text-ink-soft">
                        {entity.decisionConflict}
                      </span>
                    )}
                    {entity.proposedDecision === "forwarder" && entity.decision !== "forwarder" ? (
                      <span className="mt-2 block text-xs text-ink-muted">
                        System proposal: forwarder. Review or override this proposal.
                      </span>
                    ) : null}
                  </PhoneTable.Cell>
                  <PhoneTable.Cell className={tableCellClass}>
                    <AddressEvidence entity={entity} />
                  </PhoneTable.Cell>
                  <PhoneTable.Cell
                    className={`phone-list-pair ${tableCellClass} font-mono tabular-nums`}
                  >
                    <PhoneTable.Label>Compliance</PhoneTable.Label>
                    <span>
                      {entity.compliancePercent === null
                        ? "No messages"
                        : `${entity.compliancePercent}%`}
                    </span>
                  </PhoneTable.Cell>
                  <PhoneTable.Cell className={`phone-list-pair ${tableCellClass}`}>
                    <PhoneTable.Label>Volume</PhoneTable.Label>
                    <span className="inline-flex items-center gap-2 max-md:flex-wrap">
                      <Meter
                        aria-hidden="true"
                        className="[&>span:last-child]:sr-only"
                        failAt={Number.POSITIVE_INFINITY}
                        max={maxVolume}
                        value={entity.messageCount}
                      />
                      <span className="font-mono tabular-nums">
                        {messageLabel(entity.messageCount)}
                      </span>
                    </span>
                  </PhoneTable.Cell>
                  <PhoneTable.Cell className={tableCellClass}>
                    <InclusionOriginSummary
                      origins={entity.authenticityOrigins}
                      subject={entity.name}
                    />
                  </PhoneTable.Cell>
                  <PhoneTable.Cell className={tableCellClass}>
                    <PhoneTable.Label>Status</PhoneTable.Label>
                    <StatusWord
                      data-v2-status-word="source"
                      note={status.note}
                      status={status.status}
                    />
                  </PhoneTable.Cell>
                  <PhoneTable.Cell className={`${tableCellClass} pr-6`}>
                    <label className="grid gap-1 text-xs text-ink-muted">
                      <span>Decision</span>
                      <select
                        aria-label={`Decision for ${entity.name}`}
                        className={controlClass}
                        disabled={busyKey === entity.key}
                        onChange={(event) => onDecision?.(entity.key, event.target.value)}
                        value={entity.decision}
                      >
                        <option value="uncategorized">Uncategorized - review queue</option>
                        {["authorized", "unauthorized", "forwarder", "suspicious"].map((value) => (
                          <option key={value} value={value}>
                            {sourceDecisionLabel(value)}
                          </option>
                        ))}
                      </select>
                    </label>
                  </PhoneTable.Cell>
                </PhoneTable.Row>
              );
            })}
          </PhoneTable.Body>
        </PhoneTable.Table>
      </div>
    </section>
  );
}

function AddressEvidence({ entity }) {
  return (
    <details open={entity.showAddressesByDefault}>
      <summary className="cursor-pointer text-sm font-medium text-ink focus-visible:rounded-sm focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none">
        {entity.addresses.length} {entity.addresses.length === 1 ? "address" : "addresses"}
      </summary>
      <ul className="mt-2 grid gap-3">
        {entity.addresses.map((address) => (
          <li className="grid gap-1 border-l border-border pl-3" key={address.ip}>
            <a
              className="w-fit font-mono text-xs font-medium text-ink underline decoration-strong underline-offset-2"
              href={`/sources/${encodeURIComponent(address.ip)}`}
            >
              <code>{address.ip}</code>
            </a>
            <span className="text-xs text-ink-muted">
              {address.ptr ?? "No PTR"}
              {address.asn === null || address.asn === undefined ? "" : ` - AS${address.asn}`}
              {address.networkOperator ? ` - ${address.networkOperator}` : ""}
            </span>
            <span className="text-xs text-ink-muted">
              {messageLabel(address.messageCount)}
              {Number.isSafeInteger(address.passingMessages)
                ? ` - ${messageLabel(address.passingMessages)} passing`
                : ""}
              {address.lastSeen === null ? "" : ` - last seen ${formatDate(address.lastSeen)}`}
            </span>
            <InclusionOriginSummary
              origins={address.authenticityOrigins}
              subject={address.ip}
              compact
            />
          </li>
        ))}
      </ul>
      {entity.attribution === "unresolved" ? (
        <p className="mt-2 text-xs text-ink-muted">
          You can still review each address and record its own decision.
        </p>
      ) : null}
    </details>
  );
}

export default function SourceInventory({
  sources,
  truncated = false,
  selectedAsn = /** @type {import("./model").AsnFilter} */ ("all"),
  onAsnChange,
  selectedSourceIps = [],
  onSelectionChange,
  onBulkDecision,
  busy = false,
}) {
  const filters = availableAsnFilters(sources);
  const groups = groupSourcesByAsn(sources, selectedAsn);

  return (
    <section aria-labelledby="source-inventory-heading" className="grid min-w-0 gap-6 text-ink">
      <header className="grid min-w-0 gap-4 md:grid-cols-[minmax(0,1fr)_auto] md:items-end">
        <div className="grid gap-1">
          <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
            Sending infrastructure
          </p>
          <h1 className="text-lg font-semibold text-ink" id="source-inventory-heading">
            Sources by network
          </h1>
          <p className="mt-1 text-sm text-ink-soft">
            Group related sending addresses by ASN, then open a source to inspect its retained
            history and authentication evidence.
          </p>
        </div>
        <label className="grid gap-1 text-xs text-ink-muted">
          <span>Network filter</span>
          <select
            aria-label="Filter sources by ASN"
            className={controlClass}
            name="source-network-filter"
            onChange={(event) => onAsnChange?.(parseAsnFilter(event.target.value))}
            value={String(selectedAsn)}
          >
            {filters.map((filter) => (
              <option key={String(filter)} value={String(filter)}>
                {filterLabel(filter, sources)}
              </option>
            ))}
          </select>
        </label>
      </header>

      {truncated ? (
        <p
          className="border-l-2 border-strong bg-surface px-6 py-4 text-sm text-ink-soft"
          role="note"
        >
          Showing the first 100 sources. This inventory is truncated; use the filtered source export
          for a larger bounded extract.
        </p>
      ) : null}

      {groups.length === 0 ? (
        <section className="border-l-2 border-strong bg-surface px-6 py-4" role="status">
          <h2 className="text-sm font-semibold text-ink">No sources in this network</h2>
          <p className="mt-1 text-sm text-ink-soft">
            Choose another ASN or show all observed sources.
          </p>
        </section>
      ) : (
        <>
          <SourceInclusionLegend />
          {onBulkDecision === undefined ? null : (
            <div
              aria-label="Bulk source actions"
              className="flex flex-wrap items-center gap-2 border-y border-border bg-surface px-6 py-3"
            >
              <strong className="mr-auto text-sm text-ink">
                {selectedSourceIps.length} source
                {selectedSourceIps.length === 1 ? "" : "s"} selected
              </strong>
              <Button
                disabled={busy || selectedSourceIps.length === 0}
                onClick={() => onBulkDecision(selectedSourceIps, "authorized")}
                size="sm"
              >
                Mark selected authorized
              </Button>
              <Button
                disabled={busy || selectedSourceIps.length === 0}
                onClick={() => onBulkDecision(selectedSourceIps, "forwarder")}
                size="sm"
                variant="outline"
              >
                Mark selected forwarder
              </Button>
            </div>
          )}
          {groups.map((group) => (
            <NetworkGroup
              busy={busy}
              group={group}
              key={group.key}
              onSelectionChange={onSelectionChange}
              selectedSourceIps={selectedSourceIps}
            />
          ))}
        </>
      )}
    </section>
  );
}

function NetworkGroup({ group, busy, selectedSourceIps, onSelectionChange }) {
  const label = group.asn === null ? "the unenriched group" : `AS${group.asn}`;
  const maxVolume = Math.max(...group.sources.map((source) => source.messageCount), 1);
  return (
    <section aria-labelledby={`source-group-${group.key}`} className="grid min-w-0 gap-2">
      <h2 className="text-sm font-semibold text-ink" id={`source-group-${group.key}`}>
        {group.asn === null ? "ASN unavailable" : `AS${group.asn}`}
        {group.networkOperator ? ` - ${group.networkOperator}` : ""}
      </h2>
      <p className="text-xs text-ink-muted">
        {group.sources.length} source{group.sources.length === 1 ? "" : "s"} -{" "}
        {formatMessageCount(group.messageCount)} messages
      </p>
      <div
        aria-label={`Scrollable sources in ${label}`}
        className="relative w-full max-w-full min-w-0 overflow-x-auto focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
        role="region"
        tabIndex={0}
      >
        <table aria-label={`Sources in ${label}`} className="w-full min-w-[56rem] border-collapse">
          <thead className="sticky top-0 bg-surface">
            <tr>
              {onSelectionChange === undefined ? null : (
                <th className={`${tableHeadClass} pl-6`} scope="col">
                  Select
                </th>
              )}
              {["Source", "PTR", "Observed", "Volume", sourceInclusionCopy.label, "Status"].map(
                (heading) => (
                  <th className={tableHeadClass} key={heading} scope="col">
                    {heading}
                  </th>
                ),
              )}
            </tr>
          </thead>
          <tbody>
            {group.sources.map((source) => {
              const status = sourceStatus(source);
              return (
                <tr className="hover:bg-hover" key={source.ip}>
                  {onSelectionChange === undefined ? null : (
                    <td className={`${tableCellClass} pl-6`}>
                      <Checkbox
                        aria-label={`Select ${source.ip}`}
                        checked={selectedSourceIps.includes(source.ip)}
                        disabled={busy}
                        onCheckedChange={(checked) =>
                          onSelectionChange(source.ip, checked === true)
                        }
                      />
                    </td>
                  )}
                  <td
                    className={`${tableCellClass} ${onSelectionChange === undefined ? "pl-6" : ""}`}
                  >
                    <a
                      className="font-mono text-xs font-medium text-ink underline decoration-strong underline-offset-2"
                      href={`/sources/${encodeURIComponent(source.ip)}`}
                    >
                      <code>{source.ip}</code>
                    </a>
                  </td>
                  <td className={`${tableCellClass} text-xs text-ink-muted`}>
                    {source.ptr ?? "No PTR record"}
                  </td>
                  <td className={`${tableCellClass} font-mono text-xs text-ink-muted`}>
                    {formatDate(source.firstSeen)} - {formatDate(source.lastSeen)}
                  </td>
                  <td className={tableCellClass}>
                    <span className="inline-flex items-center gap-2">
                      <Meter
                        aria-hidden="true"
                        className="[&>span:last-child]:sr-only"
                        failAt={Number.POSITIVE_INFINITY}
                        max={maxVolume}
                        value={source.messageCount}
                      />
                      <span className="font-mono text-xs tabular-nums">
                        {formatMessageCount(source.messageCount)} messages - last seen{" "}
                        {formatDate(source.lastSeen)}
                      </span>
                    </span>
                  </td>
                  <td className={tableCellClass}>
                    <InclusionOriginSummary
                      origins={source.authenticityOrigins}
                      subject={source.ip}
                      compact
                    />
                  </td>
                  <td className={`${tableCellClass} pr-6`}>
                    <StatusWord note={status.label} status={status.status} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function parseAsnFilter(value) {
  if (value === "all" || value === "unenriched") return value;
  return Number(value);
}

function filterLabel(filter, sources) {
  if (filter === "all") return "All networks";
  if (filter === "unenriched") return "ASN unavailable";
  const source = sources.find((candidate) => candidate.asn === filter);
  return `AS${filter}${source?.networkOperator ? ` - ${source.networkOperator}` : ""}`;
}

/** @returns {{label:string,status:"ok"|"warn"}} */
function sourceStatus(source) {
  return source.automaticClassification === "authorised-sender"
    ? { label: "Aligned", status: "ok" }
    : { label: "Needs review", status: "warn" };
}

/** @returns {{note:string,status:"ok"|"warn"|"fail"}} */
function entityStatus(entity) {
  if (entity.decisionConflict !== null) return { status: "warn", note: "Decision conflict" };
  if (entity.decision === "authorized" || entity.decision === "forwarder") {
    return { status: "ok", note: sourceDecisionLabel(entity.decision) };
  }
  if (entity.decision === "unauthorized" || entity.decision === "suspicious") {
    return { status: "fail", note: sourceDecisionLabel(entity.decision) };
  }
  if (entity.proposedDecision === "forwarder") {
    return { status: "warn", note: "Forwarder proposal" };
  }
  return { status: "warn", note: "Needs review" };
}

function formatMessageCount(value) {
  return Number(value).toLocaleString("en-GB");
}

function formatDate(value) {
  return formatOperatorTimestamp(value);
}

function messageLabel(value) {
  return `${formatMessageCount(value)} ${value === 1 ? "message" : "messages"}`;
}

function attributionLabel(entity) {
  const weak = entity.weak ? " - weak attribution, not cached" : "";
  if (entity.attribution === "catalogue") return `Catalogue attribution${weak}`;
  if (entity.attribution === "ptr-base-domain") return `Reverse-DNS base domain${weak}`;
  if (entity.attribution === "asn-weak") return "Weak ASN-derived attribution - not cached";
  return "Unidentified address";
}

function InclusionOriginSummary({ origins, subject, compact = false }) {
  if (!isInclusionOriginCounts(origins)) {
    return (
      <>
        {compact ? null : <PhoneTable.Label>{sourceInclusionCopy.label}</PhoneTable.Label>}
        <span className="text-xs text-ink-muted">Unavailable</span>
      </>
    );
  }
  return (
    <div
      aria-label={`${subject} ${sourceInclusionCopy.label.toLowerCase()}`}
      className="grid gap-1 text-xs text-ink-muted"
      data-report-inclusion-origins=""
      role="group"
    >
      {compact ? null : (
        <strong className="font-medium text-ink-soft">{sourceInclusionCopy.label}</strong>
      )}
      <dl className="grid gap-1">
        <div>
          <dt className="inline">Authentically included: </dt>
          <dd className="inline font-mono tabular-nums">
            {messageLabel(origins.authenticallyIncluded)}
          </dd>
        </div>
        <div>
          <dt className="inline">Operator included: </dt>
          <dd className="inline font-mono tabular-nums">
            {messageLabel(origins.operatorIncluded)}
          </dd>
        </div>
        <div>
          <dt className="inline">Unassessed: </dt>
          <dd className="inline font-mono tabular-nums">{messageLabel(origins.unassessed)}</dd>
        </div>
      </dl>
    </div>
  );
}

function isInclusionOriginCounts(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    Number.isSafeInteger(value.authenticallyIncluded) &&
    value.authenticallyIncluded >= 0 &&
    Number.isSafeInteger(value.operatorIncluded) &&
    value.operatorIncluded >= 0 &&
    Number.isSafeInteger(value.unassessed) &&
    value.unassessed >= 0
  );
}
