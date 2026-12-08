import { useEffect, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { Timestamp } from "./presentation.jsx";
import { calloutClass } from "./shell-primitives.jsx";

const DOWNLOAD_CONTENT_TYPE = "application/json;charset=utf-8";
const controlClass =
  "h-10 min-w-0 rounded-sm border border-border bg-raised px-3 py-2 text-sm text-ink focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-1 focus-visible:outline-ring";
const primaryButtonClass =
  "inline-flex min-h-10 w-fit items-center justify-center rounded-sm bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground hover:bg-primary/90 focus-visible:outline-1 focus-visible:outline-ring focus-visible:ring-3 focus-visible:ring-ring/50";
const tableHeadClass = "h-8 px-2 text-left text-xs font-medium text-ink-muted";
const tableCellClass = "h-9 px-2 text-sm text-ink";

export async function loadComplianceEvidence(chosenAt, request = defaultFetch) {
  const query = new URLSearchParams({ at: chosenAt });
  const response = await request(`/api/v1/compliance-evidence?${query.toString()}`, {
    headers: { accept: "application/json" },
  });
  if (!response.ok) throw new Error("Compliance evidence is unavailable.");
  const body = await response.json();
  if (body?.status !== "ok" || !isComplianceEvidencePack(body.data)) {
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
  const [state, setState] = useState({
    pack: null,
    error: "",
    loading: true,
    notice: "",
  });

  useEffect(() => {
    let active = true;
    setState({ pack: null, error: "", loading: true, notice: "" });
    void loadComplianceEvidence(chosenAt, request).then(
      (pack) => {
        if (active) setState({ pack, error: "", loading: false, notice: "" });
      },
      (error) => {
        if (active) {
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
    };
  }, [chosenAt, request]);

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
          Choose a point in time to reproduce the latest scored assessment then available for each
          monitored domain. This evidence pack does not certify compliance.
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
        <p
          className={calloutClass({ tone: "fail", className: "text-sm text-ink-soft" })}
          role="alert"
        >
          {state.error}
        </p>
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
  return (
    <section
      aria-label="Evidence-pack contents"
      className="grid min-w-0 gap-6"
      data-screen="compliance-evidence"
    >
      <section className="border-y border-border bg-surface">
        <div className="grid gap-4 px-6 py-4">
          <div>
            <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
              Evidence pack
            </p>
            <h2 className="mt-1 text-base font-semibold text-ink">Evidence pack</h2>
          </div>
          <dl className="grid gap-3 sm:grid-cols-3">
            <div>
              <dt className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
                Chosen point
              </dt>
              <dd className="mt-1 font-mono text-sm text-ink">
                <Timestamp value={pack.chosenAt} />
              </dd>
            </div>
            <div>
              <dt className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
                Schema
              </dt>
              <dd className="mt-1 font-mono text-sm text-ink">{pack.schemaVersion}</dd>
            </div>
            <div>
              <dt className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
                Monitored domains
              </dt>
              <dd className="mt-1 font-mono text-sm text-ink">{pack.summary.domains}</dd>
            </div>
          </dl>
          <p className="text-sm text-ink-soft">
            “Mandated” means the named source requires the control when its scope applies.
            “Supported, not mandated” means this posture is evidence relevant to a broader control
            that does not name these email-authentication mechanisms. Applicability remains not
            assessable here; this evidence does not certify compliance.
          </p>
        </div>
        <div
          aria-label="Scrollable control mappings"
          className="w-full max-w-full overflow-x-auto focus-visible:outline-1 focus-visible:outline-ring"
          role="region"
          tabIndex={0}
        >
          <table className="w-full min-w-[42rem] border-collapse text-sm text-ink-soft">
            <caption className="sr-only">Named control mappings and current evidence</caption>
            <thead className="text-left text-xs text-ink-muted">
              <tr className="border-y border-border">
                <th className={`${tableHeadClass} pl-6`} scope="col">
                  Framework and requirement
                </th>
                <th className={tableHeadClass} scope="col">
                  Control basis
                </th>
                <th className={tableHeadClass} scope="col">
                  Applicability
                </th>
                <th className={`${tableHeadClass} pr-6`} scope="col">
                  Evidence status
                </th>
              </tr>
            </thead>
            <tbody>
              {pack.mappings.map((mapping) => (
                <tr
                  className="border-b border-border last:border-0 hover:bg-hover"
                  key={mapping.id}
                >
                  <th className={`${tableCellClass} pl-6 text-left font-medium`} scope="row">
                    {mapping.framework} — {mapping.requirement}
                  </th>
                  <td className={tableCellClass}>
                    {mapping.basis === "mandated" ? "Mandated" : "Supported, not mandated"}
                  </td>
                  <td className={tableCellClass}>Not assessable</td>
                  <td className={`${tableCellClass} pr-6`}>
                    {statusLabel(mapping.evidenceStatus)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      {pack.mappings.map((mapping) => (
        <section
          aria-label={`${mapping.framework} ${mapping.requirement}`}
          className="border-y border-border bg-surface"
          key={`${mapping.id}-detail`}
        >
          <div className="grid gap-4 px-6 py-4">
            <div>
              <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
                Control mapping
              </p>
              <h3 className="mt-1 text-base font-semibold text-ink">
                {mapping.framework} — {mapping.requirement}
              </h3>
            </div>
            <p className="text-sm text-ink-soft">{mapping.statement}</p>
            <div className="border-t border-border pt-4">
              <h4 className="text-sm font-semibold text-ink">Findings</h4>
              {mapping.domains.length === 0 ? (
                <p className="mt-2 text-sm text-ink-soft">
                  Skipped: no active monitored domains existed at the chosen point.
                </p>
              ) : (
                <ul className="mt-3 grid gap-3 pl-5 text-sm text-ink-soft">
                  {mapping.domains.map((domain) => (
                    <li key={`${mapping.id}-${domain.policyDomain}`}>
                      <strong className="font-medium text-ink">{domain.policyDomain}</strong>:{" "}
                      {statusLabel(domain.evidenceStatus)}
                      {domain.latestAttemptFailedAt === undefined ? null : (
                        <p className="mt-1 text-ink-soft">
                          Latest assessment attempt failed at{" "}
                          <Timestamp value={domain.latestAttemptFailedAt} />.
                          {domain.assessedAt === null ? (
                            " No scored assessment is available."
                          ) : (
                            <>
                              {" "}
                              Evidence is from the assessment at{" "}
                              <Timestamp value={domain.assessedAt} />.
                            </>
                          )}
                        </p>
                      )}
                      <ul className="mt-2 grid gap-1 pl-5">
                        {domain.findings.map((finding) => (
                          <li key={`${mapping.id}-${domain.policyDomain}-${finding.checkId}`}>
                            <code className="font-mono text-xs text-ink">{finding.checkId}</code>:{" "}
                            {statusLabel(finding.status)}
                            {finding.detail === null ? "" : ` — ${finding.detail}`}
                          </li>
                        ))}
                      </ul>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </section>
      ))}
      <section className="border-y border-border bg-surface">
        <div className="grid gap-4 px-6 py-4">
          <h3 className="text-base font-semibold text-ink">Sources</h3>
          <ul className="grid gap-2 pl-5 text-sm text-ink-soft">
            {pack.sources.map((source) => (
              <li key={source.id}>
                <a className="text-primary underline underline-offset-[0.18em]" href={source.url}>
                  {source.title}
                </a>{" "}
                — source checked <Timestamp value={source.checkedAt} />
              </li>
            ))}
          </ul>
        </div>
      </section>
    </section>
  );
}

function datetimeLocalValue(timestamp) {
  return timestamp.slice(0, 19);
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
