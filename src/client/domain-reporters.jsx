import { StatusWord } from "@m7kni/ui";
import { InfoIcon, WarningIcon } from "@phosphor-icons/react";

import { formatOperatorTimestamp } from "./presentation.jsx";
import { Button, calloutClass, ErrorState } from "./shell-primitives.jsx";
import { SurfaceState, useSurface } from "./surface-shared.jsx";

export function reporterCoveragePath(domain) {
  return `/api/v1/reporter-coverage?policyDomain=${encodeURIComponent(domain)}`;
}
export function domainFromReporterPath(pathname) {
  const match = /^\/domains\/([^/]+)\/reporters$/u.exec(pathname.replace(/\/+$/u, ""));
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
  )
    return null;
  if (!value.reporters.every(isReporter)) return null;
  return value;
}

export default function DomainReportersPage({ pathname = globalThis.location?.pathname ?? "" }) {
  const domain = domainFromReporterPath(pathname);
  const state = useSurface(domain === null ? null : reporterCoveragePath(domain));
  return (
    <section
      aria-labelledby="domain-reporters-heading"
      className="grid min-w-0 gap-6 text-ink"
      data-v2-list="reporters"
    >
      <header className="border-b border-border pb-5">
        <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
          Domain reporting evidence
        </p>
        <h1 className="mt-1 text-lg font-semibold" id="domain-reporters-heading">
          Reporter coverage
        </h1>
        <p className="mt-1 text-sm text-ink-soft">
          Receipt history shows which organisations have sent aggregate or TLS reports for this
          domain. A missing receipt is not a zero-volume report.
        </p>
      </header>
      {domain === null ? (
        <ErrorState
          title="Reporter coverage route is invalid"
          action={
            <a className={linkClass} href="/domains">
              Choose a monitored domain
            </a>
          }
        >
          Open this section from a monitored domain.
        </ErrorState>
      ) : null}
      {domain !== null && state.status !== "ready" ? (
        <SurfaceState state={state} onRetry={state.retry} />
      ) : null}
      {domain !== null && state.status === "ready" ? (
        <ReporterCoverage
          data={reporterCoverageState(state.data)}
          domain={domain}
          onRetry={state.retry}
        />
      ) : null}
    </section>
  );
}

export function ReporterCoverage({ data, domain, onRetry = undefined }) {
  if (data === null || data.policyDomain !== domain)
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
        The reporting evidence response was invalid.
      </ErrorState>
    );
  if (data.receiptEvidence === "no-receipts")
    return (
      <section className={calloutClass()} role="status">
        <div className="flex gap-2">
          <InfoIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-ink-muted" />
          <div>
            <h2 className="text-sm font-semibold">No aggregate or TLS report receipts observed</h2>
            <p className="mt-1 text-sm text-ink-soft">
              No report receipt evidence is available for {domain}. This is absence of evidence, not
              a zero-volume report.
            </p>
          </div>
        </div>
        <ExpectedReporterBoundary coverage={data.expectedReporterCoverage} />
      </section>
    );
  return (
    <div className="grid min-w-0 gap-6">
      <TableRegion label={`Scrollable reporter receipt coverage for ${domain} table`}>
        <table>
          <caption>Observed reporters</caption>
          <thead>
            <tr>
              <th scope="col">Reporter</th>
              <th scope="col">Type</th>
              <th scope="col">First received</th>
              <th scope="col">Last received</th>
              <th scope="col">Origins</th>
              <th scope="col">Live cadence</th>
              <th scope="col">Receipt state</th>
            </tr>
          </thead>
          <tbody>
            {data.reporters.map((reporter) => (
              <tr
                key={`${reporter.reporterName}:${reporter.reportType}:${reporter.firstReceivedAt}`}
              >
                <th scope="row">{reporter.reporterName}</th>
                <td>{reportTypeLabel(reporter.reportType)}</td>
                <td>{formatTimestamp(reporter.firstReceivedAt)}</td>
                <td>{formatTimestamp(reporter.lastReceivedAt)}</td>
                <td>
                  <OriginBreakdown reporter={reporter} />
                </td>
                <td>{cadenceLabel(reporter)}</td>
                <td>
                  <ReceiptState reporter={reporter} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </TableRegion>
      <ExpectedReporterBoundary coverage={data.expectedReporterCoverage} />
    </div>
  );
}

function OriginBreakdown({ reporter }) {
  const inclusion = reporter.inclusionOrigins;
  const receipts = reporter.receiptOrigins;
  if (inclusion === undefined || receipts === undefined) return "Origin breakdown unavailable";
  return (
    <div className="grid gap-1 py-2 text-xs">
      <span>{`Authentically included: ${inclusion["authentically-included"]}; Operator included: ${inclusion["operator-included"]}; Unassessed: ${inclusion.unassessed}`}</span>
      <span>{`Live SMTP: ${receipts.smtp}; Live HTTP TLS: ${receipts["http-tlsrpt"]}; Imported: ${receipts["operator-upload"]}; Unknown: ${receipts.unknown}`}</span>
    </div>
  );
}

function ReceiptState({ reporter }) {
  const text = receiptStateLabel(reporter);
  if (reporter.status === "receiving") return <StatusWord note={text} status="ok" />;
  if (reporter.status === "stopped-reporting") return <StatusWord note={text} status="fail" />;
  return (
    <span className="inline-flex items-start gap-2 text-sm text-ink-soft">
      <WarningIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-warn" />
      {text}
    </span>
  );
}
function ExpectedReporterBoundary({ coverage }) {
  return (
    <section
      aria-label="Never-reported reporter boundary"
      className="border-y border-border bg-surface px-6 py-4"
    >
      <h2 className="text-base font-semibold">Never-reported reporters</h2>
      <p className="mt-1 text-sm text-ink-soft">{coverage.detail}</p>
    </section>
  );
}
function TableRegion({ label, children }) {
  return (
    <div
      aria-label={label}
      className="w-full max-w-full overflow-x-auto border-y border-border bg-surface focus-visible:outline-1 focus-visible:outline-ring focus-visible:ring-3 focus-visible:ring-ring/50 [&_table]:min-w-[52rem] [&_table]:w-full [&_table]:border-collapse [&_table]:text-ink-soft [&_caption]:sr-only [&_th]:h-8 [&_th]:px-3 [&_th]:text-left [&_th]:text-xs [&_th]:font-medium [&_thead_th]:text-ink-muted [&_tbody_th]:text-ink [&_td]:h-10 [&_td]:px-3 [&_td]:text-sm [&_tbody_tr]:border-t [&_tbody_tr]:border-border"
      role="region"
      tabIndex={0}
    >
      {children}
    </div>
  );
}
const linkClass =
  "inline-flex min-h-10 items-center rounded-sm bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground hover:bg-primary/80 focus-visible:outline-1 focus-visible:outline-ring focus-visible:ring-3 focus-visible:ring-ring/50";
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
    (value.timeSinceLastReceiptHours === null ||
      (typeof value.timeSinceLastReceiptHours === "number" &&
        Number.isFinite(value.timeSinceLastReceiptHours) &&
        value.timeSinceLastReceiptHours >= 0)) &&
    validOriginCounts(
      value.inclusionOrigins,
      ["authentically-included", "operator-included", "unassessed"],
      value.receivedReportCount,
    ) &&
    validOriginCounts(
      value.receiptOrigins,
      ["smtp", "http-tlsrpt", "operator-upload", "unknown"],
      value.receivedReportCount,
    ) &&
    (value.stoppedAfterHours === null ||
      (typeof value.stoppedAfterHours === "number" && value.stoppedAfterHours >= 0)) &&
    ["receiving", "stopped-reporting", "cadence-unavailable"].includes(value.status)
  );
}
function validOriginCounts(value, keys, total) {
  if (value === undefined) return true;
  return (
    value !== null &&
    typeof value === "object" &&
    keys.every((key) => Number.isSafeInteger(value[key]) && value[key] >= 0) &&
    keys.reduce((sum, key) => sum + value[key], 0) === total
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
  if (reporter.cadenceHours === null) return "Needs two live receipts";
  return `About every ${formatHours(reporter.cadenceHours)}`;
}
function receiptStateLabel(reporter) {
  const zeroVolume =
    reporter.zeroVolumeReportCount === 0
      ? null
      : `${reporter.zeroVolumeReportCount} received report${reporter.zeroVolumeReportCount === 1 ? "" : "s"} had zero records.`;
  if (reporter.status === "stopped-reporting")
    return `Stopped reporting: no receipt for ${formatHours(reporter.timeSinceLastReceiptHours)} (live receipts; overdue after ${formatHours(reporter.stoppedAfterHours)}).${zeroVolume === null ? "" : ` ${zeroVolume}`}`;
  if (reporter.status === "cadence-unavailable")
    return `Live receipt cadence is not established; imports and unknown origins do not establish health.${zeroVolume === null ? "" : ` ${zeroVolume}`}`;
  return `Receiving; last live receipt ${formatHours(reporter.timeSinceLastReceiptHours)} ago.${zeroVolume === null ? "" : ` ${zeroVolume}`}`;
}
function formatHours(value) {
  if (value < 1) {
    if (value < 1 / 60) return "less than a minute";
    const minutes = Math.max(1, Math.round(value * 60));
    return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  }
  const rounded = Math.max(1, Math.round(value));
  if (rounded < 48) return `${rounded} hour${rounded === 1 ? "" : "s"}`;
  const days = Math.round(rounded / 24);
  return `${days} day${days === 1 ? "" : "s"}`;
}
