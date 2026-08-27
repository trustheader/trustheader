import { Button, EmptyState, Panel, Select, StatusPill } from "../../client/design-system.jsx";
import { formatOperatorTimestamp } from "../../client/presentation.jsx";
import { availableAsnFilters, groupSourcesByAsn } from "./model";

export function NamedSourceInventory({ entities, onDecision, busyKey = null }) {
  if (entities.length === 0) {
    return (
      <EmptyState title="No sending sources observed">
        <p>Named sources appear after report observations have been attributed.</p>
      </EmptyState>
    );
  }
  return (
    <section aria-labelledby="source-entity-heading">
      <p className="eyebrow">Sending infrastructure</p>
      <h1 id="source-entity-heading">Sending sources</h1>
      <p>
        One row represents one attributed sending service. Addresses remain evidence beneath it.
      </p>
      <div role="list" aria-label="Named sending sources">
        {entities.map((entity) => (
          <Panel as="article" role="listitem" key={entity.key}>
            <div className="panel-heading-row">
              <div>
                <h2>{entity.name}</h2>
                <p>{attributionLabel(entity)}</p>
              </div>
              <StatusPill tone={decisionTone(entity.decision)}>
                {decisionLabel(entity.decision)}
              </StatusPill>
            </div>
            <dl>
              <div>
                <dt>Compliance</dt>
                <dd>
                  {entity.compliancePercent === null
                    ? "No messages"
                    : `${entity.compliancePercent}%`}
                </dd>
              </div>
              <div>
                <dt>Volume</dt>
                <dd>{messageLabel(entity.messageCount)}</dd>
              </div>
            </dl>
            <InclusionOriginSummary origins={entity.authenticityOrigins} subject={entity.name} />
            {entity.decisionConflict === null ? null : (
              <p className="notice notice-warning">{entity.decisionConflict}</p>
            )}
            {entity.proposedDecision === "forwarder" && entity.decision !== "forwarder" ? (
              <p>System proposal: forwarder. Review or override this proposal.</p>
            ) : null}
            <label>
              Decision
              <select
                value={entity.decision}
                disabled={busyKey === entity.key}
                onChange={(event) => onDecision?.(entity.key, event.target.value)}
              >
                <option value="uncategorized">Uncategorized — review queue</option>
                <option value="authorized">Authorized</option>
                <option value="unauthorized">Unauthorized</option>
                <option value="forwarder">Forwarder</option>
                <option value="suspicious">Suspicious</option>
              </select>
            </label>
            <details open={entity.showAddressesByDefault}>
              <summary>
                {entity.addresses.length} {entity.addresses.length === 1 ? "address" : "addresses"}
              </summary>
              <ul>
                {entity.addresses.map((address) => (
                  <li key={address.ip}>
                    <a href={`/sources/${encodeURIComponent(address.ip)}`}>
                      <code>{address.ip}</code>
                    </a>{" "}
                    {address.ptr ?? "No PTR"} · {messageLabel(address.messageCount)}
                    {address.lastSeen === null
                      ? ""
                      : ` · last seen ${formatDate(address.lastSeen)}`}
                  </li>
                ))}
              </ul>
              {entity.attribution === "unresolved" ? (
                <p>Per-address decisions remain available here as an attribution escape hatch.</p>
              ) : null}
            </details>
          </Panel>
        ))}
      </div>
    </section>
  );
}

export default function SourceInventory({
  sources,
  truncated = false,
  selectedAsn = "all",
  onAsnChange,
  selectedSourceIps = [],
  onSelectionChange,
  onBulkDecision,
  busy = false,
}) {
  const filters = availableAsnFilters(sources);
  const groups = groupSourcesByAsn(sources, selectedAsn);

  return (
    <section aria-labelledby="source-inventory-heading">
      <div className="page-heading page-heading-with-action">
        <div>
          <p className="eyebrow">Sending infrastructure</p>
          <h1 id="source-inventory-heading">Sources by network</h1>
          <p>
            Group related sending addresses by ASN, then open a source to inspect its retained
            history and authentication evidence.
          </p>
        </div>
        <Select
          label="Network filter"
          name="source-network-filter"
          aria-label="Filter sources by ASN"
          value={String(selectedAsn)}
          onChange={(event) => onAsnChange?.(parseAsnFilter(event.target.value))}
        >
          {filters.map((filter) => (
            <option key={String(filter)} value={String(filter)}>
              {filterLabel(filter, sources)}
            </option>
          ))}
        </Select>
      </div>

      {truncated ? (
        <p className="notice" role="note">
          Showing the first 100 sources. This inventory is truncated; use the filtered source export
          for a larger bounded extract.
        </p>
      ) : null}

      {groups.length === 0 ? (
        <EmptyState title="No sources in this network">
          <p>Choose another ASN or show all observed sources.</p>
        </EmptyState>
      ) : (
        <>
          {onBulkDecision === undefined ? null : (
            <Panel aria-label="Bulk source actions">
              <strong>
                {selectedSourceIps.length} source
                {selectedSourceIps.length === 1 ? "" : "s"} selected
              </strong>{" "}
              <Button
                disabled={busy || selectedSourceIps.length === 0}
                onClick={() => onBulkDecision(selectedSourceIps, "approved")}
              >
                Approve selected
              </Button>{" "}
              <Button
                intent="secondary"
                disabled={busy || selectedSourceIps.length === 0}
                onClick={() => onBulkDecision(selectedSourceIps, "third-party")}
              >
                Mark selected third-party
              </Button>
            </Panel>
          )}
          {groups.map((group) => (
            <section key={group.key} aria-labelledby={`source-group-${group.key}`}>
              <h2 id={`source-group-${group.key}`}>
                {group.asn === null ? "ASN unavailable" : `AS${group.asn}`}
                {group.networkOperator ? ` · ${group.networkOperator}` : ""}
              </h2>
              <p className="muted">
                {group.sources.length} source
                {group.sources.length === 1 ? "" : "s"} · {group.messageCount} messages
              </p>
              <div
                role="list"
                aria-label={`Sources in ${group.asn === null ? "the unenriched group" : `AS${group.asn}`}`}
              >
                {group.sources.map((source) => {
                  const status = sourceStatus(source);
                  return (
                    <Panel as="article" key={source.ip} role="listitem">
                      <div>
                        {onSelectionChange === undefined ? null : (
                          <input
                            type="checkbox"
                            aria-label={`Select ${source.ip}`}
                            checked={selectedSourceIps.includes(source.ip)}
                            disabled={busy}
                            onChange={(event) =>
                              onSelectionChange(source.ip, event.currentTarget.checked)
                            }
                          />
                        )}
                        <a href={`/sources/${encodeURIComponent(source.ip)}`}>
                          <code>{source.ip}</code>
                        </a>
                        <span>{source.ptr ?? "No PTR record"}</span>
                        <span>
                          {formatMessageCount(source.messageCount)} messages ·{" last seen "}
                          {formatDate(source.lastSeen)}
                        </span>
                        <StatusPill tone={status.tone}>{status.label}</StatusPill>
                      </div>
                      <InclusionOriginSummary
                        origins={source.authenticityOrigins}
                        subject={source.ip}
                      />
                    </Panel>
                  );
                })}
              </div>
            </section>
          ))}
        </>
      )}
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
  return `AS${filter}${source?.networkOperator ? ` · ${source.networkOperator}` : ""}`;
}

function sourceStatus(source) {
  return source.automaticClassification === "authorised-sender"
    ? { label: "Aligned", tone: "success" }
    : { label: "Needs review", tone: "ember" };
}

function formatMessageCount(value) {
  return Number(value).toLocaleString("en-GB");
}

function formatDate(value) {
  return formatOperatorTimestamp(value);
}

function messageLabel(value) {
  return `${Number(value).toLocaleString("en-GB")} ${value === 1 ? "message" : "messages"}`;
}

function attributionLabel(entity) {
  if (entity.attribution === "catalogue") return "Catalogue attribution";
  if (entity.attribution === "ptr-base-domain") return "Reverse-DNS base domain";
  if (entity.attribution === "asn-weak") return "Weak ASN-derived attribution · not cached";
  return "Unidentified address";
}

function decisionLabel(value) {
  return value === "uncategorized" ? "Needs review" : value;
}

function decisionTone(value) {
  if (value === "authorized" || value === "forwarder") return "success";
  return value === "uncategorized" ? "ember" : "danger";
}

function InclusionOriginSummary({ origins, subject }) {
  if (!isInclusionOriginCounts(origins)) return null;
  return (
    <div
      aria-label={`${subject} report inclusion origin`}
      data-report-inclusion-origins=""
      className="muted"
    >
      <strong>Report inclusion origin</strong>
      <dl>
        <div>
          <dt>Authentically included</dt>
          <dd>{messageLabel(origins.authenticallyIncluded)}</dd>
        </div>
        <div>
          <dt>Operator included</dt>
          <dd>{messageLabel(origins.operatorIncluded)}</dd>
        </div>
        <div>
          <dt>Unassessed</dt>
          <dd>{messageLabel(origins.unassessed)}</dd>
        </div>
      </dl>
      <p>
        Operator-included reports were admitted after review; this does not make their receipt
        authentic. Unassessed reports have no recorded receipt disposition.
      </p>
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
