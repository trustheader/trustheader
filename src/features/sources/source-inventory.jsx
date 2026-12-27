import { useMemo, useRef, useState } from "react";
import { buttonVariants, Checkbox, Meter, StatusWord } from "@m7kni/ui";

import * as PhoneTable from "../../client/phone-table.jsx";
import { formatOperatorTimestamp } from "../../client/presentation.jsx";
import { EmptySurface } from "../../client/shell-primitives.jsx";
import {
  networkSourceCopy,
  sourceDecisionLabel,
  sourceInclusionCopy,
} from "../../shared/operator-copy.ts";
import { BulkDecisionBar } from "./bulk-decision.jsx";
import { SourceInclusionLegend } from "./source-inclusion-legend.jsx";

const controlClass =
  "h-7 min-h-0 min-w-0 rounded-sm border border-strong bg-raised px-2 py-0 font-mono text-xs text-ink focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2";
const filterControlClass =
  "h-8 min-h-0 min-w-0 w-full rounded-sm border border-strong bg-raised px-2 py-0 font-mono text-xs text-ink focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2";
const clearButtonClass = buttonVariants({ variant: "outline", size: "sm" });
const emptyActionClass = buttonVariants({ variant: "outline" });
const tableClass = "w-full min-w-[68rem] border-collapse text-sm text-ink-soft";
const tableHeadClass =
  "h-8 border-b border-border bg-surface px-2 text-left text-xs font-medium text-ink-muted";
const tableCellClass = "border-b border-border px-2 py-3 align-top text-sm text-ink";

const nothingSelected = { sources: [], addresses: [] };

const SOURCE_SORT_HEADERS = {
  "name-asc": { column: "Source", direction: "ascending" },
  "name-desc": { column: "Source", direction: "descending" },
  "volume-desc": { column: "Volume", direction: "descending" },
  "volume-asc": { column: "Volume", direction: "ascending" },
  "compliance-asc": { column: "Compliance", direction: "ascending" },
  "compliance-desc": { column: "Compliance", direction: "descending" },
  "status-review": { column: "Status", direction: "ascending" },
};

function matchesSourceQuery(entity, normalizedQuery) {
  if (entity.name.toLowerCase().includes(normalizedQuery)) return true;
  return entity.addresses.some((address) => {
    if (address.ip.toLowerCase().includes(normalizedQuery)) return true;
    if ((address.ptr ?? "").toLowerCase().includes(normalizedQuery)) return true;
    if ((address.networkOperator ?? "").toLowerCase().includes(normalizedQuery)) return true;
    if (
      address.asn !== null &&
      address.asn !== undefined &&
      `as${address.asn}`.includes(normalizedQuery)
    ) {
      return true;
    }
    return false;
  });
}

function matchesSourceFilters(entity, normalizedQuery, statusFilter) {
  if (normalizedQuery !== "" && !matchesSourceQuery(entity, normalizedQuery)) return false;
  if (statusFilter === "all") return true;
  if (statusFilter === "needs-review") {
    return entity.decision === "uncategorized" || entity.decisionConflict !== null;
  }
  if (statusFilter === "conflict") return entity.decisionConflict !== null;
  return entity.decision === statusFilter;
}

function sourceReviewPriority(entity) {
  if (entity.decisionConflict !== null) return 0;
  if (entity.decision === "uncategorized") return 1;
  if (entity.decision === "unauthorized" || entity.decision === "suspicious") return 2;
  return 3;
}

function compareCompliance(a, b, descending) {
  if (a.compliancePercent === null && b.compliancePercent === null) return 0;
  if (a.compliancePercent === null) return 1;
  if (b.compliancePercent === null) return -1;
  return descending
    ? b.compliancePercent - a.compliancePercent
    : a.compliancePercent - b.compliancePercent;
}

function compareSources(a, b, sortKey) {
  const nameTie = a.name.localeCompare(b.name, "en") || a.key.localeCompare(b.key, "en");
  if (sortKey === "name-desc") {
    return b.name.localeCompare(a.name, "en") || a.key.localeCompare(b.key, "en");
  }
  if (sortKey === "volume-desc") return b.messageCount - a.messageCount || nameTie;
  if (sortKey === "volume-asc") return a.messageCount - b.messageCount || nameTie;
  if (sortKey === "compliance-asc") return compareCompliance(a, b, false) || nameTie;
  if (sortKey === "compliance-desc") return compareCompliance(a, b, true) || nameTie;
  if (sortKey === "status-review") {
    return (
      sourceReviewPriority(a) - sourceReviewPriority(b) ||
      b.messageCount - a.messageCount ||
      nameTie
    );
  }
  return nameTie;
}

/** Without `onSelectionChange` the inventory has no checkboxes and no bulk actions. */
export function NamedSourceInventory({
  entities,
  onDecision,
  busyKey = null,
  truncated = false,
  addressDecisions = new Map(),
  selected = nothingSelected,
  onSelectionChange = undefined,
  onBulkDecision = undefined,
}) {
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [sortKey, setSortKey] = useState("name-asc");
  const searchInputRef = useRef(null);

  const normalizedQuery = query.trim().toLowerCase();
  const hasActiveFilters = normalizedQuery !== "" || statusFilter !== "all";
  const visibleEntities = useMemo(
    () =>
      entities
        .filter((entity) => matchesSourceFilters(entity, normalizedQuery, statusFilter))
        .sort((a, b) => compareSources(a, b, sortKey)),
    [entities, normalizedQuery, sortKey, statusFilter],
  );

  function clearFilters() {
    setQuery("");
    setStatusFilter("all");
    searchInputRef.current?.focus();
  }

  const selectable = onSelectionChange !== undefined;
  const toggle = (kind, id, checked) =>
    onSelectionChange?.({
      ...selected,
      [kind]: checked ? [...selected[kind], id] : selected[kind].filter((item) => item !== id),
    });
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
  const activeSortHeader = SOURCE_SORT_HEADERS[sortKey];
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

      {truncated ? (
        <p
          className="border-l-2 border-warn bg-surface px-6 py-4 text-sm text-ink-soft"
          role="note"
        >
          This list is not complete. It shows at most 100 named sources and 1,000 addresses.
        </p>
      ) : null}
      <SourceInclusionLegend />
      <div
        role="search"
        aria-label="Filter and sort sending sources"
        className="grid min-w-0 items-end gap-3 border-y border-border bg-surface px-4 py-3 sm:grid-cols-2 lg:grid-cols-[minmax(0,1fr)_auto_auto_auto]"
      >
        <label className="grid min-w-0 gap-1 text-xs text-ink-muted" htmlFor="source-filter-query">
          Filter sources
          <input
            ref={searchInputRef}
            id="source-filter-query"
            type="search"
            className={filterControlClass}
            placeholder="Search name, IP, PTR or operator"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        <label className="grid min-w-0 gap-1 text-xs text-ink-muted" htmlFor="source-filter-status">
          Status
          <select
            id="source-filter-status"
            className={filterControlClass}
            value={statusFilter}
            onChange={(event) => setStatusFilter(event.target.value)}
          >
            <option value="all">All statuses</option>
            <option value="needs-review">Needs review</option>
            <option value="uncategorized">Uncategorized</option>
            <option value="authorized">{sourceDecisionLabel("authorized")}</option>
            <option value="forwarder">{sourceDecisionLabel("forwarder")}</option>
            <option value="unauthorized">{sourceDecisionLabel("unauthorized")}</option>
            <option value="suspicious">{sourceDecisionLabel("suspicious")}</option>
            <option value="conflict">Decision conflict</option>
          </select>
        </label>
        <label className="grid min-w-0 gap-1 text-xs text-ink-muted" htmlFor="source-sort">
          Sort by
          <select
            id="source-sort"
            className={filterControlClass}
            value={sortKey}
            onChange={(event) => setSortKey(event.target.value)}
          >
            <option value="name-asc">Source (A–Z)</option>
            <option value="name-desc">Source (Z–A)</option>
            <option value="volume-desc">Volume (highest first)</option>
            <option value="volume-asc">Volume (lowest first)</option>
            <option value="compliance-asc">Compliance (lowest first)</option>
            <option value="compliance-desc">Compliance (highest first)</option>
            <option value="status-review">Status (needs review first)</option>
          </select>
        </label>
        {hasActiveFilters ? (
          <button type="button" className={clearButtonClass} onClick={clearFilters}>
            Clear filters
          </button>
        ) : null}
      </div>
      <p className="text-xs text-ink-muted tabular-nums" aria-live="polite">
        Showing {visibleEntities.length} of {entities.length}{" "}
        {entities.length === 1 ? "sending source" : "sending sources"}
      </p>
      {visibleEntities.length === 0 ? (
        <EmptySurface
          title="No sending sources match these filters"
          action={
            <button className={emptyActionClass} type="button" onClick={clearFilters}>
              Clear filters
            </button>
          }
        >
          <p>
            Try adjusting your search or filter selections, or clear all filters to show all{" "}
            {entities.length} {entities.length === 1 ? "sending source" : "sending sources"}.
          </p>
        </EmptySurface>
      ) : (
        <div
          aria-label="Scrollable sending sources"
          className={`phone-list relative w-full max-w-full min-w-0 overflow-x-auto [&_:is(a,button,select,summary,[role=checkbox])]:scroll-mb-48 focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2`}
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
                  <PhoneTable.Heading
                    aria-sort={
                      activeSortHeader?.column === label ? activeSortHeader.direction : undefined
                    }
                    className={tableHeadClass}
                    key={label}
                    scope="col"
                  >
                    {label}
                  </PhoneTable.Heading>
                ))}
              </PhoneTable.Row>
            </PhoneTable.Head>
            <PhoneTable.Body>
              {visibleEntities.map((entity) => {
                const status = entityStatus(entity);
                return (
                  <PhoneTable.Row className="hover:bg-hover" key={entity.key}>
                    <PhoneTable.Heading
                      className={`${tableCellClass} pl-6 text-left font-normal`}
                      scope="row"
                    >
                      <span className="flex items-start gap-2">
                        {selectable ? (
                          <Checkbox
                            aria-label={`Select source ${entity.name}`}
                            checked={selected.sources.includes(entity.key)}
                            className="mt-0.5"
                            disabled={busyKey !== null}
                            onCheckedChange={(checked) =>
                              toggle("sources", entity.key, checked === true)
                            }
                          />
                        ) : null}
                        <strong className="font-semibold text-ink">{entity.name}</strong>
                      </span>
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
                      {entity.proposedDecision === "forwarder" &&
                      entity.decision !== "forwarder" ? (
                        <span className="mt-2 block text-xs text-ink-muted">
                          System proposal: forwarder. Review or override this proposal.
                        </span>
                      ) : null}
                    </PhoneTable.Heading>
                    <PhoneTable.Cell className={tableCellClass}>
                      <AddressEvidence
                        busy={busyKey !== null}
                        decisions={addressDecisions}
                        entity={entity}
                        onSelect={
                          selectable ? (ip, checked) => toggle("addresses", ip, checked) : undefined
                        }
                        selected={selected.addresses}
                      />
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
                          className={`${controlClass} md:w-36`}
                          disabled={busyKey === entity.key}
                          onChange={(event) => onDecision?.(entity.key, event.target.value)}
                          value={entity.decision}
                        >
                          <option value="uncategorized">Uncategorized - review queue</option>
                          {["authorized", "unauthorized", "forwarder", "suspicious"].map(
                            (value) => (
                              <option key={value} value={value}>
                                {sourceDecisionLabel(value)}
                              </option>
                            ),
                          )}
                        </select>
                      </label>
                    </PhoneTable.Cell>
                  </PhoneTable.Row>
                );
              })}
            </PhoneTable.Body>
          </PhoneTable.Table>
        </div>
      )}
      {selectable ? (
        <BulkDecisionBar
          busy={busyKey !== null}
          onClear={() => onSelectionChange(nothingSelected)}
          onDecide={onBulkDecision}
          selected={selected}
        />
      ) : null}
    </section>
  );
}

function AddressEvidence({ entity, decisions, selected, onSelect, busy }) {
  return (
    <details open={entity.showAddressesByDefault}>
      <summary className="cursor-pointer text-sm font-medium text-ink focus-visible:rounded-sm focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2">
        {entity.addresses.length} {entity.addresses.length === 1 ? "address" : "addresses"}
      </summary>
      <ul className="mt-2 grid gap-3">
        {entity.addresses.map((address) => (
          <li className="grid gap-1 border-l border-border pl-3" key={address.ip}>
            <span className="flex items-center gap-2">
              {onSelect === undefined ? null : (
                <Checkbox
                  aria-label={`Select address ${address.ip}`}
                  checked={selected.includes(address.ip)}
                  disabled={busy}
                  onCheckedChange={(checked) => onSelect(address.ip, checked === true)}
                />
              )}
              <a
                className="w-fit font-mono text-xs font-medium text-ink underline decoration-strong underline-offset-2"
                href={`/sources/${encodeURIComponent(address.ip)}`}
              >
                <code>{address.ip}</code>
              </a>
            </span>
            {decisions.has(address.ip) ? (
              <span className="text-xs text-ink-soft">
                Decision that applies: {sourceDecisionLabel(decisions.get(address.ip))}
              </span>
            ) : null}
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
