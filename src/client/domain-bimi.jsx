import { Timestamp } from "./presentation.jsx";
import { CopyButton } from "./copy-button.jsx";
import { StatusWord } from "@m7kni/ui";
import { useCallback, useEffect, useState } from "react";
import { defaultFetch } from "../shared/fetcher.ts";
import { EmptySurface, Region, RouteLoadingState } from "./shell-primitives.jsx";
import { useStatusAnnouncement } from "./status-announcer.jsx";
import { pageDomain, requestData, SurfaceError, useLoad } from "./surface-shared.jsx";

export function domainHostedBimiHref(domain) {
  return `/api/v1/domains/${encodeURIComponent(domain)}/hosted-bimi`;
}

export function domainBimiReportingHref(domain) {
  return `/api/v1/domains/${encodeURIComponent(domain)}/bimi-reporting`;
}

export default function DomainBimiPage({ domain, request = defaultFetch }) {
  // Held here because the assets panel closes while the page reads the state an upload changed.
  const [message, setMessage] = useState(null);
  const announce = useStatusAnnouncement();
  useEffect(() => {
    if (message !== null) announce(message);
  }, [announce, message]);
  const hosted = useLoad(
    useCallback(
      async (signal) =>
        requestData(domainHostedBimiHref(pageDomain(domain)), {
          request,
          signal,
          validate: validHostedBimi,
          fallbackError: "Hosted BIMI could not be loaded.",
        }),
      [domain, request],
    ),
  );
  const reporting = useLoad(
    useCallback(
      async (signal) =>
        requestData(domainBimiReportingHref(pageDomain(domain)), {
          request,
          signal,
          validate: validBimiReporting,
          fallbackError: "BIMI reporting evidence could not be loaded.",
        }),
      [domain, request],
    ),
  );

  return (
    <section
      aria-label="Hosted BIMI"
      className="grid min-w-0 gap-6 text-ink"
      data-screen="domain-bimi"
      data-v2-list="bimi"
    >
      <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
        Hosted brand indicator
      </p>
      <h1 className="text-lg font-semibold text-ink">Hosted BIMI for {domain}</h1>
      <p className="text-sm text-ink-soft">
        Upload the SVG Tiny P/S logo first, then its matching mark certificate. Changing the logo
        clears the certificate. The logo profile and the certificate’s PEM structure, validity
        window, chain linkage, and leaf DNS name are checked before storage. The certificate must
        contain the BIMI extended key usage and the SHA-256 hash of this logo. Certificate authority
        trust is not established because this runtime has no receiver trust store.
      </p>
      {hosted.status === "loading" ? <RouteLoadingState label="Loading hosted BIMI" /> : null}
      {hosted.status === "error" ? (
        <SurfaceError
          detail={hosted.detail}
          onRetry={hosted.retry}
          title="Hosted BIMI is unavailable"
        />
      ) : null}
      {hosted.status === "ready" ? (
        <HostedBimiAssets
          data={hosted.data}
          message={message}
          refresh={hosted.retry}
          request={request}
          setMessage={setMessage}
        />
      ) : null}
      <BimiReportingPanel state={reporting} />
    </section>
  );
}

function HostedBimiAssets({ data, message, refresh, request, setMessage }) {
  const upload = async (event, kind) => {
    const input = event.currentTarget;
    const file = input.files?.[0];
    if (file === undefined) return;
    input.value = "";
    setMessage(`Uploading ${kind}…`);
    try {
      const uploadPath =
        kind === "logo"
          ? `${domainHostedBimiHref(data.domain)}/logo`
          : `${domainHostedBimiHref(data.domain)}/certificate`;
      const response = await request(uploadPath, {
        method: "PUT",
        headers: {
          "content-type": kind === "logo" ? "image/svg+xml" : "application/pem-certificate-chain",
        },
        body: file,
      });
      const body = await response.json().catch(() => null);
      if (!response.ok || body?.status !== "ok") {
        throw new Error(body?.error?.message ?? "Asset upload was rejected.");
      }
      setMessage(`${kind === "logo" ? "Logo" : "Certificate"} uploaded and validated.`);
      refresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Asset upload was rejected.");
    }
  };
  return (
    <div>
      <Region aria-label="Hosted BIMI assets">
        <h2>Assets</h2>
        <label>
          SVG Tiny P/S logo{" "}
          <input
            className="min-h-0 mt-2 block min-w-0 text-sm text-ink file:mr-3 file:rounded-sm file:border file:border-border file:bg-surface file:px-3 file:py-1.5 file:text-sm file:font-medium file:text-ink hover:file:bg-hover focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
            type="file"
            accept="image/svg+xml"
            onChange={(event) => void upload(event, "logo")}
          />
        </label>
        <p>{data.logoUploaded ? "Validated logo stored." : "No validated logo stored."}</p>
        <label>
          Mark certificate chain{" "}
          <input
            className="min-h-0 mt-2 block min-w-0 text-sm text-ink file:mr-3 file:rounded-sm file:border file:border-border file:bg-surface file:px-3 file:py-1.5 file:text-sm file:font-medium file:text-ink hover:file:bg-hover focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
            type="file"
            accept="application/pem-certificate-chain,.pem"
            onChange={(event) => void upload(event, "certificate")}
          />
        </label>
        <p>
          {data.certificateUploaded
            ? "Validated certificate stored."
            : "No validated certificate stored."}
        </p>
        {message === null ? null : <p>{message}</p>}
      </Region>
      <Region aria-label="Generated BIMI DNS record">
        <h2>Generated BIMI DNS record</h2>
        {data.record === null ? (
          <EmptySurface title="Record not ready">
            <p>Upload both validated assets before a record can be generated.</p>
          </EmptySurface>
        ) : (
          <>
            <code>{data.record}</code>
            <CopyButton key={data.record} name="BIMI record" value={data.record} />
            <p>{data.publishing}</p>
          </>
        )}
      </Region>
    </div>
  );
}

function BimiReportingPanel({ state }) {
  return (
    <Region aria-label="BIMI reporting evidence" data-bimi-reporting-state={state.status}>
      <h2>BIMI reporting evidence</h2>
      <p>
        This is typed evidence reported by mail infrastructure. It is separate from hosted assets
        and does not claim DNS, authentication, or brand-posture success.
      </p>
      {state.status === "loading" ? (
        <RouteLoadingState label="Loading BIMI reporting evidence" />
      ) : null}
      {state.status === "error" ? (
        <SurfaceError
          detail={state.detail}
          onRetry={state.retry}
          title="Reporting evidence is unavailable"
        />
      ) : null}
      {state.status === "ready" ? <BimiReportingState data={state.data} /> : null}
    </Region>
  );
}

export function BimiReportingState({ data }) {
  if (data.state === "absent") {
    return (
      <EmptySurface title="No BIMI reporting evidence">
        <p>
          No BIMI reporting extension evidence has been stored for this active domain. This is an
          absence of evidence, not a pass or failure.
        </p>
      </EmptySurface>
    );
  }

  const malformed = data.state === "malformed";
  return (
    <div>
      <ReportingStatus tone={malformed ? "warn" : "neutral"}>
        {malformed ? "Malformed report evidence" : "Available report evidence"}
      </ReportingStatus>
      {malformed ? (
        <p>
          The saved report could not be read. Review the issues below; this is not a posture
          verdict.
        </p>
      ) : null}
      <dl>
        <dt>Observed namespace</dt>
        <dd>
          <span data-bimi-reporting-namespace>{data.namespace}</span>
        </dd>
        <dt>Report ID</dt>
        <dd>{data.reportId}</dd>
        <dt>Observed at</dt>
        <dd>
          <Timestamp value={data.observedAt} />
        </dd>
      </dl>
      {data.issues.length === 0 ? null : (
        <div>
          <h3>Projection issues</h3>
          <ul>
            {data.issues.map((issue) => (
              <li key={issue}>{issue}</li>
            ))}
          </ul>
        </div>
      )}
      <BimiReportingProjectionView projection={data.projection} />
    </div>
  );
}

function BimiReportingProjectionView({ projection }) {
  if (projection === null || projection.domains.length === 0) {
    return <p>No domain assertions were included in the typed projection.</p>;
  }
  return (
    <div>
      <h3>Reported assertions</h3>
      <p>The values below are observations from the report extension, not calculated posture.</p>
      <ol>
        {projection.domains.map((domain, domainIndex) => (
          <li key={`${domain.alignedDomain ?? "aligned"}-${domainIndex}`}>
            <p>
              <strong>Aligned domain:</strong> {displayValue(domain.alignedDomain)}
              <br />
              <strong>Assertion domain:</strong> {displayValue(domain.assertionDomain)}
            </p>
            {domain.assertions.length === 0 ? (
              <p>No assertions were included.</p>
            ) : (
              <ul>
                {domain.assertions.map((assertion, assertionIndex) => (
                  <li key={`${assertion.selector ?? "assertion"}-${assertionIndex}`}>
                    <p>
                      <strong>Selector:</strong> {displayValue(assertion.selector)}
                      <br />
                      <strong>Logo:</strong> {displayValue(assertion.logo)}
                      <br />
                      <strong>Authority evidence:</strong>{" "}
                      {displayValue(assertion.authorityEvidence)}
                    </p>
                    {assertion.evidence === null ? null : (
                      <p>
                        <strong>Evidence document:</strong> {displayValue(assertion.evidence.type)}{" "}
                        ({displayValue(assertion.evidence.url)})
                      </p>
                    )}
                    {assertion.errors.length === 0 ? null : (
                      <ul>
                        {assertion.errors.map((error, errorIndex) => (
                          <li key={`${error.category}-${errorIndex}`}>
                            {error.category} / {displayValue(error.class)} /{" "}
                            {displayValue(error.type)}
                            {error.count === null ? "" : ` (${String(error.count)})`}
                            {error.description === null ? "" : `: ${error.description}`}
                          </li>
                        ))}
                      </ul>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </li>
        ))}
      </ol>
    </div>
  );
}

function validHostedBimi(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof value.domain === "string" &&
    typeof value.logoUploaded === "boolean" &&
    typeof value.certificateUploaded === "boolean" &&
    typeof value.ready === "boolean" &&
    (typeof value.record === "string" || value.record === null) &&
    typeof value.publishing === "string"
  );
}

export function validBimiReporting(value) {
  if (
    value === null ||
    typeof value !== "object" ||
    typeof value.policyDomain !== "string" ||
    !["absent", "available", "malformed"].includes(value.state) ||
    !Array.isArray(value.issues) ||
    !value.issues.every((issue) => typeof issue === "string")
  ) {
    return false;
  }
  if (value.state === "absent") {
    return (
      value.namespace === null &&
      value.reportId === null &&
      value.observedAt === null &&
      value.projection === null &&
      value.issues.length === 0
    );
  }
  return (
    typeof value.namespace === "string" &&
    Number.isSafeInteger(value.reportId) &&
    value.reportId > 0 &&
    typeof value.observedAt === "string" &&
    validBimiProjection(value.projection, value.state, value.namespace)
  );
}

function validBimiProjection(value, state, namespace) {
  return (
    value !== null &&
    typeof value === "object" &&
    value.status === state &&
    value.draftVersion === "draft-adams-bimi-reporting-11" &&
    value.namespace === namespace &&
    Array.isArray(value.issues) &&
    value.issues.every((issue) => typeof issue === "string") &&
    Array.isArray(value.domains) &&
    value.domains.every(validBimiDomain)
  );
}

function validBimiDomain(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    (typeof value.alignedDomain === "string" || value.alignedDomain === null) &&
    (typeof value.assertionDomain === "string" || value.assertionDomain === null) &&
    Array.isArray(value.assertions) &&
    value.assertions.every(validBimiAssertion)
  );
}

function validBimiAssertion(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    (typeof value.selector === "string" || value.selector === null) &&
    (typeof value.logo === "string" || value.logo === null) &&
    (typeof value.authorityEvidence === "string" || value.authorityEvidence === null) &&
    (value.evidence === null || validBimiEvidenceDocument(value.evidence)) &&
    Array.isArray(value.errors) &&
    value.errors.every(validBimiError)
  );
}

function validBimiEvidenceDocument(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    (typeof value.date === "string" || value.date === null) &&
    (typeof value.issuer === "string" || value.issuer === null) &&
    (typeof value.type === "string" || value.type === null) &&
    (typeof value.url === "string" || value.url === null)
  );
}

function validBimiError(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof value.category === "string" &&
    (typeof value.class === "string" || value.class === null) &&
    (typeof value.type === "string" || value.type === null) &&
    (typeof value.description === "string" || value.description === null) &&
    (Number.isSafeInteger(value.count) || value.count === null)
  );
}

function displayValue(value) {
  return value === null || value === "" ? "not supplied" : value;
}

function ReportingStatus({ tone, children }) {
  if (tone === "warn")
    return <StatusWord data-v2-status-word="bimi" note={children} status="warn" />;
  return <StatusWord data-v2-status-word="bimi" status="info" label={children} />;
}
