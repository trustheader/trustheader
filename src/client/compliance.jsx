import { useEffect, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { Timestamp } from "./presentation.jsx";
import { Button, calloutClass } from "./shell-primitives.jsx";
import { readJsonResponse } from "./surface-shared.jsx";

const DOWNLOAD_CONTENT_TYPE = "application/json;charset=utf-8";
const controlClass =
  "h-10 min-w-0 rounded-sm border border-border bg-raised px-3 py-2 text-sm text-ink focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-1 focus-visible:outline-ring";
const primaryButtonClass =
  "inline-flex min-h-10 w-fit items-center justify-center rounded-sm bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground hover:bg-primary/90 focus-visible:outline-1 focus-visible:outline-ring focus-visible:ring-3 focus-visible:ring-ring/50";
const tableHeadClass = "px-4 py-2 text-left text-xs font-medium text-ink-muted sm:px-6";
const tableCellClass = "px-4 py-3 text-left text-sm text-ink wrap-anywhere sm:px-6";

export async function loadComplianceEvidence(chosenAt, request = defaultFetch, signal = undefined) {
  const query = new URLSearchParams({ at: chosenAt });
  const response = await request(`/api/v1/compliance-evidence?${query.toString()}`, {
    headers: { accept: "application/json" },
    ...(signal === undefined ? {} : { signal }),
  });
  const body = await readJsonResponse(response, {
    fallbackError: "Compliance evidence is unavailable.",
    invalidResponseError: "Compliance evidence is invalid.",
  });
  if (!isComplianceEvidencePack(body.data)) {
    throw new Error("Compliance evidence is invalid.");
  }
  return body.data;
}

export function downloadComplianceEvidencePack(pack, environment = globalThis) {
  if (!isComplianceEvidencePack(pack)) throw new Error("Compliance evidence is invalid.");
  const document = environment.document;
  const url = environment.URL;
  const BlobConstructor = environment.Blob ?? globalThis.Blob;
  if (
    !document?.body ||
    typeof document.createElement !== "function" ||
    typeof url?.createObjectURL !== "function" ||
    typeof BlobConstructor !== "function"
  ) {
    throw new Error("The compliance evidence download is unavailable in this browser.");
  }
  const blob = new BlobConstructor([`${JSON.stringify(pack, null, 2)}\n`], {
    type: DOWNLOAD_CONTENT_TYPE,
  });
  const objectUrl = url.createObjectURL(blob);
  const link = document.createElement("a");
  try {
    link.href = objectUrl;
    link.download = `compliance-evidence-${pack.chosenAt.replace(/[.:]/gu, "-")}.json`;
    link.setAttribute?.("aria-label", `Download evidence pack chosen at ${pack.chosenAt}`);
    if (link.style !== undefined) link.style.display = "none";
    document.body.appendChild(link);
    link.click();
  } finally {
    const cleanup = () => {
      link.remove?.();
      url.revokeObjectURL?.(objectUrl);
    };
    if (typeof environment.setTimeout === "function") environment.setTimeout(cleanup, 0);
    else cleanup();
  }
}

export default function CompliancePage({ request = defaultFetch }) {
  const [chosenAt, setChosenAt] = useState(() => new Date().toISOString());
  const [retryToken, setRetryToken] = useState(0);
  const [state, setState] = useState({
    pack: null,
    error: "",
    loading: true,
    notice: "",
  });

  useEffect(() => {
    let active = true;
    const controller = new globalThis.AbortController();
    setState({ pack: null, error: "", loading: true, notice: "" });
    void loadComplianceEvidence(chosenAt, request, controller.signal).then(
      (pack) => {
        if (active) setState({ pack, error: "", loading: false, notice: "" });
      },
      (error) => {
        if (active && error?.name !== "AbortError") {
          setState({
            pack: null,
            error: error instanceof Error ? error.message : "Compliance evidence is unavailable.",
            loading: false,
            notice: "",
          });
        }
      },
    );
    return () => {
      active = false;
      controller.abort();
    };
  }, [chosenAt, request, retryToken]);

  function download() {
    if (state.pack === null) return;
    try {
      downloadComplianceEvidencePack(state.pack);
      setState((current) => ({
        ...current,
        notice: "Evidence pack download started.",
      }));
    } catch (error) {
      setState((current) => ({
        ...current,
        error: error instanceof Error ? error.message : "The compliance evidence download failed.",
      }));
    }
  }

  return (
    <section
      aria-label="Compliance evidence"
      className="grid min-w-0 gap-6 text-ink"
      data-v2-list="compliance"
    >
      <header className="grid min-w-0 gap-1">
        <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
          Policy
        </p>
        <h1 className="text-lg font-semibold text-ink">Compliance evidence</h1>
        <p className="mt-1 text-sm text-ink-soft">
          Point-in-time assessment evidence, not a compliance certification.
        </p>
      </header>
      <form
        aria-label="Evidence point picker"
        className="grid min-w-0 items-end gap-3 border-y border-border bg-surface px-6 py-4 sm:grid-cols-[minmax(0,18rem)_auto]"
        onSubmit={(event) => {
          event.preventDefault();
          const value = new FormData(event.currentTarget).get("chosenAt");
          if (typeof value === "string") {
            const parsed = new Date(value);
            if (!Number.isNaN(parsed.valueOf())) setChosenAt(parsed.toISOString());
          }
        }}
      >
        <label className="grid min-w-0 gap-1 text-xs text-ink-soft" htmlFor="compliance-chosen-at">
          Evidence point
          <input
            className={controlClass}
            id="compliance-chosen-at"
            name="chosenAt"
            type="datetime-local"
            step="1"
            defaultValue={datetimeLocalValue(chosenAt)}
          />
        </label>
        <button className={primaryButtonClass} type="submit">
          Load evidence point
        </button>
      </form>
      {state.loading ? (
        <p className={calloutClass({ className: "text-sm text-ink-soft" })} role="status">
          Building compliance evidence…
        </p>
      ) : null}
      {state.error ? (
        <section
          className={calloutClass({ tone: "fail", className: "grid gap-3 text-sm text-ink-soft" })}
          role="alert"
        >
          <p>{state.error}</p>
          <Button
            aria-label="Retry loading compliance evidence"
            className="w-fit"
            onClick={() => setRetryToken((current) => current + 1)}
            type="button"
          >
            Try again
          </Button>
        </section>
      ) : null}
      {state.pack === null ? null : (
        <>
          <ComplianceEvidenceView pack={state.pack} />
          <button className={primaryButtonClass} onClick={download} type="button">
            Download evidence pack
          </button>
        </>
      )}
      <p aria-live="polite" className="min-h-5 text-sm text-ink-soft" role="status">
        {state.notice}
      </p>
    </section>
  );
}

export function ComplianceEvidenceView({ pack }) {
  const [mappingId, setMappingId] = useState("");
  const mapping = pack.mappings.find((item) => item.id === mappingId) ?? pack.mappings[0];
  return (
    <section
      aria-label="Evidence-pack contents"
      className="grid min-w-0 gap-6"
      data-screen="compliance-evidence"
    >
      <section className="min-w-0 border-y border-border bg-surface">
        <div className="grid min-w-0 gap-3 px-4 py-3 sm:px-6">
          <div>
            <h2 className="text-base font-semibold text-ink">Evidence by domain</h2>
            <p className="text-xs text-ink-muted">
              <span className="font-mono">{pack.summary.domains}</span>{" "}
              {pack.summary.domains === 1 ? "monitored domain" : "monitored domains"} at{" "}
              <Timestamp className="font-mono" value={pack.chosenAt} />
            </p>
          </div>
          {mapping === undefined ? null : (
            <div className="grid min-w-0 max-w-xl gap-1 text-xs text-ink-soft">
              <label htmlFor="compliance-control-mapping">Control mapping</label>
              <select
                className={`${controlClass} w-full`}
                id="compliance-control-mapping"
                onChange={(event) => setMappingId(event.target.value)}
                value={mapping.id}
              >
                {pack.mappings.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.framework} - {item.requirement}
                  </option>
                ))}
              </select>
            </div>
          )}
          {mapping === undefined ? null : (
            <p className="text-xs text-ink-soft">
              Applicability: <strong className="font-medium text-ink">Not assessable</strong>. The
              snapshot does not establish whether this requirement applies.
            </p>
          )}
        </div>
        {mapping === undefined ? (
          <p className="px-4 py-3 text-sm text-ink-soft sm:px-6">
            No control mappings in this pack.
          </p>
        ) : (
          <>
            {mapping.domains.length === 0 ? (
              <p className="border-t border-border px-4 py-3 text-sm text-ink-soft sm:px-6">
                No active monitored domains existed at the chosen point.
              </p>
            ) : (
              <DomainEvidenceMatrix mapping={mapping} />
            )}
            <div className="grid gap-1 border-t border-border px-4 py-3 text-sm text-ink-soft sm:px-6">
              <h3 className="font-semibold text-ink">
                {mapping.framework} - {mapping.requirement}
              </h3>
              <p>
                {mapping.basis === "mandated"
                  ? "Mandated when applicable"
                  : "Supported, not mandated"}
              </p>
              <p>{mapping.statement} This evidence does not certify compliance.</p>
            </div>
          </>
        )}
      </section>
      <section className="min-w-0 border-y border-border bg-surface">
        <div className="grid gap-4 px-6 py-4">
          <h3 className="text-base font-semibold text-ink">Sources</h3>
          <ul className="grid gap-2 pl-5 text-sm text-ink-soft">
            {pack.sources.map((source) => (
              <li key={source.id}>
                <a className="text-primary underline underline-offset-[0.18em]" href={source.url}>
                  {source.title}
                </a>{" "}
                - source checked <Timestamp value={source.checkedAt} />
              </li>
            ))}
          </ul>
          <p className="text-xs text-ink-muted">Export schema: {pack.schemaVersion}</p>
        </div>
      </section>
    </section>
  );
}

function DomainEvidenceMatrix({ mapping }) {
  return (
    <div
      aria-label="Scrollable control mappings"
      className="w-full max-w-full overflow-x-auto focus-visible:outline-1 focus-visible:outline-ring"
      role="region"
      tabIndex={0}
    >
      <table className="w-full table-fixed border-collapse" data-compliance-domain-matrix="">
        <caption className="sr-only">Named control mappings and current evidence</caption>
        <thead>
          <tr className="border-y border-border bg-raised">
            <th className={`${tableHeadClass} w-2/5 md:w-1/3`} scope="col">
              Domain and assessment
            </th>
            <th className={tableHeadClass} scope="col">
              Control evidence and findings
            </th>
          </tr>
        </thead>
        <tbody>
          {mapping.domains.map((domain) => (
            <tr
              className="border-b border-border align-top last:border-0"
              key={domain.policyDomain}
            >
              <th className={`${tableCellClass} font-normal`} scope="row">
                <span className="font-mono font-semibold">{domain.policyDomain}</span>
                <AssessmentProvenance domain={domain} />
              </th>
              <td className={tableCellClass}>
                <EvidenceStatus
                  status={domain.assessedAt == null ? "skipped" : domain.evidenceStatus}
                />
                <DomainFindings domain={domain} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function AssessmentProvenance({ domain }) {
  return (
    <>
      {domain.latestAttemptFailedAt === undefined ? null : (
        <p className="mt-2 text-xs text-fail">
          Latest assessment attempt failed at{" "}
          <Timestamp className="font-mono" value={domain.latestAttemptFailedAt} />.
        </p>
      )}
      {domain.assessedAt == null ? null : (
        <p className="mt-2 text-xs text-ink-soft">
          {domain.latestAttemptFailedAt === undefined
            ? "Assessed at "
            : "Evidence is from the assessment at "}
          <Timestamp className="font-mono" value={domain.assessedAt} />.
        </p>
      )}
    </>
  );
}

const checkLabels = new Map([
  ["spf-record", "SPF record"],
  ["dkim-observed-selector-records", "DKIM records for observed selectors"],
  ["dmarc-policy", "DMARC policy"],
  ["hygiene-bulk-sender", "Bulk sender authentication"],
]);

function DomainFindings({ domain }) {
  if (domain.assessedAt == null) {
    return (
      <p className="mt-1 text-sm text-ink-soft">
        There was no scored assessment at the chosen point.
      </p>
    );
  }
  if (domain.findings.length === 0) {
    return <p className="mt-1 text-sm text-ink-soft">No mapped checks were recorded.</p>;
  }
  // Keep the API's statuses. Put failures first, even if an earlier check passed.
  const findings = [
    ...domain.findings.filter((finding) => finding.status === "fail"),
    ...domain.findings.filter((finding) => finding.status !== "fail"),
  ];
  return (
    <ul className="mt-2 grid gap-2">
      {findings.map((finding) => (
        <li key={finding.checkId}>
          <strong className="font-medium">
            {checkLabels.get(finding.checkId) ?? finding.checkId}
          </strong>
          : {statusLabel(finding.status)}
          <FindingDetail finding={finding} />
        </li>
      ))}
    </ul>
  );
}

function FindingDetail({ finding }) {
  const detail = typeof finding.detail === "string" ? finding.detail.trim() : "";
  const explanation =
    detail ||
    (finding.status === "skipped"
      ? "This check did not run."
      : finding.status === "error"
        ? "This check could not return a result."
        : null);
  return explanation === null ? null : <p className="text-xs text-ink-soft">{explanation}</p>;
}

function EvidenceStatus({ status }) {
  const [symbol, colour, label] =
    status === "pass"
      ? ["■", "text-ok", "Checks passed"]
      : status === "fail"
        ? ["●", "text-fail", "Checks failed"]
        : status === "error"
          ? ["●", "text-fail", "Evidence unavailable"]
          : status === "warn"
            ? ["◆", "text-warn", "Warnings"]
            : status === "skipped"
              ? ["○", "text-ink-muted", "Not assessable"]
              : ["▫", "text-ink-muted", "Informational"];
  return (
    <p className={`font-semibold ${colour}`}>
      <span aria-hidden="true">{symbol} </span>
      {label}
    </p>
  );
}

export function datetimeLocalValue(timestamp) {
  const date = new Date(timestamp);
  if (Number.isNaN(date.valueOf())) return "";
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 19);
}

function statusLabel(status) {
  return `${status.slice(0, 1).toUpperCase()}${status.slice(1)}`;
}

function isComplianceEvidencePack(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    value.schemaVersion === "compliance-evidence.v1" &&
    typeof value.chosenAt === "string" &&
    typeof value.generatedAt === "string" &&
    Array.isArray(value.sources) &&
    value.sources.every(
      (source) =>
        source !== null &&
        typeof source === "object" &&
        typeof source.id === "string" &&
        typeof source.title === "string" &&
        typeof source.url === "string" &&
        typeof source.checkedAt === "string",
    ) &&
    Array.isArray(value.mappings) &&
    value.mappings.every(isMapping) &&
    value.summary !== null &&
    typeof value.summary === "object" &&
    Number.isSafeInteger(value.summary.domains) &&
    Number.isSafeInteger(value.summary.mappings)
  );
}

function isMapping(mapping) {
  return (
    mapping !== null &&
    typeof mapping === "object" &&
    typeof mapping.id === "string" &&
    typeof mapping.framework === "string" &&
    typeof mapping.requirement === "string" &&
    ["mandated", "supported"].includes(mapping.basis) &&
    mapping.applicability === "not-assessable" &&
    typeof mapping.statement === "string" &&
    typeof mapping.sourceId === "string" &&
    isStatus(mapping.evidenceStatus) &&
    Array.isArray(mapping.domains) &&
    mapping.domains.every(
      (domain) =>
        domain !== null &&
        typeof domain === "object" &&
        typeof domain.policyDomain === "string" &&
        (domain.latestAttemptFailedAt === undefined ||
          (typeof domain.latestAttemptFailedAt === "string" &&
            (domain.assessedAt === null || typeof domain.assessedAt === "string"))) &&
        isStatus(domain.evidenceStatus) &&
        Array.isArray(domain.findings) &&
        domain.findings.every(
          (finding) =>
            finding !== null &&
            typeof finding === "object" &&
            typeof finding.checkId === "string" &&
            isStatus(finding.status),
        ),
    )
  );
}

function isStatus(value) {
  return ["pass", "fail", "warn", "info", "skipped", "error"].includes(value);
}
