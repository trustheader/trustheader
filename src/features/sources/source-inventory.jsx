import { availableAsnFilters, groupSourcesByAsn } from './model';
import {
  Button,
  EmptyState,
  Panel,
  Select,
  StatusPill,
} from '../../client/design-system.jsx';

export default function SourceInventory({
  sources,
  truncated = false,
  selectedAsn = 'all',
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
            Group related sending addresses by ASN, then open a source to
            inspect its retained history and authentication evidence.
          </p>
        </div>
        <Select
          label="Network filter"
          name="source-network-filter"
          aria-label="Filter sources by ASN"
          value={String(selectedAsn)}
          onChange={(event) =>
            onAsnChange?.(parseAsnFilter(event.target.value))
          }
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
          Showing the first 100 sources. This inventory is truncated; use the
          filtered source export for a larger bounded extract.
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
                {selectedSourceIps.length === 1 ? '' : 's'} selected
              </strong>{' '}
              <Button
                disabled={busy || selectedSourceIps.length === 0}
                onClick={() => onBulkDecision(selectedSourceIps, 'approved')}
              >
                Approve selected
              </Button>{' '}
              <Button
                intent="secondary"
                disabled={busy || selectedSourceIps.length === 0}
                onClick={() => onBulkDecision(selectedSourceIps, 'third-party')}
              >
                Mark selected third-party
              </Button>
            </Panel>
          )}
          {groups.map((group) => (
            <section
              key={group.key}
              aria-labelledby={`source-group-${group.key}`}
            >
              <h2 id={`source-group-${group.key}`}>
                {group.asn === null ? 'ASN unavailable' : `AS${group.asn}`}
                {group.networkOperator ? ` · ${group.networkOperator}` : ''}
              </h2>
              <p className="muted">
                {group.sources.length} source
                {group.sources.length === 1 ? '' : 's'} · {group.messageCount}{' '}
                messages
              </p>
              <div
                role="list"
                aria-label={`Sources in ${group.asn === null ? 'the unenriched group' : `AS${group.asn}`}`}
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
                              onSelectionChange(
                                source.ip,
                                event.currentTarget.checked,
                              )
                            }
                          />
                        )}
                        <a href={`/sources/${encodeURIComponent(source.ip)}`}>
                          <code>{source.ip}</code>
                        </a>
                        <span>{source.ptr ?? 'No PTR record'}</span>
                        <span>
                          {formatMessageCount(source.messageCount)} messages ·
                          {' last seen '}
                          {formatDate(source.lastSeen)}
                        </span>
                        <StatusPill tone={status.tone}>
                          {status.label}
                        </StatusPill>
                      </div>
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
  if (value === 'all' || value === 'unenriched') return value;
  return Number(value);
}

function filterLabel(filter, sources) {
  if (filter === 'all') return 'All networks';
  if (filter === 'unenriched') return 'ASN unavailable';
  const source = sources.find((candidate) => candidate.asn === filter);
  return `AS${filter}${source?.networkOperator ? ` · ${source.networkOperator}` : ''}`;
}

function sourceStatus(source) {
  return source.automaticClassification === 'authorised-sender'
    ? { label: 'Aligned', tone: 'success' }
    : { label: 'Needs review', tone: 'ember' };
}

function formatMessageCount(value) {
  return Number(value).toLocaleString('en-GB');
}

function formatDate(value) {
  const date = new Date(value);
  return Number.isNaN(date.valueOf())
    ? 'date unavailable'
    : new Intl.DateTimeFormat('en-GB', {
        dateStyle: 'medium',
        timeZone: 'UTC',
      }).format(date);
}
