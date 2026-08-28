import { Network, Plus, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { Button, EmptyState, ErrorState, Explanation, Panel } from "./design-system.jsx";
import { DOMAIN_SECTIONS } from "./domain-sections.js";
import { formatOperatorTimestamp } from "./presentation.jsx";

const modeDetails = {
  central: {
    name: "Central routing",
    detail:
      "Uses a per-domain report token at the reporting domain. It centralises routing while keeping each monitored domain distinct.",
  },
  "per-zone": {
    name: "Per-domain routing",
    detail:
      "Uses an address at the monitored domain itself. You must operate inbound mail for that domain; the platform publishes no routing record for you.",
  },
};

const statusCopy = {
  published: "Published",
  missing: "Missing",
  mismatch: "Does not match",
  unverifiable: "Could not be checked",
};

const externalAuthorizationCopy = {
  "not-required": "Not required",
  published: "Published",
  missing: "Missing",
  mismatch: "Does not match",
  unverifiable: "Could not be checked",
};

const verificationCopy = {
  verified: "Verified",
  incomplete: "Action needed",
  unverifiable: "Could not be checked",
};

const healthGlyph = {
  verified: "✓",
  incomplete: "!",
  unverifiable: "?",
  unchecked: "◇",
};

const healthTone = {
  verified: "success",
  incomplete: "ember",
  unverifiable: "warn",
  unchecked: "neutral",
};

const domainHealthStateCopy = {
  healthy: "Healthy",
  stale: "Check is stale",
  "action-needed": "Records need action",
  "could-not-check": "Records could not be checked",
  unchecked: "Not yet checked",
};

const domainHealthStateGlyph = {
  healthy: healthGlyph.verified,
  stale: healthGlyph.incomplete,
  "action-needed": healthGlyph.incomplete,
  "could-not-check": healthGlyph.unverifiable,
  unchecked: healthGlyph.unchecked,
};

const healthCountCopy = (count, singular, plural = `${singular}s`) =>
  `${count} ${count === 1 ? singular : plural}`;

function formatObservationTime(value) {
  return formatOperatorTimestamp(value);
}

export function delegationExitHref(domain) {
  return `/domains/${encodeURIComponent(domain)}/exit`;
}

export function domainSurfaceHref(surface, domain) {
  return `/${surface}?policyDomain=${encodeURIComponent(domain)}`;
}

export function domainManagementView(pathname) {
  if (pathname === "/domains/new") return { kind: "add", domain: null };
  if (pathname.startsWith("/domains/")) {
    const encoded = pathname.slice("/domains/".length).split("/")[0];
    return encoded === ""
      ? { kind: "list", domain: null }
      : { kind: "detail", domain: decodeURIComponent(encoded) };
  }
  return { kind: "list", domain: null };
}

function navigateTo(path) {
  globalThis.location?.assign?.(path);
}

export function needsManualVerification(health) {
  return (
    health === null ||
    health.status !== "verified" ||
    health.isStale ||
    health.actionNeededCount > 0 ||
    health.uncheckedCount > 0
  );
}

export function domainHealthState(health) {
  if (health === null) return "unchecked";
  if (health.isStale) return "stale";
  if (health.status === "incomplete" || health.actionNeededCount > 0) return "action-needed";
  if (health.status === "unverifiable" || health.uncheckedCount > 0) return "could-not-check";
  return "healthy";
}

export function DelegationExitLink({ domain }) {
  return (
    <Button
      as="a"
      intent="ghost"
      href={delegationExitHref(domain)}
      aria-label={`Open exit and portability for ${domain}`}
    >
      Exit and portability
    </Button>
  );
}

/**
 * Build only the changed fields for the frozen PATCH body. Keeping this
 * helper narrow makes it harder for UI-only state to leak onto the wire.
 */
export function buildDomainMutationBody(
  currentDomain,
  requested,
  { preview = false, acknowledgeAddressChange = false } = {},
) {
  const body = {};
  if (requested.ingestMode !== currentDomain.ingestMode) {
    body.ingestMode = requested.ingestMode;
  }
  if (requested.isActive !== currentDomain.isActive) {
    body.isActive = requested.isActive;
  }
  if (requested.intentionallyNonSending !== currentDomain.intentionallyNonSending) {
    body.intentionallyNonSending = requested.intentionallyNonSending;
  }
  if (preview) body.preview = true;
  if (acknowledgeAddressChange) body.acknowledgeAddressChange = true;
  return body;
}

export function hasDomainChanges(currentDomain, requested) {
  return (
    requested.ingestMode !== currentDomain.ingestMode ||
    requested.isActive !== currentDomain.isActive ||
    requested.intentionallyNonSending !== currentDomain.intentionallyNonSending
  );
}

export function canApplyDomainChange(currentDomain, requested, preview, acknowledged) {
  const modeChanged = requested.ingestMode !== currentDomain.ingestMode;
  return (
    hasDomainChanges(currentDomain, requested) &&
    preview !== null &&
    preview !== undefined &&
    (!modeChanged || acknowledged)
  );
}

export function copyValueForRecord(record, verification) {
  if (record.kind !== "dmarc-policy") return record.value;
  if (verification?.status === "missing") return record.value;
  return typeof verification?.suggestedValue === "string" ? verification.suggestedValue : null;
}

export function IngestModeDisclosure({ domain, open, onDismiss }) {
  const label = normalizedExampleDomain(domain);
  const centralAddress = `r-${label.replaceAll(".", "-")}@reports.trustheader.example`;
  const perDomainAddress = `reports@${label}`;

  if (!open) return null;
  return (
    <section
      id="ingest-mode-explanation"
      className="ingest-mode-disclosure"
      aria-labelledby="ingest-mode-explanation-heading"
    >
      <div className="panel-heading-row">
        <div>
          <h3 id="ingest-mode-explanation-heading">Where report mail lands</h3>
          <p className="muted">
            These are address patterns for the entered domain, not DNS changes or an address
            reserved before you add it.
          </p>
        </div>
        <Button intent="ghost" aria-label="Dismiss ingest mode explanation" onClick={onDismiss}>
          Close
        </Button>
      </div>
      <div className="ingest-mode-comparison">
        <section>
          <h4>Central routing</h4>
          <code>{centralAddress}</code>
          <p>Report mail lands at TrustHeader reporting mail.</p>
          <p>Central routing does not require you to operate inbound mail.</p>
          <div className="ingest-mode-diagram" aria-label="Receiver to TrustHeader reporting mail">
            <span>Receiver</span>
            <span aria-hidden="true">→</span>
            <span>TrustHeader mail</span>
          </div>
        </section>
        <section>
          <h4>Per-domain routing</h4>
          <code>{perDomainAddress}</code>
          <p>Report mail lands in your inbound mail at {label}.</p>
          <p>Per-domain routing requires you to operate inbound mail for {label}.</p>
          <div className="ingest-mode-diagram" aria-label="Receiver to your domain inbound mail">
            <span>Receiver</span>
            <span aria-hidden="true">→</span>
            <span>{label} mail</span>
          </div>
        </section>
      </div>
    </section>
  );
}

function normalizedExampleDomain(value) {
  const trimmed = value.trim().toLowerCase();
  return trimmed === "" ? "your-domain.example" : trimmed;
}

export function DomainHealthIndicator({ health }) {
  const state = domainHealthState(health);
  const stateName = domainHealthStateCopy[state];

  if (health === null) {
    return (
      <span
        className="domain-health domain-health-unchecked domain-health-attention"
        data-health-state="attention"
        data-domain-health-state={state}
        role="group"
        aria-label={`Domain health: ${stateName}`}
      >
        <span
          className="health-field health-field-state"
          data-domain-health-field="state"
          aria-label={`Health state: ${stateName}`}
        >
          <span className="health-glyph" aria-hidden="true">
            {healthGlyph.unchecked}
          </span>
          <span className="health-field-copy">
            <small>State</small>
            <span className="health-status-text">{stateName}</span>
          </span>
        </span>
      </span>
    );
  }

  const status = verificationCopy[health.status] ?? "Unknown";
  const freshness = health.isStale ? "Stale" : "Current";
  const freshnessThreshold = `Stale after ${health.staleAfterHours} hours`;
  const observedAt = formatObservationTime(health.observedAt);
  const externalAuthorizationStatus =
    externalAuthorizationCopy[health.externalAuthorization?.status] ?? null;
  const needsAttention = needsManualVerification(health);
  return (
    <span
      className={`domain-health domain-health-${health.status} ${
        needsAttention ? "domain-health-attention" : "domain-health-quiet"
      }`}
      data-health-state={needsAttention ? "attention" : "healthy"}
      data-domain-health-state={state}
      role="group"
      aria-label={`Domain health: ${stateName}`}
    >
      <span
        className="health-field health-field-state"
        data-domain-health-field="state"
        aria-label={`Health state: ${stateName}`}
      >
        <span className="health-glyph" aria-hidden="true">
          {domainHealthStateGlyph[state] ?? "?"}
        </span>
        <span className="health-field-copy">
          <small>State</small>
          <span className="health-status-text">{stateName}</span>
        </span>
      </span>
      <span
        className="health-field"
        data-domain-health-field="verification"
        aria-label={`Verification state: ${status}`}
      >
        <small>Verification</small>
        <span>{status}</span>
      </span>
      <span
        className={`health-field${health.isStale ? " health-freshness-stale" : ""}`}
        data-domain-health-field="freshness"
        aria-label={`Check freshness: ${freshness}`}
      >
        <small>Freshness</small>
        <span>{freshness}</span>
      </span>
      <span
        className="health-field"
        data-domain-health-field="observation"
        aria-label={`Last DNS check: ${observedAt}`}
      >
        <small>Last DNS check</small>
        <span>{observedAt}</span>
      </span>
      <span
        className="health-field"
        data-domain-health-field="threshold"
        aria-label={`Staleness threshold: ${health.staleAfterHours} hours`}
      >
        <small>Staleness threshold</small>
        <span>{freshnessThreshold}</span>
      </span>
      <span
        className="health-field"
        data-domain-health-field="action-count"
        aria-label={`Records needing action: ${health.actionNeededCount}`}
      >
        <small>Records needing action</small>
        <span>
          {healthCountCopy(health.actionNeededCount, "record needs action", "records need action")}
        </span>
      </span>
      <span
        className="health-field"
        data-domain-health-field="unchecked-count"
        aria-label={`Records that could not be checked: ${health.uncheckedCount}`}
      >
        <small>Records not checked</small>
        <span>
          {healthCountCopy(
            health.uncheckedCount,
            "record could not be checked",
            "records could not be checked",
          )}
        </span>
      </span>
      {externalAuthorizationStatus === null ? null : (
        <span
          className="health-field"
          data-domain-health-field="external-authorization"
          aria-label={`External authorisation: ${externalAuthorizationStatus}`}
        >
          <small>External authorisation</small>
          <span>{externalAuthorizationStatus}</span>
        </span>
      )}
    </span>
  );
}

export function DomainHealthChip({ health }) {
  const state = domainHealthState(health);
  return (
    <span
      className={`status-pill status-pill-${healthTone[health?.status ?? "unchecked"] ?? "neutral"} domain-health-chip`}
      data-domain-health-chip={state}
      aria-label={`Domain health: ${domainHealthStateCopy[state]}`}
    >
      <span aria-hidden="true">{domainHealthStateGlyph[state]}</span>
      <span>{domainHealthStateCopy[state]}</span>
    </span>
  );
}

export function ExternalAuthorizationNotice({
  health,
  requiredRecords = [],
  observedMessageCount,
}) {
  const authorization = health?.externalAuthorization;
  if (
    authorization === undefined ||
    authorization.status === "not-required" ||
    authorization.status === "published"
  ) {
    return null;
  }

  const record = requiredRecords.find((candidate) => candidate.kind === "external-authorization");
  const status = externalAuthorizationCopy[authorization.status];
  const actionNeeded = authorization.status === "missing" || authorization.status === "mismatch";
  const heading = actionNeeded
    ? authorization.status === "missing"
      ? "External report authorisation is missing"
      : "External report authorisation does not match"
    : "External report authorisation could not be checked";
  const volumeMessage = actionNeeded
    ? observedMessageCount === 0
      ? "No report volume has been observed. Check this record first; zero volume alone does not prove a failure."
      : typeof observedMessageCount === "number" && observedMessageCount > 0
        ? "Report volume has been observed, but this record still needs attention."
        : "If reports are not arriving, check this record first. Zero volume alone does not prove a failure."
    : observedMessageCount === 0
      ? "No report volume has been observed, but DNS could not be checked. Retry verification; zero volume does not prove this record is missing."
      : "DNS could not be checked. Retry verification before treating this record as missing; zero volume would not prove that conclusion.";

  return (
    <section
      className={`state-card ${actionNeeded ? "state-problem" : "state-backfill"} external-authorization-notice external-authorization-${authorization.status}`}
      role={actionNeeded ? "alert" : "status"}
      aria-labelledby="external-authorization-notice-heading"
    >
      <h3 id="external-authorization-notice-heading">{heading}</h3>
      <p>
        Status: <strong>{status}</strong>.
        {record ? (
          <>
            {" "}
            The required record is <code>{record.name}</code> with value <code>{record.value}</code>
            .
          </>
        ) : null}
      </p>
      <p>{volumeMessage}</p>
      {actionNeeded ? (
        <p>Publish or correct the platform-provided TXT record, then verify DNS again.</p>
      ) : (
        <p>
          Retry DNS verification before taking remediation action; an unverifiable lookup is not
          evidence that the record is missing.
        </p>
      )}
    </section>
  );
}

function VerificationStatusPill({ verification }) {
  const status = verificationCopy[verification.status] ?? "Unknown";
  const tone = healthTone[verification.status] ?? "neutral";
  const checkedAt = formatObservationTime(verification.checkedAt);
  return (
    <span
      className={`status-pill status-pill-${tone} domain-verification-pill`}
      aria-label={`Health: ${status}; checked ${checkedAt}`}
    >
      <span className="status-pill-glyph" aria-hidden="true">
        {healthGlyph[verification.status] ?? "?"}
      </span>
      <span>{status}</span>
      <span className="health-observation">checked {checkedAt}</span>
    </span>
  );
}

export function MtastsPreview({ state }) {
  if (state === null || state.status === "loading") {
    return (
      <section className="mtasts-preview" aria-labelledby="mtasts-preview-heading" aria-busy="true">
        <h3 id="mtasts-preview-heading">MTA-STS policy preview</h3>
        <p className="muted">Loading the policy preview from live MX records…</p>
      </section>
    );
  }

  if (state.status === "error") {
    return (
      <section
        className="mtasts-preview mtasts-preview-error"
        aria-labelledby="mtasts-preview-heading"
      >
        <h3 id="mtasts-preview-heading">MTA-STS policy preview</h3>
        <p className="notice notice-error" role="alert">
          {state.error}
        </p>
      </section>
    );
  }

  if (state.status !== "ready" || !isMtastsPreview(state.preview)) {
    return (
      <section
        className="mtasts-preview mtasts-preview-error"
        aria-labelledby="mtasts-preview-heading"
      >
        <h3 id="mtasts-preview-heading">MTA-STS policy preview</h3>
        <p className="notice notice-error" role="alert">
          The MTA-STS preview response was invalid.
        </p>
      </section>
    );
  }

  const preview = state.preview;
  return (
    <section className="mtasts-preview" aria-labelledby="mtasts-preview-heading">
      <div className="mtasts-preview-heading">
        <div>
          <h3 id="mtasts-preview-heading">MTA-STS policy preview</h3>
          <p className="muted">
            Review the policy generated from this domain&apos;s live MX records. This preview has no
            publication side effect.
          </p>
        </div>
        <span className="status-pill status-pill-neutral">
          <span className="status-pill-glyph" aria-hidden="true">
            i
          </span>
          Preview only
        </span>
      </div>

      <dl className="mtasts-preview-fields">
        <div>
          <dt>Mode</dt>
          <dd>
            <code>{preview.mode}</code>
          </dd>
        </div>
        <div>
          <dt>MX records</dt>
          <dd>
            <ul className="mtasts-mx-list">
              {preview.mx.map((record) => (
                <li key={record}>
                  <code>{record}</code>
                </li>
              ))}
            </ul>
          </dd>
        </div>
        <div>
          <dt>DNS record</dt>
          <dd>
            <code>{preview.dnsRecord}</code>
          </dd>
        </div>
      </dl>

      <h4>Policy body</h4>
      <pre className="mtasts-policy-body">
        <code>{preview.body}</code>
      </pre>
    </section>
  );
}

function isMtastsPreview(preview) {
  return (
    preview !== null &&
    typeof preview === "object" &&
    typeof preview.mode === "string" &&
    Array.isArray(preview.mx) &&
    preview.mx.every((record) => typeof record === "string") &&
    typeof preview.dnsRecord === "string" &&
    typeof preview.body === "string"
  );
}

async function apiRequest(path, options = {}, request = defaultFetch) {
  const response = await request(path, {
    headers: {
      accept: "application/json",
      ...(options.body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...options,
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.status !== "ok") {
    throw new Error(body?.error?.message ?? `The request failed with ${response.status}.`);
  }
  return body.data;
}

export async function loadDomainList(request = defaultFetch) {
  const data = await apiRequest("/api/v1/domains", {}, request);
  if (!Array.isArray(data?.domains)) {
    throw new Error("The monitored domains response was invalid.");
  }
  return data.domains;
}

export async function loadDomainDetail(domain, request = defaultFetch) {
  const data = await apiRequest(`/api/v1/domains/${encodeURIComponent(domain)}`, {}, request);
  if (
    data?.domain === null ||
    typeof data?.domain !== "object" ||
    Array.isArray(data.domain) ||
    data.domain.domain !== domain
  ) {
    throw new Error("The monitored domain response was invalid.");
  }
  return data.domain;
}

export async function loadDomainListState(request = defaultFetch) {
  try {
    return { status: "ready", domains: await loadDomainList(request), error: "" };
  } catch (cause) {
    return {
      status: "error",
      domains: null,
      error: errorMessage(cause, "Monitored domains could not load."),
    };
  }
}

export async function loadDomainDetailState(domain, request = defaultFetch) {
  try {
    return { status: "ready", detail: await loadDomainDetail(domain, request), error: "" };
  } catch (cause) {
    return {
      status: "error",
      detail: null,
      error: errorMessage(cause, "The monitored domain could not load."),
    };
  }
}

function errorMessage(cause, fallback) {
  return cause instanceof Error ? cause.message : fallback;
}

export function DomainAddForm({
  busy,
  draftDomain,
  ingestMode,
  ingestModeHelpOpen,
  onSubmit,
  onDomainChange,
  onIngestModeChange,
  onHelpToggle,
  onHelpDismiss,
}) {
  return (
    <Panel as="form" className="domain-add-panel" onSubmit={onSubmit}>
      <h2>Domain details</h2>
      <label className="field" htmlFor="monitored-domain">
        <span>Monitored domain</span>
        <input
          id="monitored-domain"
          name="monitored-domain"
          autoComplete="off"
          placeholder="your-domain.example"
          value={draftDomain}
          onChange={(event) => onDomainChange(event.target.value)}
          required
        />
      </label>
      <fieldset className="ingest-mode-options">
        <legend>Ingest mode</legend>
        {Object.entries(modeDetails).map(([value, option]) => (
          <label
            className={`choice ingest-mode-card${ingestMode === value ? " ingest-mode-card-selected" : ""}`}
            key={value}
          >
            <input
              type="radio"
              className="ingest-mode-input"
              name="ingest-mode"
              value={value}
              checked={ingestMode === value}
              onChange={() => onIngestModeChange(value)}
            />
            <span className="ingest-mode-radio" aria-hidden="true" />
            <span className="ingest-mode-card-copy">
              <strong>{option.name}</strong>
              <small>{option.detail}</small>
            </span>
          </label>
        ))}
      </fieldset>
      <Button
        intent="ghost"
        type="button"
        aria-expanded={ingestModeHelpOpen}
        aria-controls="ingest-mode-explanation"
        onClick={onHelpToggle}
      >
        Compare where report mail lands
      </Button>
      <IngestModeDisclosure
        domain={draftDomain}
        open={ingestModeHelpOpen}
        onDismiss={onHelpDismiss}
      />
      <Button
        type="submit"
        intent="primary"
        className="button-full"
        style={{ width: "100%" }}
        disabled={busy}
      >
        <Plus aria-hidden="true" size={16} />
        Add domain
      </Button>
    </Panel>
  );
}

export function DomainList({ domains, busy, onVerify, error = "", onRetry = () => {} }) {
  return (
    <Panel variant="flush" className="domain-list-panel" aria-labelledby="monitored-heading">
      <div className="panel-heading-row domain-list-heading">
        <div>
          <h2 id="monitored-heading">Monitored domains</h2>
          <Explanation id="domain-verification-help" summary="When to verify DNS">
            <p>
              Automatic checks run daily. Verify is shown here when records need attention, could
              not be checked, or are stale.
            </p>
          </Explanation>
        </div>
      </div>
      {error ? (
        <ErrorState
          title="Monitored domains could not load"
          action={
            <Button onClick={onRetry} disabled={busy}>
              Try again
            </Button>
          }
        >
          {error}
        </ErrorState>
      ) : domains === null ? (
        <p className="muted domain-list-loading">Loading…</p>
      ) : domains.length === 0 ? (
        <EmptyState title="No monitored domains yet">
          Add a domain to begin monitoring. Nothing is collected until its records are published.
        </EmptyState>
      ) : (
        <ul className="domain-list">
          {domains.map((domain) => (
            <li className="domain-list-row" key={domain.domain}>
              <a
                className="domain-list-row-main"
                aria-label={`Open ${domain.domain}`}
                href={`/domains/${encodeURIComponent(domain.domain)}`}
              >
                <span className="domain-list-icon" aria-hidden="true">
                  <Network size={16} />
                </span>
                <span className="domain-list-summary">
                  <strong>{domain.domain}</strong>
                  <small>{modeDetails[domain.ingestMode]?.name}</small>
                  <small className="domain-list-active-state">
                    {domain.isActive ? "Active" : "Inactive"}
                  </small>
                </span>
              </a>
              <div className="domain-list-health">
                <DomainHealthChip health={domain.health} />
                <details>
                  <summary>Health details</summary>
                  <DomainHealthIndicator health={domain.health} />
                </details>
              </div>
              <div className="domain-actions domain-list-actions">
                <Button
                  as="a"
                  intent="ghost"
                  href={`/domains/${encodeURIComponent(domain.domain)}`}
                >
                  Records
                </Button>
                <Button as="a" intent="ghost" href={domainSurfaceHref("reports", domain.domain)}>
                  Reports
                </Button>
                <Button
                  as="a"
                  intent="ghost"
                  href={domainSurfaceHref("assessments", domain.domain)}
                >
                  Assessments
                </Button>
                {needsManualVerification(domain.health) ? (
                  <Button
                    intent="ghost"
                    type="button"
                    aria-label={`Verify DNS for ${domain.domain}: ${domainHealthStateCopy[domainHealthState(domain.health)]}`}
                    onClick={() => onVerify(domain.domain)}
                    disabled={busy}
                  >
                    Verify
                  </Button>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

export function DomainDetailLoadState({ error = "", onRetry = () => {} }) {
  if (error) {
    return (
      <ErrorState
        title="The monitored domain could not load"
        action={
          <div className="domain-actions">
            <Button onClick={onRetry}>Try again</Button>
            <Button as="a" intent="ghost" href="/domains">
              Back to domains
            </Button>
          </div>
        }
      >
        {error}
      </ErrorState>
    );
  }
  return (
    <p className="muted" aria-live="polite">
      Loading domain…
    </p>
  );
}

export default function DomainManagement({ pathname = "/domains" }) {
  const view = domainManagementView(pathname);
  const [domains, setDomains] = useState(null);
  const [domainListError, setDomainListError] = useState("");
  const [error, setError] = useState("");
  // Carries a tone as well as text: a success and a problem must not be
  // styled identically.
  const [notice, setNotice] = useState(null);
  const [detail, setDetail] = useState(null);
  // Held with the domain it describes, so one domain's result can never
  // render under another's detail panel.
  const [verified, setVerified] = useState(null);
  const [detailError, setDetailError] = useState("");
  const [busy, setBusy] = useState(false);
  const [draftDomain, setDraftDomain] = useState("");
  const [ingestMode, setIngestMode] = useState("central");
  const [ingestModeHelpOpen, setIngestModeHelpOpen] = useState(false);
  const [changeDraft, setChangeDraft] = useState(null);
  const [mtastsPreview, setMtastsPreview] = useState(null);

  const refresh = useCallback(async () => {
    setDomains(null);
    setDomainListError("");
    const state = await loadDomainListState();
    if (state.status === "ready") {
      setDomains(state.domains);
    } else {
      setDomainListError(state.error);
    }
  }, []);

  const openDomain = useCallback(async (domain) => {
    const state = await loadDomainDetailState(domain);
    if (state.status === "error") throw new Error(state.error);
    setDetail(state.detail);
    setChangeDraft(null);
    setVerified(
      state.detail.verification === null
        ? null
        : { domain, verification: state.detail.verification },
    );
  }, []);

  const loadDetail = useCallback(
    async (domain) => {
      setDetail(null);
      setDetailError("");
      try {
        await openDomain(domain);
      } catch (cause) {
        setDetailError(errorMessage(cause, "The monitored domain could not load."));
      }
    },
    [openDomain],
  );

  useEffect(() => {
    if (view.kind === "list") void refresh();
  }, [refresh, view.kind]);

  useEffect(() => {
    if (view.kind !== "detail") return;
    void loadDetail(view.domain);
  }, [view.kind, view.domain, loadDetail]);

  useEffect(() => {
    const domain = detail?.domain ?? null;
    if (domain === null) {
      setMtastsPreview(null);
      return undefined;
    }

    let cancelled = false;
    setMtastsPreview({ domain, status: "loading" });
    void apiRequest(`/api/v1/mta-sts/preview?policyDomain=${encodeURIComponent(domain)}`)
      .then((data) => {
        if (cancelled) return;
        if (!isMtastsPreview(data?.preview)) {
          throw new Error("The MTA-STS preview was not returned.");
        }
        setMtastsPreview({ domain, status: "ready", preview: data.preview });
      })
      .catch((cause) => {
        if (cancelled) return;
        setMtastsPreview({
          domain,
          status: "error",
          error: cause instanceof Error ? cause.message : "The preview failed.",
        });
      });

    return () => {
      cancelled = true;
    };
  }, [detail?.domain]);

  async function run(action) {
    setBusy(true);
    setError("");
    setNotice(null);
    try {
      await action();
    } catch (cause) {
      setError(cause.message);
    } finally {
      setBusy(false);
    }
  }

  const addDomain = (event) => {
    event.preventDefault();
    void run(async () => {
      const data = await apiRequest("/api/v1/domains", {
        method: "POST",
        body: JSON.stringify({ domain: draftDomain, ingestMode }),
      });
      setDetail(data.domain);
      setChangeDraft(null);
      setVerified(null);
      setDraftDomain("");
      setNotice({
        tone: "success",
        text: `${data.domain.domain} is now monitored. Publish the records below, then verify.`,
      });
      navigateTo(`/domains/${encodeURIComponent(data.domain.domain)}`);
    });
  };

  const verifyDomain = (domain) =>
    void run(async () => {
      const data = await apiRequest(`/api/v1/domains/${encodeURIComponent(domain)}/verify`, {
        method: "POST",
      });
      if (detail?.domain !== domain) await openDomain(domain);
      setVerified({ domain, verification: data.verification });
      setNotice(
        data.verification.status === "verified"
          ? {
              tone: "success",
              text: `${domain} is verified. Reports will arrive on the receivers' own schedule, typically within a day.`,
            }
          : {
              tone: "warning",
              text: `${domain} is not fully verified yet. The exact records still needed are listed below.`,
            },
      );
    });

  const removeDomain = (domain, summary) =>
    void run(async () => {
      if (!globalThis.confirm(`${summary}\n\nRemove ${domain}?`)) return;
      const data = await apiRequest(`/api/v1/domains/${encodeURIComponent(domain)}`, {
        method: "DELETE",
      });
      setDetail(null);
      setChangeDraft(null);
      setVerified(null);
      setNotice({ tone: "info", text: data.removal.summary });
      navigateTo("/domains");
    });

  const editDraft =
    detail === null
      ? null
      : changeDraft?.domain === detail.domain
        ? changeDraft
        : {
            domain: detail.domain,
            ingestMode: detail.ingestMode,
            isActive: detail.isActive,
            intentionallyNonSending: detail.intentionallyNonSending,
            preview: null,
            acknowledged: false,
          };

  const updateEditDraft = (field, value) => {
    if (detail === null) return;
    setChangeDraft((previous) => {
      const base =
        previous?.domain === detail.domain
          ? previous
          : {
              domain: detail.domain,
              ingestMode: detail.ingestMode,
              isActive: detail.isActive,
              intentionallyNonSending: detail.intentionallyNonSending,
              preview: null,
              acknowledged: false,
            };
      const isAcknowledgement = field === "acknowledged";
      return {
        ...base,
        [field]: value,
        preview: isAcknowledgement ? base.preview : null,
        acknowledged: isAcknowledgement ? value : false,
      };
    });
  };

  const previewDomainChange = (domain, requested) =>
    void run(async () => {
      const data = await apiRequest(`/api/v1/domains/${encodeURIComponent(domain)}`, {
        method: "PATCH",
        body: JSON.stringify(buildDomainMutationBody(detail, requested, { preview: true })),
      });
      setChangeDraft({
        domain,
        ingestMode: requested.ingestMode,
        isActive: requested.isActive,
        intentionallyNonSending: requested.intentionallyNonSending,
        preview: data.change,
        acknowledged: false,
      });
    });

  const applyDomainChange = (domain, requested) =>
    void run(async () => {
      if (detail === null || detail.domain !== domain) return;
      const modeChanged = requested.ingestMode !== detail.ingestMode;
      if (!canApplyDomainChange(detail, requested, requested.preview, requested.acknowledged)) {
        return;
      }
      const data = await apiRequest(`/api/v1/domains/${encodeURIComponent(domain)}`, {
        method: "PATCH",
        body: JSON.stringify(
          buildDomainMutationBody(detail, requested, {
            acknowledgeAddressChange: modeChanged,
          }),
        ),
      });
      setDetail(data.domain);
      setChangeDraft(null);
      setVerified(
        data.domain.verification === null
          ? null
          : { domain, verification: data.domain.verification },
      );
      setNotice({
        tone: "success",
        text: modeChanged
          ? `${domain} was updated. The report address changed; publish the DNS changes shown in the preview.`
          : requested.isActive
            ? `${domain} is active again. New reports will be attributed from now on.`
            : `${domain} is inactive. Existing history is retained; deactivation changes attribution here only and does not change DNS.`,
      });
      await refresh();
    });

  return (
    <div data-screen="domains" data-usability-marker="domain-health-fields-v1">
      <header className="page-heading page-heading-with-action">
        <div>
          <h1>
            {view.kind === "add"
              ? "Add a domain"
              : view.kind === "detail"
                ? view.domain
                : "Monitored domains"}
          </h1>
          <p>
            {view.kind === "add"
              ? "Choose how reports reach the platform."
              : view.kind === "detail"
                ? "Review records, evidence, and domain settings."
                : "Review domain health, then open a domain when it needs attention."}
          </p>
        </div>
        <div className="domain-actions">
          {view.kind === "list" ? (
            <>
              <Button
                intent="ghost"
                aria-label="Refresh monitored domains"
                onClick={() => void run(refresh)}
                disabled={busy}
              >
                <RefreshCw aria-hidden="true" size={14} />
                Refresh
              </Button>
              <Button as="a" intent="primary" href="/domains/new">
                <Plus aria-hidden="true" size={16} />
                Add domain
              </Button>
            </>
          ) : (
            <Button as="a" intent="ghost" href="/domains">
              Back to domains
            </Button>
          )}
        </div>
      </header>

      {error ? (
        <p className="notice notice-error" role="alert">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p className={`notice notice-${notice.tone}`} role="status">
          {notice.text}
        </p>
      ) : null}

      {view.kind === "list" ? (
        <DomainList
          domains={domains}
          error={domainListError}
          busy={busy}
          onVerify={verifyDomain}
          onRetry={() => void run(refresh)}
        />
      ) : view.kind === "add" ? (
        <DomainAddForm
          busy={busy}
          draftDomain={draftDomain}
          ingestMode={ingestMode}
          ingestModeHelpOpen={ingestModeHelpOpen}
          onSubmit={addDomain}
          onDomainChange={setDraftDomain}
          onIngestModeChange={setIngestMode}
          onHelpToggle={() => setIngestModeHelpOpen((open) => !open)}
          onHelpDismiss={() => setIngestModeHelpOpen(false)}
        />
      ) : detail === null ? (
        <DomainDetailLoadState error={detailError} onRetry={() => void loadDetail(view.domain)} />
      ) : (
        <DomainDetail
          detail={detail}
          verification={verified?.domain === detail.domain ? verified.verification : null}
          busy={busy}
          onVerify={() => verifyDomain(detail.domain)}
          onRemove={() => removeDomain(detail.domain, detail.removal.summary)}
          editDraft={editDraft}
          onEditChange={updateEditDraft}
          onPreviewChange={() => previewDomainChange(detail.domain, editDraft)}
          onApplyChange={() => applyDomainChange(detail.domain, editDraft)}
          mtastsPreview={mtastsPreview?.domain === detail.domain ? mtastsPreview : null}
          onAcknowledge={(acknowledged) => updateEditDraft("acknowledged", acknowledged)}
        />
      )}
    </div>
  );
}

export function DomainDetail({
  detail,
  verification,
  busy,
  onVerify,
  onRemove,
  editDraft,
  onEditChange,
  onPreviewChange,
  onApplyChange,
  mtastsPreview,
  onAcknowledge,
}) {
  const byName = new Map((verification?.records ?? []).map((record) => [record.name, record]));
  const hasChanges = hasDomainChanges(detail, editDraft);
  const modeChanged = editDraft.ingestMode !== detail.ingestMode;
  const canApply = canApplyDomainChange(
    detail,
    editDraft,
    editDraft.preview,
    editDraft.acknowledged,
  );

  return (
    <>
      <nav className="domain-section-tabs" aria-label="Domain sections">
        <a href={`/domains/${encodeURIComponent(detail.domain)}`} aria-current="page">
          Records
        </a>
        {DOMAIN_SECTIONS.map((section) => (
          <a
            key={section.path}
            href={`/domains/${encodeURIComponent(detail.domain)}/${section.path}`}
          >
            {section.label}
          </a>
        ))}
      </nav>
      <section className="panel domain-detail-panel" aria-labelledby="records-heading">
        <div className="domain-detail-heading">
          <div>
            <h2 id="records-heading">DNS records for {detail.domain}</h2>
            <p>
              Reports are sent to <code>{detail.reportAddress}</code>.
            </p>
            <Explanation id="domain-records-help" summary="What these records do">
              <p>
                These records tell receivers where to send this domain&apos;s reports. Published
                means the latest DNS check found the expected value. A record that could not be
                checked is unknown, not missing.
              </p>
            </Explanation>
          </div>
          <div className="domain-actions domain-detail-actions">
            {verification === null ? (
              <DomainHealthIndicator health={detail.health ?? null} />
            ) : (
              <VerificationStatusPill verification={verification} />
            )}
            <DelegationExitLink domain={detail.domain} />
          </div>
        </div>

        <ExternalAuthorizationNotice
          health={detail.health ?? null}
          requiredRecords={detail.requiredRecords}
          observedMessageCount={detail.observedMessageCount}
        />

        <section className="domain-editor" aria-labelledby="domain-editor-heading">
          <h3 id="domain-editor-heading">Edit monitored domain</h3>
          <p className="muted">
            Change how reports are routed or pause attribution without removing the domain and its
            history.
          </p>
          <label htmlFor="edit-ingest-mode">Ingest mode</label>
          <select
            id="edit-ingest-mode"
            value={editDraft.ingestMode}
            onChange={(event) => onEditChange("ingestMode", event.target.value)}
            disabled={busy}
          >
            {Object.entries(modeDetails).map(([value, option]) => (
              <option value={value} key={value}>
                {option.name}
              </option>
            ))}
          </select>
          <label className="choice domain-active-choice">
            <input
              type="checkbox"
              checked={editDraft.isActive}
              onChange={(event) => onEditChange("isActive", event.target.checked)}
              disabled={busy}
            />
            <span>
              <strong>Active</strong>
              <small>
                Deactivation stops attribution here but does not change DNS or withdraw the
                published report address.
              </small>
            </span>
          </label>
          <label htmlFor="edit-sending-intent">Sending intent</label>
          <select
            id="edit-sending-intent"
            value={
              editDraft.intentionallyNonSending === null
                ? "unknown"
                : editDraft.intentionallyNonSending
                  ? "non-sending"
                  : "sending"
            }
            onChange={(event) =>
              onEditChange(
                "intentionallyNonSending",
                event.target.value === "unknown" ? null : event.target.value === "non-sending",
              )
            }
            disabled={busy}
          >
            <option value="unknown">Intent unknown</option>
            <option value="sending">Intended to send mail</option>
            <option value="non-sending">Intentionally non-sending</option>
          </select>
          <p className="muted">
            This is an operator assertion. Unknown never means that the domain sends mail.
          </p>
          <Button
            type="button"
            intent="secondary"
            onClick={onPreviewChange}
            disabled={busy || !hasChanges}
          >
            Preview changes
          </Button>

          {editDraft.preview ? (
            <DomainChangePreviewPanel
              preview={editDraft.preview}
              modeChanged={modeChanged}
              acknowledged={editDraft.acknowledged}
              busy={busy}
              canApply={canApply}
              onAcknowledge={onAcknowledge}
              onApply={onApplyChange}
            />
          ) : null}
        </section>

        <DomainRecommendation recommendation={detail.recommendation} />

        <MtastsPreview key={detail.domain} state={mtastsPreview} />

        {verification === null ? null : (
          <p className={`verification verification-${verification.status}`} role="status">
            {verificationCopy[verification.status]} · checked{" "}
            {formatOperatorTimestamp(verification.checkedAt)}
          </p>
        )}

        <ol className="record-list">
          {detail.requiredRecords.map((record) => {
            const result = byName.get(record.name);
            const copyValue = copyValueForRecord(record, result);
            return (
              <li key={record.name}>
                <div className="record-heading">
                  <h3>{record.name}</h3>
                  {result ? (
                    <span className={`record-status record-${result.status}`}>
                      {statusCopy[result.status]}
                    </span>
                  ) : null}
                </div>
                <p className="muted">{record.rationale}</p>
                <dl className="record-fields">
                  <div>
                    <dt>Type</dt>
                    <dd>{record.type}</dd>
                  </div>
                  <div>
                    <dt>Name</dt>
                    <dd>
                      <code>{record.name}</code>
                    </dd>
                  </div>
                  <div>
                    <dt>Value</dt>
                    <dd>
                      <code>{record.value}</code>
                    </dd>
                  </div>
                  <div>
                    <dt>Published by</dt>
                    <dd>
                      {record.publishedBy === "platform"
                        ? "This platform, automatically"
                        : "You, in your DNS provider"}
                    </dd>
                  </div>
                </dl>
                {copyValue === null && result?.status === "mismatch" ? (
                  <p className="muted">
                    Correct or consolidate the published DMARC record before copying a merged value.
                  </p>
                ) : copyValue !== null ? (
                  <CopyButton value={copyValue} name={record.name} />
                ) : null}
                {result?.detail ? (
                  <p className={`record-detail record-detail-${result.status}`}>{result.detail}</p>
                ) : null}
                {result && result.observed.length > 0 ? (
                  <details>
                    <summary>What DNS currently returns</summary>
                    <ul>
                      {result.observed.map((observed) => (
                        <li key={observed}>
                          <code>{observed}</code>
                        </li>
                      ))}
                    </ul>
                  </details>
                ) : null}
              </li>
            );
          })}
        </ol>

        {verification && verification.missingRecords.length > 0 ? (
          <section className="state-card state-problem">
            <h3>Still to publish</h3>
            <ul>
              {verification.missingRecords.map((record) => {
                const recordVerification = byName.get(record.name);
                const copyValue = copyValueForRecord(record, recordVerification);
                return (
                  <li key={record.name}>
                    <code>{record.name}</code> — <code>{record.value}</code>
                    {recordVerification?.detail ? <p>{recordVerification.detail}</p> : null}
                    {copyValue === null && recordVerification?.status === "mismatch" ? (
                      <p className="muted">
                        Correct or consolidate the published DMARC record before copying a merged
                        value.
                      </p>
                    ) : copyValue !== null ? (
                      <CopyButton value={copyValue} name={record.name} />
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </section>
        ) : null}

        <div className="domain-actions">
          <Button
            type="button"
            aria-label={`Force DNS check for ${detail.domain}`}
            onClick={onVerify}
            disabled={busy}
          >
            <RefreshCw aria-hidden="true" size={16} />
            Verify DNS now
          </Button>
          <Button type="button" intent="destructive" onClick={onRemove} disabled={busy}>
            <span aria-hidden="true">×</span>
            Remove domain
          </Button>
        </div>
        <p className="muted">{detail.removal.summary}</p>
      </section>
    </>
  );
}

export function DomainRecommendation({ recommendation }) {
  if (recommendation === null || recommendation === undefined) return null;
  const seen = new Set();
  const uniqueCopy = (value) => {
    if (typeof value !== "string") return null;
    const normalized = value.replace(/\s+/g, " ").trim();
    if (normalized === "" || seen.has(normalized)) return null;
    seen.add(normalized);
    return normalized;
  };
  const groupReason = uniqueCopy(recommendation.group.reason);
  const evidenceCopy =
    recommendation.evidenceAvailability === "retention-expired"
      ? "Retention expired for this window"
      : recommendation.evidenceAvailability === "never-received"
        ? "No reports received for this window"
        : null;
  return (
    <section className="domain-recommendation" aria-labelledby="domain-recommendation-heading">
      <h3 id="domain-recommendation-heading">Policy recommendation</h3>
      <h4>{recommendation.group.title}</h4>
      {groupReason === null ? null : <p>{groupReason}</p>}
      {evidenceCopy === null ? null : <p className="notice notice-warning">{evidenceCopy}</p>}
      <p className={`notice notice-${recommendation.complete ? "info" : "warning"}`}>
        {recommendation.complete
          ? "The evidence needed for this recommendation is complete."
          : "Recommendation evidence is incomplete. Review the unavailable evidence before publishing anything."}
      </p>
      <ul className="record-list">
        {recommendation.group.records.map((record) => {
          const reason = uniqueCopy(record.reason);
          const riskDetail = uniqueCopy(record.risk.detail);
          return (
            <li key={record.id}>
              <strong>
                {record.type} {record.name}
              </strong>
              {reason === null ? null : <p>{reason}</p>}
              {riskDetail === null ? null : <p className="muted">{riskDetail}</p>}
              {record.recommendedValue === null ? null : (
                <>
                  <code>{record.recommendedValue}</code>
                  {recommendation.complete ? (
                    <CopyButton value={record.recommendedValue} name={record.name} />
                  ) : null}
                </>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function DomainChangePreviewPanel({
  preview,
  modeChanged,
  acknowledged,
  busy,
  canApply,
  onAcknowledge,
  onApply,
}) {
  return (
    <section className="domain-change-preview" aria-labelledby="domain-change-preview-heading">
      <h4 id="domain-change-preview-heading">Review before applying</h4>
      <p className="change-consequence">{preview.consequence}</p>
      <dl className="change-preview-fields">
        <div>
          <dt>Current ingest mode</dt>
          <dd>{modeDetails[preview.currentIngestMode]?.name}</dd>
        </div>
        <div>
          <dt>Requested ingest mode</dt>
          <dd>{modeDetails[preview.requestedIngestMode]?.name}</dd>
        </div>
        <div>
          <dt>Current active state</dt>
          <dd>{preview.currentIsActive ? "Active" : "Inactive"}</dd>
        </div>
        <div>
          <dt>Requested active state</dt>
          <dd>{preview.requestedIsActive ? "Active" : "Inactive"}</dd>
        </div>
        <div>
          <dt>Current report address</dt>
          <dd>
            <code>{preview.currentReportAddress}</code>
          </dd>
        </div>
        <div>
          <dt>Resulting report address</dt>
          <dd>
            <code>{preview.resultingReportAddress}</code>
          </dd>
        </div>
        <div>
          <dt>Address effect</dt>
          <dd>
            {preview.effect === "report-address-changed"
              ? "Report address changes"
              : "Report address unchanged"}
          </dd>
        </div>
        <div>
          <dt>Report token</dt>
          <dd>Preserved</dd>
        </div>
      </dl>

      <h5>Required DNS record changes</h5>
      {preview.requiredRecordChanges.length === 0 ? (
        <p className="muted">No DNS record changes are required.</p>
      ) : (
        <ol className="change-record-list">
          {preview.requiredRecordChanges.map((change) => (
            <li key={`${change.action}-${change.record.name}`}>
              <strong>{change.action}</strong> <code>{change.record.name}</code>
              <dl className="change-record-fields">
                <div>
                  <dt>Type</dt>
                  <dd>{change.record.type}</dd>
                </div>
                <div>
                  <dt>Value</dt>
                  <dd>
                    <code>{change.record.value}</code>
                  </dd>
                </div>
                <div>
                  <dt>Published by</dt>
                  <dd>{change.record.publishedBy}</dd>
                </div>
                <div>
                  <dt>Rationale</dt>
                  <dd>{change.record.rationale}</dd>
                </div>
                <div>
                  <dt>Previous value</dt>
                  <dd>
                    {change.previousValue === null ? "None" : <code>{change.previousValue}</code>}
                  </dd>
                </div>
              </dl>
            </li>
          ))}
        </ol>
      )}

      {modeChanged ? (
        <label className="change-acknowledgement">
          <input
            type="checkbox"
            checked={acknowledged}
            onChange={(event) => onAcknowledge(event.target.checked)}
            disabled={busy}
          />
          <span>
            I understand that changing ingest mode changes the report address and requires the DNS
            changes shown above.
          </span>
        </label>
      ) : null}
      <Button onClick={onApply} disabled={busy || !canApply}>
        Apply changes
      </Button>
    </section>
  );
}

function CopyButton({ value, name }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={() => {
        void globalThis.navigator?.clipboard
          ?.writeText(value)
          .then(() => setCopied(true))
          .catch(() => setCopied(false));
      }}
      aria-label={`Copy the value for ${name}`}
    >
      {copied ? "Copied" : "Copy value"}
    </button>
  );
}
