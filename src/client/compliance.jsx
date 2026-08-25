import { useEffect, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { Button } from "./design-system.jsx";
import { Timestamp } from "./presentation.jsx";

const DOWNLOAD_CONTENT_TYPE = "application/json;charset=utf-8";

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
    <section aria-label="Compliance evidence">
      <h1>Compliance evidence</h1>
      <p>
        Choose a point in time to reproduce the latest completed assessment then available for each
        monitored domain. This evidence pack does not certify compliance.
      </p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const value = new FormData(event.currentTarget).get("chosenAt");
          if (typeof value === "string") {
            const parsed = new Date(value);
            if (!Number.isNaN(parsed.valueOf())) setChosenAt(parsed.toISOString());
          }
        }}
      >
        <label htmlFor="compliance-chosen-at">Evidence point</label>
        <input
          id="compliance-chosen-at"
          name="chosenAt"
          type="datetime-local"
          step="1"
          defaultValue={datetimeLocalValue(chosenAt)}
        />
        <Button type="submit">Load evidence point</Button>
      </form>
      {state.loading ? <p role="status">Building compliance evidence…</p> : null}
      {state.error ? <p role="alert">{state.error}</p> : null}
      {state.pack === null ? null : (
        <>
          <ComplianceEvidenceView pack={state.pack} />
          <Button onClick={download}>Download evidence pack</Button>
        </>
      )}
      <p role="status" aria-live="polite">
        {state.notice}
      </p>
    </section>
  );
}

export function ComplianceEvidenceView({ pack }) {
  return (
    <section aria-label="Evidence-pack contents" data-screen="compliance-evidence">
      <h2>Evidence pack</h2>
      <dl>
        <dt>Chosen point</dt>
        <dd>
          <Timestamp value={pack.chosenAt} />
        </dd>
        <dt>Schema</dt>
        <dd>{pack.schemaVersion}</dd>
        <dt>Monitored domains</dt>
        <dd>{pack.summary.domains}</dd>
      </dl>
      <p>
        “Mandated” means the named source requires the control when its scope applies. “Supported,
        not mandated” means this posture is evidence relevant to a broader control that does not
        name these email-authentication mechanisms. Applicability remains not assessable here; this
        evidence does not certify compliance.
      </p>
      <table>
        <caption>Named control mappings and current evidence</caption>
        <thead>
          <tr>
            <th scope="col">Framework and requirement</th>
            <th scope="col">Control basis</th>
            <th scope="col">Applicability</th>
            <th scope="col">Evidence status</th>
          </tr>
        </thead>
        <tbody>
          {pack.mappings.map((mapping) => (
            <tr key={mapping.id}>
              <th scope="row">
                {mapping.framework} — {mapping.requirement}
              </th>
              <td>{mapping.basis === "mandated" ? "Mandated" : "Supported, not mandated"}</td>
              <td>Not assessable</td>
              <td>{statusLabel(mapping.evidenceStatus)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {pack.mappings.map((mapping) => (
        <section
          key={`${mapping.id}-detail`}
          aria-label={`${mapping.framework} ${mapping.requirement}`}
        >
          <h3>
            {mapping.framework} — {mapping.requirement}
          </h3>
          <p>{mapping.statement}</p>
          {mapping.domains.length === 0 ? (
            <p>Skipped: no active monitored domains existed at the chosen point.</p>
          ) : (
            <ul>
              {mapping.domains.map((domain) => (
                <li key={`${mapping.id}-${domain.policyDomain}`}>
                  <strong>{domain.policyDomain}</strong>: {statusLabel(domain.evidenceStatus)}
                  <ul>
                    {domain.findings.map((finding) => (
                      <li key={`${mapping.id}-${domain.policyDomain}-${finding.checkId}`}>
                        <code>{finding.checkId}</code>: {statusLabel(finding.status)}
                        {finding.detail === null ? "" : ` — ${finding.detail}`}
                      </li>
                    ))}
                  </ul>
                </li>
              ))}
            </ul>
          )}
        </section>
      ))}
      <h3>Sources</h3>
      <ul>
        {pack.sources.map((source) => (
          <li key={source.id}>
            <a className="inline-link" href={source.url}>
              {source.title}
            </a>{" "}
            — source checked <Timestamp value={source.checkedAt} />
          </li>
        ))}
      </ul>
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
