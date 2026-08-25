import { useEffect, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { Button, EmptyState, ErrorState, LoadingState, Panel } from "./design-system.jsx";
import { formatOperatorTimestamp } from "./presentation.jsx";

const verificationCopy = {
  locked: "Locked down",
  "record-drift": "Lockdown records drifted",
  "sending-observed": "Sending activity observed",
  unverified: "Could not verify",
};

const recordStatusCopy = {
  matching: "Matches",
  missing: "Missing",
  mismatch: "Does not match",
  unverifiable: "Could not check",
};

export function lockdownPath(domain) {
  return `/api/v1/lockdown?policyDomain=${encodeURIComponent(domain)}`;
}

export function lockdownVerifyPath(domain) {
  return `/api/v1/lockdown/verify?policyDomain=${encodeURIComponent(domain)}`;
}

export default function DomainLockdownPage({ domain, request = defaultFetch }) {
  const [state, setState] = useState({ status: "loading" });
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    setState({ status: "loading" });
    void loadGuide(request, lockdownPath(domain), { signal: controller.signal })
      .then((guide) => {
        if (!cancelled) setState({ status: "ready", guide });
      })
      .catch((error) => {
        if (cancelled || error?.name === "AbortError") return;
        setState({
          status: "error",
          detail: error instanceof Error ? error.message : "The lockdown guide could not load.",
        });
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [domain, request]);

  async function verify() {
    setBusy(true);
    try {
      const guide = await loadGuide(request, lockdownVerifyPath(domain), { method: "POST" });
      setState({ status: "ready", guide });
    } catch (error) {
      setState({
        status: "error",
        detail: error instanceof Error ? error.message : "Lockdown verification failed.",
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section data-screen="domain-lockdown" aria-labelledby="domain-lockdown-heading">
      <p className="eyebrow">Non-sending posture</p>
      <h1 id="domain-lockdown-heading">Lock down {domain}</h1>
      <p>
        This workflow displays the DNS values and verifies them. It never publishes or changes DNS.
      </p>
      {state.status === "loading" ? (
        <LoadingState count={3} label="Loading non-sending lockdown" />
      ) : state.status === "error" ? (
        <ErrorState title="The lockdown guide could not load">{state.detail}</ErrorState>
      ) : (
        <LockdownGuide guide={state.guide} busy={busy} onVerify={verify} />
      )}
    </section>
  );
}

export function LockdownGuide({ guide, busy, onVerify }) {
  if (!guide.eligible) {
    return (
      <>
        <EmptyState title="This domain is not marked non-sending">
          Mark the domain intentionally non-sending only after confirming that no legitimate mail
          uses it. No lockdown records are generated until then.
        </EmptyState>
        <Rollback steps={guide.rollback} />
      </>
    );
  }
  const observations = new Map(
    (guide.verification?.records ?? []).map((record) => [record.kind, record]),
  );
  return (
    <>
      <Panel aria-label="Generated lockdown records">
        <h2>Publish these values in your DNS provider</h2>
        <p>
          Instructions only: the application does not have a DNS publication action. Review the
          consequences before making these changes as one record set.
        </p>
        <ol>
          {guide.records.map((record) => {
            const observation = observations.get(record.kind);
            return (
              <li key={record.kind} data-lockdown-record={record.kind}>
                <h3>{record.type} record</h3>
                <dl>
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
                </dl>
                <p>{record.instruction}</p>
                {observation === undefined ? null : (
                  <p data-lockdown-record-status={observation.status}>
                    Current DNS: {recordStatusCopy[observation.status]}
                  </p>
                )}
              </li>
            );
          })}
        </ol>
      </Panel>

      <Panel aria-label="Lockdown verification">
        <h2>Verify and monitor</h2>
        {guide.verification === null ? (
          <p>No lockdown verification has completed yet.</p>
        ) : (
          <>
            <p data-lockdown-status={guide.verification.status}>
              <strong>{verificationCopy[guide.verification.status]}</strong>
            </p>
            <p>Last checked {formatTimestamp(guide.verification.checkedAt)}.</p>
            <p>
              {guide.verification.observedMessageCount === null
                ? "Sending evidence could not be read; this check is unverified."
                : `${guide.verification.observedMessageCount} messages were observed in retained report evidence.`}
            </p>
          </>
        )}
        <Button type="button" onClick={onVerify} disabled={busy}>
          Verify lockdown now
        </Button>
        <p>
          The{" "}
          <a className="inline-link" href="/alerts">
            non-sending lockdown drift rule
          </a>{" "}
          is created disabled by default. Enable it after the first successful verification to
          receive continuous drift alerts.
        </p>
      </Panel>

      <Rollback steps={guide.rollback} />
    </>
  );
}

function Rollback({ steps }) {
  return (
    <Panel aria-label="Safe lockdown rollback">
      <h2>Safe rollback before this domain sends again</h2>
      <p>Do not remove the lockdown set piecemeal while the domain classification is unchanged.</p>
      <ol>
        {steps.map((step) => (
          <li key={step}>{step}</li>
        ))}
      </ol>
    </Panel>
  );
}

async function loadGuide(request, path, options) {
  const response = await request(path, {
    headers: { accept: "application/json" },
    ...options,
  });
  const body = await response.json().catch(() => null);
  const guide = lockdownResponse(body, domainFromPath(path));
  if (!response.ok || guide === null) {
    throw new Error(body?.error?.message ?? `The request failed with ${response.status}.`);
  }
  return guide;
}

export function lockdownResponse(value, domain) {
  const data = value?.status === "ok" ? value.data : null;
  if (
    data === null ||
    typeof data !== "object" ||
    data.policyDomain !== domain ||
    typeof data.eligible !== "boolean" ||
    data.publicationMode !== "instructions-only" ||
    !Array.isArray(data.records) ||
    !data.records.every(isRecord) ||
    !Array.isArray(data.rollback) ||
    !data.rollback.every((step) => typeof step === "string" && step !== "") ||
    data.alerting?.ruleType !== "lockdown-drift" ||
    data.alerting?.enabledByDefault !== false ||
    !isVerification(data.verification)
  ) {
    return null;
  }
  return data;
}

function isRecord(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    ["mx-null", "spf", "dmarc"].includes(value.kind) &&
    ["MX", "TXT"].includes(value.type) &&
    typeof value.name === "string" &&
    typeof value.value === "string" &&
    typeof value.instruction === "string"
  );
}

function isVerification(value) {
  return (
    value === null ||
    (typeof value === "object" &&
      value !== null &&
      ["locked", "record-drift", "sending-observed", "unverified"].includes(value.status) &&
      typeof value.checkedAt === "string" &&
      (value.observedMessageCount === null ||
        (Number.isSafeInteger(value.observedMessageCount) && value.observedMessageCount >= 0)) &&
      Array.isArray(value.records) &&
      value.records.every(
        (record) =>
          record !== null &&
          typeof record === "object" &&
          ["mx-null", "spf", "dmarc"].includes(record.kind) &&
          ["matching", "missing", "mismatch", "unverifiable"].includes(record.status) &&
          Array.isArray(record.observed) &&
          record.observed.every((item) => typeof item === "string"),
      ))
  );
}

function domainFromPath(path) {
  return new URL(path, "https://dashboard.invalid").searchParams.get("policyDomain");
}

function formatTimestamp(value) {
  return formatOperatorTimestamp(value);
}
