import { Download } from "lucide-react";
import { useState } from "react";

import { Button, ErrorState, Explanation, Panel, StatusPill } from "./design-system.jsx";
import { Timestamp } from "./presentation.jsx";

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

export function DelegationExitGuidance() {
  return (
    <Explanation id="delegation-exit-guidance" summary="What the exported records protect">
      <p>
        The DMARC record tells receiving mail systems how to handle messages that cannot be
        authenticated as belonging to the domain. MTA-STS requires encrypted delivery to the mail
        servers named by the domain. The TLS-RPT record requests reports when encrypted delivery
        fails.
      </p>
      <p>
        Downloading only saves a local copy of the records, policy, history, and ordered procedure.
        It does not publish DNS, move the policy endpoint, or remove the existing delegation.
      </p>
    </Explanation>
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
      <div data-screen="delegation-exit">
        <ErrorState title="Exit bundle is unavailable">
          <p>
            The complete portability export could not be loaded. No partial or synthetic export is
            available to download.
          </p>
        </ErrorState>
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
    <div data-screen="delegation-exit">
      <header className="page-heading page-heading-with-action">
        <div>
          <p className="eyebrow">Portability</p>
          <h1>Exit and portability</h1>
          <p>
            Download the complete direct-record, MTA-STS policy, TLS-RPT, and change-history bundle
            for {bundle.domain}.
          </p>
        </div>
        <Button
          intent="primary"
          aria-describedby="delegation-exit-download-status"
          aria-label={`Download exit bundle for ${bundle.domain}`}
          onClick={handleDownload}
        >
          <Download aria-hidden="true" size={16} />
          Download exit bundle
        </Button>
      </header>

      <DelegationExitGuidance />

      <p
        id="delegation-exit-download-status"
        className={`notice notice-${downloadState.tone}`}
        role="status"
        aria-live="polite"
        aria-atomic="true"
      >
        {downloadState.message}
      </p>

      <Panel>
        <StatusPill tone="success">No provider cooperation required</StatusPill>
        <p>
          This is a self-contained export. No provider cooperation is required beyond downloading
          and retaining it; the operator controls the replacement host and customer-owned DNS zone.
        </p>
        <p>
          The JSON file contains the exact direct records, the complete MTA-STS HTTPS configuration,
          retained change history, and the ordered exit procedure. Downloading it changes nothing.
        </p>
      </Panel>

      <div className="page-section-heading">
        <h2 id="delegation-exit-records-heading">Direct records</h2>
        <p>
          Publish these three TXT records exactly as exported after the direct MTA-STS endpoint is
          ready.
        </p>
      </div>
      <Panel variant="flush" aria-labelledby="delegation-exit-records-heading">
        <div className="table-scroll" tabIndex={0} aria-label="Scrollable direct DNS records table">
          <table>
            <caption>Complete direct mail-security records</caption>
            <thead>
              <tr>
                <th scope="col">Purpose</th>
                <th scope="col">Name</th>
                <th scope="col">Type</th>
                <th scope="col">Value</th>
              </tr>
            </thead>
            <tbody>
              {bundle.directRecords.map((record) => (
                <tr key={`${record.kind}:${record.name}`}>
                  <th scope="row">{recordLabels[record.kind] ?? record.kind}</th>
                  <td>
                    <code>{record.name}</code>
                  </td>
                  <td>{record.type}</td>
                  <td>
                    <code>{record.value}</code>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>

      <div className="page-section-heading">
        <h2 id="delegation-exit-mta-sts-heading">MTA-STS replacement</h2>
        <p>
          Serve the retained policy body at the literal URL and use a publicly trusted certificate
          for the literal hostname.
        </p>
      </div>
      <Panel aria-labelledby="delegation-exit-mta-sts-heading">
        <dl>
          <div>
            <dt>Policy ID</dt>
            <dd>
              <code>{policy.id}</code>
            </dd>
          </div>
          <div>
            <dt>Mode</dt>
            <dd>{policy.mode}</dd>
          </div>
          <div>
            <dt>Maximum age</dt>
            <dd>{policy.maxAgeSeconds} seconds</dd>
          </div>
          <div>
            <dt>MX patterns</dt>
            <dd>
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
            <dt>Published at</dt>
            <dd>
              <Timestamp value={policy.publishedAt} />
            </dd>
          </div>
          <div>
            <dt>Policy URL</dt>
            <dd>
              <code>{policy.policyUrl}</code>
            </dd>
          </div>
          <div>
            <dt>Certificate hostname</dt>
            <dd>
              <code>{policy.certificateHostname}</code>
            </dd>
          </div>
          <div>
            <dt>Trusted certificate</dt>
            <dd>Required</dd>
          </div>
          <div>
            <dt>Matching policy-ID TXT record</dt>
            <dd>
              <code>
                {policy.policyIdRecord.name} {policy.policyIdRecord.value}
              </code>
            </dd>
          </div>
        </dl>
        <h3>Policy body</h3>
        <pre>
          <code>{policy.policyBody}</code>
        </pre>
      </Panel>

      <div className="page-section-heading">
        <h2 id="delegation-exit-history-heading">Change history</h2>
        <p>Retain this append-only history with the successor service or operational records.</p>
      </div>
      <Panel variant="flush" aria-labelledby="delegation-exit-history-heading">
        {bundle.retainedData.changeHistory.length === 0 ? (
          <p role="status">No changes are recorded for this export.</p>
        ) : (
          <div
            className="table-scroll"
            tabIndex={0}
            aria-label="Scrollable delegation change history table"
          >
            <table>
              <caption>Retained delegation change history</caption>
              <thead>
                <tr>
                  <th scope="col">Time</th>
                  <th scope="col">Kind</th>
                  <th scope="col">Action</th>
                  <th scope="col">Summary</th>
                </tr>
              </thead>
              <tbody>
                {bundle.retainedData.changeHistory.map((entry, index) => (
                  <tr key={`${entry.at}:${entry.kind}:${entry.action}:${index}`}>
                    <th scope="row">{entry.at}</th>
                    <td>{changeHistoryLabels[entry.kind] ?? entry.kind}</td>
                    <td>{entry.action}</td>
                    <td>{entry.summary}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      <div className="page-section-heading">
        <h2 id="delegation-exit-procedure-heading">No-cooperation exit procedure</h2>
        <p>
          Complete these steps in order. Stop before publishing DNS if the direct policy endpoint or
          certificate is not ready.
        </p>
      </div>
      <Panel aria-labelledby="delegation-exit-procedure-heading">
        <ol className="stepper">
          {bundle.procedure.map((step) => (
            <li key={step.order} data-action={step.action}>
              <span className="stepper-number" aria-hidden="true">
                {step.order}
              </span>
              <div>
                <strong>{procedureLabels[step.action] ?? step.action}</strong>
                <p>{step.detail}</p>
              </div>
            </li>
          ))}
        </ol>
      </Panel>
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
