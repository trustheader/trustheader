import { Button } from "@m7kni/ui";
import { CopyIcon, DownloadSimpleIcon } from "@phosphor-icons/react";
import { useId, useState } from "react";

import { Timestamp } from "./presentation.jsx";
import { calloutClass } from "./shell-primitives.jsx";

const DOWNLOAD_CONTENT_TYPE = "application/json;charset=utf-8";

const recordLabels = {
  dmarc: "DMARC",
  "mta-sts": "MTA-STS",
  "tls-rpt": "TLS-RPT",
};

const changeHistoryLabels = {
  dmarc: "DMARC",
  "mta-sts-policy": "MTA-STS policy",
  "tls-rpt": "TLS-RPT",
};

const procedureLabels = {
  "download-exit-bundle": "Download and retain the exit bundle",
  "prepare-direct-mta-sts-endpoint": "Prepare the direct MTA-STS policy endpoint",
  "publish-direct-records": "Publish the direct DNS records",
  "verify-direct-control": "Verify direct DNS and policy control",
  "remove-delegation": "Remove the prior delegation",
};

const requiredRecordKinds = ["dmarc", "mta-sts", "tls-rpt"];
const requiredProcedureActions = [
  "download-exit-bundle",
  "prepare-direct-mta-sts-endpoint",
  "publish-direct-records",
  "verify-direct-control",
  "remove-delegation",
];
const changeHistoryKinds = ["dmarc", "mta-sts-policy", "tls-rpt"];
const changeHistoryActions = ["published", "updated", "withdrawn"];
const downloadToneClass = {
  info: "border-strong bg-surface",
  success: "border-ok bg-surface",
  error: "border-fail bg-surface",
};

export function DelegationExitGuidance() {
  return (
    <details className="border-y border-border bg-surface px-6 py-4" id="delegation-exit-guidance">
      <summary
        className="cursor-pointer text-sm font-semibold focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
        id="delegation-exit-guidance-summary"
        aria-controls="delegation-exit-guidance-content"
      >
        What the exported records protect
      </summary>
      <div className="mt-3 grid gap-2 text-sm text-ink-soft" id="delegation-exit-guidance-content">
        <p>
          The DMARC record tells receiving mail systems how to handle messages that cannot be
          authenticated as belonging to the domain. MTA-STS requires encrypted delivery to the mail
          servers named by the domain. The TLS-RPT record requests reports when encrypted delivery
          fails.
        </p>
        <p>
          Downloading only saves a local copy of the records, policy, history, and ordered
          procedure. It does not publish DNS, move the policy endpoint, or remove the existing
          delegation.
        </p>
      </div>
    </details>
  );
}

/**
 * Keep the export lossless: the producer owns the bundle shape and this
 * helper only turns that complete object into a downloadable JSON document.
 */
export function serializeDelegationExitBundle(bundle) {
  return `${JSON.stringify(bundle, null, 2)}\n`;
}

/**
 * Trigger a local download without sending the bundle anywhere or asking the
 * hosted service to perform a DNS, policy, hostname, or delegation action.
 * The environment argument keeps the browser boundary directly testable.
 */
export function downloadDelegationExitBundle(bundle, environment = globalThis) {
  const document = environment.document;
  const url = environment.URL;
  const BlobConstructor = environment.Blob ?? globalThis.Blob;
  if (
    !document?.body ||
    typeof document.createElement !== "function" ||
    typeof url?.createObjectURL !== "function" ||
    typeof BlobConstructor !== "function"
  ) {
    throw new Error("The exit bundle download is unavailable in this browser.");
  }

  const filename = `${safeFilenamePart(bundle.domain)}-delegation-exit.json`;
  const blob = new BlobConstructor([serializeDelegationExitBundle(bundle)], {
    type: DOWNLOAD_CONTENT_TYPE,
  });
  const objectUrl = url.createObjectURL(blob);
  let link = null;
  let inserted = false;

  try {
    link = document.createElement("a");
    link.href = objectUrl;
    link.download = filename;
    link.setAttribute?.("aria-label", `Download ${filename}`);
    if (link.style !== undefined) link.style.display = "none";
    document.body.appendChild(link);
    inserted = true;
    link.click();
  } finally {
    const cleanup = () => {
      if (link !== null && typeof link.remove === "function") {
        link.remove();
      } else if (link !== null && typeof document.body.removeChild === "function") {
        document.body.removeChild(link);
      }
      if (typeof url.revokeObjectURL === "function") {
        url.revokeObjectURL(objectUrl);
      }
    };
    if (inserted && typeof environment.setTimeout === "function") {
      environment.setTimeout(cleanup, 0);
    } else {
      cleanup();
    }
  }
}

export function isDelegationExitBundle(value) {
  if (value === null || typeof value !== "object") return false;
  const bundle = value;
  const policy = bundle.retainedData?.mtaStsPolicy;
  const domain = typeof bundle.domain === "string" ? bundle.domain.trim() : "";
  return (
    domain !== "" &&
    Array.isArray(bundle.directRecords) &&
    bundle.directRecords.length === requiredRecordKinds.length &&
    bundle.directRecords.every(isDirectRecord) &&
    requiredRecordKinds.every(
      (kind) => bundle.directRecords.filter((record) => record.kind === kind).length === 1,
    ) &&
    bundle.directRecords.every((record) => isExpectedDirectRecord(record, domain)) &&
    policy !== null &&
    typeof policy === "object" &&
    typeof policy.id === "string" &&
    /^[A-Za-z0-9]{1,32}$/u.test(policy.id) &&
    ["enforce", "testing", "none"].includes(policy.mode) &&
    Number.isSafeInteger(policy.maxAgeSeconds) &&
    policy.maxAgeSeconds >= 0 &&
    policy.maxAgeSeconds <= 31_557_600 &&
    Array.isArray(policy.mxPatterns) &&
    (policy.mode === "none" || policy.mxPatterns.length > 0) &&
    policy.mxPatterns.every((pattern) => typeof pattern === "string" && pattern.trim() !== "") &&
    isTimestamp(policy.publishedAt) &&
    policy.policyUrl === `https://mta-sts.${domain}/.well-known/mta-sts.txt` &&
    typeof policy.policyBody === "string" &&
    policy.policyBody.trim() !== "" &&
    policy.policyIdRecord !== null &&
    typeof policy.policyIdRecord === "object" &&
    isDirectRecord(policy.policyIdRecord) &&
    policy.policyIdRecord.kind === "mta-sts" &&
    policy.policyIdRecord.name === `_mta-sts.${domain}` &&
    policy.policyIdRecord.value === `v=STSv1; id=${policy.id}` &&
    policy.certificateHostname === `mta-sts.${domain}` &&
    policy.trustedCertificateRequired === true &&
    Array.isArray(bundle.retainedData.changeHistory) &&
    bundle.retainedData.changeHistory.every(isChangeHistoryEntry) &&
    Array.isArray(bundle.procedure) &&
    bundle.procedure.length === requiredProcedureActions.length &&
    bundle.procedure.every(
      (step, index) =>
        isProcedureStep(step) &&
        step.order === index + 1 &&
        step.action === requiredProcedureActions[index],
    ) &&
    bundle.navigation?.id === "delegation-exit" &&
    bundle.navigation.label === "Exit and portability" &&
    bundle.navigation.route === `/domains/${domain}/exit` &&
    typeof bundle.navigation.summary === "string" &&
    bundle.navigation.summary.trim() !== "" &&
    bundle.requiresPlatformCooperation === false
  );
}

export function DelegationExitPage({ bundle = null, onDownload = downloadDelegationExitBundle }) {
  const [downloadState, setDownloadState] = useState({
    tone: "info",
    message:
      "The complete exit bundle is ready. Save it outside this service before changing DNS or hosting.",
  });

  if (!isDelegationExitBundle(bundle)) {
    return (
      <div
        className="grid min-w-0 gap-6 text-ink"
        data-screen="delegation-exit"
        data-v2-detail="delegation-exit"
      >
        <section className={calloutClass({ tone: "fail" })} role="alert">
          <h1 className="text-sm font-semibold">Exit bundle is unavailable</h1>
          <p className="mt-1 text-sm text-ink-soft">
            The complete portability export could not be loaded. No partial or synthetic export is
            available to download.
          </p>
        </section>
      </div>
    );
  }

  const policy = bundle.retainedData.mtaStsPolicy;

  function handleDownload() {
    try {
      onDownload(bundle);
      setDownloadState({
        tone: "success",
        message:
          "Exit bundle downloaded. Retain it outside this service before starting the no-cooperation exit procedure.",
      });
    } catch (error) {
      setDownloadState({
        tone: "error",
        message:
          error instanceof Error ? error.message : "The exit bundle could not be downloaded.",
      });
    }
  }

  return (
    <div
      className="grid min-w-0 gap-6 text-ink"
      data-screen="delegation-exit"
      data-v2-detail="delegation-exit"
    >
      <header className="flex flex-wrap items-start justify-between gap-4 border-b border-border pb-5">
        <div>
          <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
            Portability
          </p>
          <h1 className="mt-1 text-lg font-semibold">Exit and portability</h1>
          <p className="mt-1 text-sm text-ink-soft">
            Download the complete direct-record, MTA-STS policy, TLS-RPT, and change-history bundle
            for {bundle.domain}.
          </p>
        </div>
        <Button
          className="min-h-0"
          size="sm"
          aria-describedby="delegation-exit-download-status"
          aria-label={`Download exit bundle for ${bundle.domain}`}
          onClick={handleDownload}
        >
          <DownloadSimpleIcon aria-hidden="true" size={16} />
          Download exit bundle
        </Button>
      </header>

      <DelegationExitGuidance />

      <p
        id="delegation-exit-download-status"
        className={`border-l-2 px-6 py-4 text-sm text-ink-soft ${downloadToneClass[downloadState.tone]}`}
        role="status"
        aria-live="polite"
        aria-atomic="true"
      >
        {downloadState.message}
      </p>

      <section className="border-y border-border bg-surface px-6 py-4">
        <p className="font-mono text-xs font-semibold text-ink">
          ▫ INFO No provider cooperation required
        </p>
        <p className="mt-2 text-sm text-ink-soft">
          This is a self-contained export. No provider cooperation is required beyond downloading
          and retaining it; the operator controls the replacement host and customer-owned DNS zone.
        </p>
        <p className="mt-2 text-sm text-ink-soft">
          The JSON file contains the exact direct records, the complete MTA-STS HTTPS configuration,
          retained change history, and the ordered exit procedure. Downloading it changes nothing.
        </p>
      </section>

      <section className="grid gap-3" aria-labelledby="delegation-exit-records-heading">
        <div>
          <h2 className="text-sm font-semibold" id="delegation-exit-records-heading">
            Direct records
          </h2>
          <p className="mt-1 text-sm text-ink-soft">
            Publish these three TXT records exactly as exported after the direct MTA-STS endpoint is
            ready.
          </p>
        </div>
        <div
          className="min-w-0 overflow-x-auto focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
          role="region"
          tabIndex={0}
          aria-label="Scrollable direct DNS records table"
        >
          <table className="w-full min-w-[52rem] border-collapse text-sm">
            <caption className="sr-only">Complete direct mail-security records</caption>
            <thead>
              <tr className="border-y border-border text-left">
                <th className="px-3 py-2 font-medium" scope="col">
                  Purpose
                </th>
                <th className="px-3 py-2 font-medium" scope="col">
                  Name
                </th>
                <th className="px-3 py-2 font-medium" scope="col">
                  Type
                </th>
                <th className="px-3 py-2 font-medium" scope="col">
                  Value
                </th>
              </tr>
            </thead>
            <tbody>
              {bundle.directRecords.map((record) => (
                <tr
                  className="border-b border-border align-top"
                  key={`${record.kind}:${record.name}`}
                >
                  <th className="px-3 py-3 text-left font-medium" scope="row">
                    {recordLabels[record.kind] ?? record.kind}
                  </th>
                  <td className="px-3 py-3 break-all">
                    <code>{record.name}</code>
                  </td>
                  <td className="px-3 py-3">{record.type}</td>
                  <td className="px-3 py-3">
                    <code className="break-all">{record.value}</code>
                    <CopyValueButton label="DNS value" value={record.value} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section
        className="grid gap-4 border-t border-border pt-5"
        aria-labelledby="delegation-exit-mta-sts-heading"
      >
        <div>
          <h2 className="text-sm font-semibold" id="delegation-exit-mta-sts-heading">
            MTA-STS replacement
          </h2>
          <p className="mt-1 text-sm text-ink-soft">
            Serve the retained policy body at the literal URL and use a publicly trusted certificate
            for the literal hostname.
          </p>
        </div>
        <dl className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          <div>
            <dt className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
              Policy ID
            </dt>
            <dd className="mt-1 break-all text-sm">
              <code>{policy.id}</code>
            </dd>
          </div>
          <div>
            <dt className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
              Mode
            </dt>
            <dd className="mt-1 text-sm">{policy.mode}</dd>
          </div>
          <div>
            <dt className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
              Maximum age
            </dt>
            <dd className="mt-1 text-sm">{policy.maxAgeSeconds} seconds</dd>
          </div>
          <div>
            <dt className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
              MX patterns
            </dt>
            <dd className="mt-1 text-sm">
              {policy.mxPatterns.length === 0 ? (
                <span>None</span>
              ) : (
                <ul>
                  {policy.mxPatterns.map((pattern, index) => (
                    <li key={`${index}:${pattern}`}>
                      <code>{pattern}</code>
                    </li>
                  ))}
                </ul>
              )}
            </dd>
          </div>
          <div>
            <dt className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
              Published at
            </dt>
            <dd className="mt-1 text-sm">
              <Timestamp value={policy.publishedAt} />
            </dd>
          </div>
          <div>
            <dt className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
              Policy URL
            </dt>
            <dd className="mt-1 text-sm">
              <code className="break-all">{policy.policyUrl}</code>
              <CopyValueButton label="policy URL" value={policy.policyUrl} />
            </dd>
          </div>
          <div>
            <dt className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
              Certificate hostname
            </dt>
            <dd className="mt-1 text-sm">
              <code className="break-all">{policy.certificateHostname}</code>
              <CopyValueButton label="certificate hostname" value={policy.certificateHostname} />
            </dd>
          </div>
          <div>
            <dt className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
              Trusted certificate
            </dt>
            <dd className="mt-1 text-sm">Required</dd>
          </div>
          <div>
            <dt className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
              Matching policy-ID TXT record
            </dt>
            <dd className="mt-1 text-sm">
              <code>
                {policy.policyIdRecord.name} {policy.policyIdRecord.value}
              </code>
            </dd>
          </div>
        </dl>
        <h3 className="text-sm font-semibold">Policy body</h3>
        <pre className="min-w-0 overflow-x-auto border-y border-border bg-surface px-4 py-3 text-xs">
          <code>{policy.policyBody}</code>
        </pre>
        <CopyValueButton label="policy body" value={policy.policyBody} />
      </section>

      <section
        className="grid gap-3 border-t border-border pt-5"
        aria-labelledby="delegation-exit-history-heading"
      >
        <div>
          <h2 className="text-sm font-semibold" id="delegation-exit-history-heading">
            Change history
          </h2>
          <p className="mt-1 text-sm text-ink-soft">
            Retain this append-only history with the successor service or operational records.
          </p>
        </div>
        {bundle.retainedData.changeHistory.length === 0 ? (
          <p className={calloutClass({ className: "text-sm" })} role="status">
            No changes are recorded for this export.
          </p>
        ) : (
          <div
            className="min-w-0 overflow-x-auto focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
            role="region"
            tabIndex={0}
            aria-label="Scrollable delegation change history table"
          >
            <table className="w-full min-w-[42rem] border-collapse text-sm">
              <caption className="sr-only">Retained delegation change history</caption>
              <thead>
                <tr className="border-y border-border text-left">
                  <th className="px-3 py-2 font-medium" scope="col">
                    Time
                  </th>
                  <th className="px-3 py-2 font-medium" scope="col">
                    Kind
                  </th>
                  <th className="px-3 py-2 font-medium" scope="col">
                    Action
                  </th>
                  <th className="px-3 py-2 font-medium" scope="col">
                    Summary
                  </th>
                </tr>
              </thead>
              <tbody>
                {bundle.retainedData.changeHistory.map((entry, index) => (
                  <tr
                    className="border-b border-border align-top"
                    key={`${entry.at}:${entry.kind}:${entry.action}:${index}`}
                  >
                    <th className="px-3 py-3 text-left font-mono text-xs font-normal" scope="row">
                      {entry.at}
                    </th>
                    <td className="px-3 py-3">{changeHistoryLabels[entry.kind] ?? entry.kind}</td>
                    <td className="px-3 py-3">{entry.action}</td>
                    <td className="px-3 py-3">{entry.summary}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section
        className="grid gap-3 border-t border-border pt-5"
        aria-labelledby="delegation-exit-procedure-heading"
      >
        <div>
          <h2 className="text-sm font-semibold" id="delegation-exit-procedure-heading">
            No-cooperation exit procedure
          </h2>
          <p className="mt-1 text-sm text-ink-soft">
            Complete these steps in order. Stop before publishing DNS if the direct policy endpoint
            or certificate is not ready.
          </p>
        </div>
        <ol className="grid">
          {bundle.procedure.map((step) => (
            <li
              className="grid grid-cols-[2rem_minmax(0,1fr)] gap-3 border-t border-border py-4"
              key={step.order}
              data-action={step.action}
            >
              <span
                className="grid size-7 place-items-center rounded-full border border-border font-mono text-xs font-semibold"
                aria-hidden="true"
              >
                {step.order}
              </span>
              <div>
                <strong className="text-sm">{procedureLabels[step.action] ?? step.action}</strong>
                <p className="mt-1 text-sm text-ink-soft">{step.detail}</p>
              </div>
            </li>
          ))}
        </ol>
      </section>
    </div>
  );
}

function CopyValueButton({ label, value }) {
  const [state, setState] = useState("idle");
  const statusId = useId();
  async function copy() {
    try {
      if (typeof globalThis.navigator?.clipboard?.writeText !== "function") {
        throw new Error("Clipboard access is unavailable.");
      }
      await globalThis.navigator.clipboard.writeText(value);
      setState("success");
    } catch {
      setState("failure");
    }
  }
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      <Button
        className="min-h-0"
        size="sm"
        variant="outline"
        type="button"
        aria-describedby={statusId}
        aria-label={`Copy ${label}`}
        onClick={() => void copy()}
      >
        <CopyIcon aria-hidden="true" size={14} /> Copy
      </Button>
      <span
        className="text-xs text-ink-muted"
        id={statusId}
        role="status"
        aria-live="polite"
        aria-atomic="true"
      >
        {state === "success"
          ? "Copied exactly."
          : state === "failure"
            ? "Copy failed. Select and copy the value manually."
            : "Copies this exact value."}
      </span>
    </div>
  );
}

export default DelegationExitPage;

function isDirectRecord(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    requiredRecordKinds.includes(value.kind) &&
    typeof value.name === "string" &&
    value.name.trim() !== "" &&
    value.type === "TXT" &&
    typeof value.value === "string" &&
    value.value.trim() !== ""
  );
}

function isExpectedDirectRecord(record, domain) {
  const names = {
    dmarc: `_dmarc.${domain}`,
    "mta-sts": `_mta-sts.${domain}`,
    "tls-rpt": `_smtp._tls.${domain}`,
  };
  return record.name === names[record.kind];
}

function isProcedureStep(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    Number.isInteger(value.order) &&
    requiredProcedureActions.includes(value.action) &&
    typeof value.detail === "string" &&
    value.detail.trim() !== ""
  );
}

function isChangeHistoryEntry(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    isTimestamp(value.at) &&
    changeHistoryKinds.includes(value.kind) &&
    changeHistoryActions.includes(value.action) &&
    typeof value.summary === "string" &&
    value.summary.trim() !== ""
  );
}

function isTimestamp(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function safeFilenamePart(value) {
  const normalized = String(value)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/gu, "-");
  return normalized.replace(/^-+|-+$/gu, "") || "domain";
}
