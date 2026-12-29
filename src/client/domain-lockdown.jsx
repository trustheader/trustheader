import { CopyButton } from "./copy-button.jsx";
import { Button, StatusWord } from "@m7kni/ui";
import { useCallback, useEffect, useRef, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { alertRuleDisplayName } from "../alerting/rule-catalogue.ts";
import { parseDomain } from "../shared/domain.ts";
import { domainAddHref } from "./domain-sections.js";
import { formatOperatorTimestamp } from "./presentation.jsx";
import { calloutClass, RouteLoadingState } from "./shell-primitives.jsx";
import { useStatusAnnouncement } from "./status-announcer.jsx";
import { fetchJson, parameter, SurfaceError, useLoad } from "./surface-shared.jsx";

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

export default function DomainLockdownPage({
  domain,
  search = globalThis.location?.search ?? "",
  request = defaultFetch,
}) {
  const state = useLoad(
    useCallback(
      (signal) => loadGuide(request, lockdownPath(domain), { signal }),
      [domain, request],
    ),
  );
  const announce = useStatusAnnouncement();
  const [verifyError, setVerifyError] = useState(null);
  const [busy, setBusy] = useState(false);
  const verificationRequest = useRef(null);
  useEffect(() => () => verificationRequest.current?.abort(), []);
  const requestedSubdomain = subdomainContextFromSearch(domain, search);

  async function verify() {
    const controller = new AbortController();
    verificationRequest.current = controller;
    setBusy(true);
    setVerifyError(null);
    try {
      const guide = await loadGuide(request, lockdownVerifyPath(domain), {
        method: "POST",
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      state.setData(guide);
      const result = verificationCopy[guide.verification?.status];
      announce(
        result ? `Lockdown verification complete. ${result}.` : "Lockdown verification complete.",
      );
    } catch (error) {
      if (!controller.signal.aborted) {
        setVerifyError(error instanceof Error ? error.message : "Lockdown verification failed.");
      }
    } finally {
      if (!controller.signal.aborted) {
        verificationRequest.current = null;
        setBusy(false);
      }
    }
  }

  return (
    <section
      className="grid min-w-0 gap-6 text-ink"
      data-screen="domain-lockdown"
      data-v2-editor="domain-lockdown"
      aria-labelledby="domain-lockdown-heading"
    >
      <header className="border-b border-border pb-5">
        <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
          Non-sending posture
        </p>
        <h1 className="mt-1 text-lg font-semibold" id="domain-lockdown-heading">
          Lock down {domain}
        </h1>
        <p className="mt-1 text-sm text-ink-soft">
          This workflow displays the DNS values and verifies them. It never publishes or changes
          DNS.
        </p>
      </header>
      {requestedSubdomain === null ? null : (
        <section
          aria-label="Subdomain lockdown context"
          className={calloutClass({ tone: "warn", className: "grid gap-2" })}
          data-lockdown-subdomain-context={requestedSubdomain}
          role="note"
        >
          <h2 className="text-sm font-semibold text-ink">
            Viewing parent domain {domain}, opened from subdomain{" "}
            <code className="font-mono text-xs">{requestedSubdomain}</code>
          </h2>
          <p className="text-sm text-ink-soft">
            The lockdown records below target the monitored domain{" "}
            <code className="font-mono text-xs">{domain}</code>, not{" "}
            <code className="font-mono text-xs">{requestedSubdomain}</code> directly. To lock down{" "}
            <code className="font-mono text-xs">{requestedSubdomain}</code> independently,{" "}
            <a
              className="font-medium text-primary underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
              href={domainAddHref(requestedSubdomain)}
            >
              add it as its own monitored domain
            </a>{" "}
            or publish a subdomain policy (<code>sp=</code>) on{" "}
            <code className="font-mono text-xs">{domain}</code>.
          </p>
          <a
            className="w-fit text-sm font-medium text-primary underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
            href={`/domains/${encodeURIComponent(domain)}/subdomains`}
          >
            Back to subdomains for {domain}
          </a>
        </section>
      )}
      {state.status === "loading" ? (
        <RouteLoadingState label="Loading non-sending lockdown" />
      ) : state.status === "error" ? (
        <SurfaceError
          detail={state.detail}
          onRetry={state.retry}
          title="The lockdown guide could not load"
        />
      ) : (
        <LockdownGuide guide={state.data} busy={busy} onVerify={verify} verifyError={verifyError} />
      )}
    </section>
  );
}

export function LockdownGuide({ guide, busy, onVerify, verifyError = null }) {
  if (!guide.eligible) {
    return (
      <>
        <section className={calloutClass()} role="status">
          <h2 className="text-sm font-semibold">This domain is not marked non-sending</h2>
          <p className="mt-1 text-sm text-ink-soft">
            Mark the domain intentionally non-sending only after confirming that no legitimate mail
            uses it. No lockdown records are generated until then.
          </p>
        </section>
        <Rollback steps={guide.rollback} />
      </>
    );
  }
  const observations = new Map(
    (guide.verification?.records ?? []).map((record) => [record.kind, record]),
  );
  return (
    <>
      <section className="grid gap-3" aria-label="Generated lockdown records">
        <h2 className="text-sm font-semibold">Publish these values in your DNS provider</h2>
        <p className="text-sm text-ink-soft">
          Instructions only: the application does not have a DNS publication action. Review the
          consequences before making these changes as one record set.
        </p>
        <ol className="grid">
          {guide.records.map((record) => {
            const observation = observations.get(record.kind);
            return (
              <li
                className="grid gap-3 border-t border-border py-4"
                key={record.kind}
                data-lockdown-record={record.kind}
              >
                <h3 className="text-sm font-semibold">{record.type} record</h3>
                <dl className="grid gap-3 sm:grid-cols-2">
                  <div>
                    <dt className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
                      Name
                    </dt>
                    <dd className="mt-1 break-all text-sm">
                      <code>{record.name}</code>
                      <CopyButton key={record.name} name="DNS name" value={record.name} />
                    </dd>
                  </div>
                  <div>
                    <dt className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
                      Value
                    </dt>
                    <dd className="mt-1 break-all text-sm">
                      <code>{record.value}</code>
                      <CopyButton key={record.value} name="DNS value" value={record.value} />
                    </dd>
                  </div>
                </dl>
                <p className="text-sm text-ink-soft">{record.instruction}</p>
                {observation === undefined ? null : <RecordStatus observation={observation} />}
              </li>
            );
          })}
        </ol>
      </section>

      <section
        className="grid gap-3 border-t border-border pt-5"
        aria-label="Lockdown verification"
      >
        <h2 className="text-sm font-semibold">Verify and monitor</h2>
        {guide.verification === null ? (
          <p>No lockdown verification has completed yet.</p>
        ) : (
          <>
            <VerificationStatus verification={guide.verification} />
            <p className="text-sm text-ink-soft">
              Last checked {formatTimestamp(guide.verification.checkedAt)}.
            </p>
            <p className="text-sm text-ink-soft">
              {guide.verification.observedMessageCount === null
                ? "Sending evidence could not be read; this check is unverified."
                : `${guide.verification.observedMessageCount} messages were observed in DMARC aggregate reports from the last 30 days.`}
            </p>
          </>
        )}
        <Button
          className="min-h-0 w-fit"
          size="sm"
          type="button"
          onClick={onVerify}
          disabled={busy}
        >
          Verify lockdown now
        </Button>
        {verifyError !== null && (
          <p
            className={calloutClass({ tone: "fail", className: "text-sm text-fail" })}
            role="alert"
          >
            {verifyError}
          </p>
        )}
        <p className="text-sm text-ink-soft">
          The{" "}
          <a
            className="font-medium text-ink underline decoration-border hover:decoration-ink focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
            href="/alerts"
          >
            {alertRuleDisplayName("lockdown-drift")}
          </a>{" "}
          is created disabled by default. Enable it after the first successful verification to
          receive continuous drift alerts.
        </p>
      </section>

      <Rollback steps={guide.rollback} />
    </>
  );
}

function Rollback({ steps }) {
  return (
    <section className="grid gap-3 border-t border-border pt-5" aria-label="Safe lockdown rollback">
      <h2 className="text-sm font-semibold">Safe rollback before this domain sends again</h2>
      <p className="text-sm text-ink-soft">
        Do not remove the lockdown set piecemeal while the domain classification is unchanged.
      </p>
      <ol className="list-decimal space-y-1 pl-5 text-sm text-ink-soft">
        {steps.map((step) => (
          <li key={step}>{step}</li>
        ))}
      </ol>
    </section>
  );
}

function VerificationStatus({ verification }) {
  if (verification.status === "locked") {
    return (
      <StatusWord
        data-lockdown-status={verification.status}
        note={verificationCopy[verification.status]}
        status="ok"
      />
    );
  }
  if (verification.status === "record-drift") {
    return (
      <StatusWord
        data-lockdown-status={verification.status}
        note={verificationCopy[verification.status]}
        status="fail"
      />
    );
  }
  if (verification.status === "sending-observed") {
    return (
      <StatusWord
        data-lockdown-status={verification.status}
        note={verificationCopy[verification.status]}
        status="fail"
      />
    );
  }
  return (
    <StatusWord
      data-lockdown-status={verification.status}
      status="info"
      label="Skipped"
      note={verificationCopy[verification.status]}
    />
  );
}

function RecordStatus({ observation }) {
  if (observation.status === "matching") {
    return (
      <StatusWord
        data-lockdown-record-status={observation.status}
        note={`Current DNS: ${recordStatusCopy[observation.status]}`}
        status="ok"
      />
    );
  }
  if (observation.status === "unverifiable") {
    return (
      <StatusWord
        data-lockdown-record-status={observation.status}
        status="info"
        label="Skipped"
        note={"Current DNS: " + recordStatusCopy[observation.status]}
      />
    );
  }
  return (
    <StatusWord
      data-lockdown-record-status={observation.status}
      note={`Current DNS: ${recordStatusCopy[observation.status]}`}
      status="fail"
    />
  );
}

async function loadGuide(request, path, options) {
  const guide = lockdownResponse(
    await fetchJson(path, { request, ...options }),
    domainFromPath(path),
  );
  if (guide === null) throw new Error("The lockdown response was invalid.");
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

function subdomainContextFromSearch(domain, search) {
  const candidate = parseDomain(parameter(search, "subdomain"), { minLabels: 2 });
  const parent = typeof domain === "string" ? domain.trim().toLowerCase() : "";
  if (candidate === null || parent === "" || candidate === parent) return null;
  return candidate.endsWith(`.${parent}`) ? candidate : null;
}

function formatTimestamp(value) {
  return formatOperatorTimestamp(value);
}
