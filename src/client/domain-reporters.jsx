import { Button, EmptyState, ErrorState, Panel } from "./design-system.jsx";
import { formatOperatorTimestamp } from "./presentation.jsx";
import { SurfaceState, useSurface } from "./surface-shared.jsx";

export function reporterCoveragePath(domain) {
  return `/api/v1/reporter-coverage?policyDomain=${encodeURIComponent(domain)}`;
}

export function domainFromReporterPath(pathname) {
  const match = /^\/domains\/([^/]+)\/reporters$/u.exec(pathname);
  if (match === null) return null;
  try {
    const domain = decodeURIComponent(match[1]).trim().toLowerCase();
    return domain === "" ? null : domain;
  } catch {
    return null;
  }
}

export function reporterCoverageState(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  if (
    typeof value.policyDomain !== "string" ||
    !Array.isArray(value.reporters) ||
    !isExpectedReporterCoverage(value.expectedReporterCoverage) ||
    !["available", "no-receipts"].includes(value.receiptEvidence)
  ) {
    return null;
  }
  if (!value.reporters.every(isReporter)) return null;
  return value;
}

export default function DomainReportersPage({ pathname = globalThis.location?.pathname ?? "" }) {
  const domain = domainFromReporterPath(pathname);
  const state = useSurface(domain === null ? null : reporterCoveragePath(domain));

  return (
    <section aria-label="Reporters">
      <p className="eyebrow">Domain reporting evidence</p>
      <h1>Reporter coverage</h1>
      <p>
        Receipt history shows which organisations have sent aggregate or TLS reports for this
        domain. A missing receipt is not a zero-volume report.
      </p>
      {domain === null ? (
        <ErrorState
          title="Reporter coverage route is invalid"
          action={
            <Button as="a" href="/domains">
              Choose a monitored domain
            </Button>
          }
        >
          <p>Open this section from a monitored domain.</p>
        </ErrorState>
      ) : state.status !== "ready" ? (
        <SurfaceState state={state} onRetry={state.retry} />
      ) : (
        <ReporterCoverage
          data={reporterCoverageState(state.data)}
          domain={domain}
          onRetry={state.retry}
        />
      )}
    </section>
  );
}

export function ReporterCoverage({ data, domain, onRetry = undefined }) {
  if (data === null || data.policyDomain !== domain) {
    return (
      <ErrorState
        title="Reporter coverage could not be read"
        action={
          typeof onRetry === "function" ? (
            <Button aria-label="Retry loading reporter coverage" onClick={onRetry}>
              Try again
            </Button>
          ) : null
        }
      >
        <p>The reporting evidence response was invalid.</p>
      </ErrorState>
    );
  }
  if (data.receiptEvidence === "no-receipts") {
    return (
      <EmptyState title="No aggregate or TLS report receipts observed">
        <p>
          No report receipt evidence is available for {domain}. This is absence of evidence, not a
          zero-volume report.
        </p>
        <ExpectedReporterBoundary coverage={data.expectedReporterCoverage} />
      </EmptyState>
    );
  }

  return (
    <>
      <Panel aria-label={`Reporter receipt coverage for ${domain}`}>
        <h2>Observed reporters</h2>
        <table>
          <thead>
            <tr>
              <th scope="col">Reporter</th>
              <th scope="col">Type</th>
              <th scope="col">First received</th>
              <th scope="col">Last received</th>
              <th scope="col">Cadence</th>
              <th scope="col">Receipt state</th>
            </tr>
          </thead>
          <tbody>
            {data.reporters.map((reporter) => (
              <tr
                key={`${reporter.reporterName}:${reporter.reportType}:${reporter.firstReceivedAt}`}
              >
                <td>{reporter.reporterName}</td>
                <td>{reportTypeLabel(reporter.reportType)}</td>
                <td>{formatTimestamp(reporter.firstReceivedAt)}</td>
                <td>{formatTimestamp(reporter.lastReceivedAt)}</td>
                <td>{cadenceLabel(reporter)}</td>
                <td>{receiptStateLabel(reporter)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Panel>
      <ExpectedReporterBoundary coverage={data.expectedReporterCoverage} />
    </>
  );
}

function ExpectedReporterBoundary({ coverage }) {
  return (
    <Panel aria-label="Never-reported reporter boundary">
      <h2>Never-reported reporters</h2>
      <p>{coverage.detail}</p>
    </Panel>
  );
}

function isExpectedReporterCoverage(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    value.state === "not-configured" &&
    typeof value.detail === "string" &&
    value.detail !== ""
  );
}

function isReporter(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof value.reporterName === "string" &&
    ["dmarc-aggregate", "tlsrpt"].includes(value.reportType) &&
    validTimestamp(value.firstReceivedAt) &&
    validTimestamp(value.lastReceivedAt) &&
    Number.isSafeInteger(value.receivedReportCount) &&
    value.receivedReportCount > 0 &&
    Number.isSafeInteger(value.zeroVolumeReportCount) &&
    value.zeroVolumeReportCount >= 0 &&
    value.zeroVolumeReportCount <= value.receivedReportCount &&
    (value.cadenceHours === null ||
      (typeof value.cadenceHours === "number" && value.cadenceHours >= 0)) &&
    typeof value.timeSinceLastReceiptHours === "number" &&
    value.timeSinceLastReceiptHours >= 0 &&
    (value.stoppedAfterHours === null ||
      (typeof value.stoppedAfterHours === "number" && value.stoppedAfterHours >= 0)) &&
    ["receiving", "stopped-reporting", "cadence-unavailable"].includes(value.status)
  );
}

function validTimestamp(value) {
  return typeof value === "string" && new Date(value).toISOString() === value;
}

function reportTypeLabel(type) {
  return type === "dmarc-aggregate" ? "DMARC aggregate" : "TLS report";
}

function formatTimestamp(value) {
  return formatOperatorTimestamp(value);
}

function cadenceLabel(reporter) {
  if (reporter.cadenceHours === null) return "Needs another receipt";
  return `About every ${formatHours(reporter.cadenceHours)}`;
}

function receiptStateLabel(reporter) {
  const zeroVolume =
    reporter.zeroVolumeReportCount === 0
      ? null
      : `${reporter.zeroVolumeReportCount} received report${
          reporter.zeroVolumeReportCount === 1 ? "" : "s"
        } had zero records.`;
  if (reporter.status === "stopped-reporting") {
    return `Stopped reporting: no receipt for ${formatHours(reporter.timeSinceLastReceiptHours)} (overdue after ${formatHours(reporter.stoppedAfterHours)}).${zeroVolume === null ? "" : ` ${zeroVolume}`}`;
  }
  if (reporter.status === "cadence-unavailable") {
    return `Receipt cadence is not established.${zeroVolume === null ? "" : ` ${zeroVolume}`}`;
  }
  return `Receiving; last receipt ${formatHours(reporter.timeSinceLastReceiptHours)} ago.${zeroVolume === null ? "" : ` ${zeroVolume}`}`;
}

function formatHours(value) {
  const rounded = Math.max(0, Math.round(value));
  if (rounded < 48) return `${rounded} hour${rounded === 1 ? "" : "s"}`;
  const days = Math.round(rounded / 24);
  return `${days} day${days === 1 ? "" : "s"}`;
}
