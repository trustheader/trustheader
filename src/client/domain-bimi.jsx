import { Timestamp } from "./presentation.jsx";
import { CopyButton } from "./copy-button.jsx";
import { Button, Skeleton, StatusWord } from "@m7kni/ui";
import { CircleNotchIcon, InfoIcon, WarningIcon } from "@phosphor-icons/react";
import { useCallback, useEffect, useState } from "react";
import { defaultFetch } from "../shared/fetcher.ts";
import { calloutClass } from "./shell-primitives.jsx";
import { SurfaceError } from "./surface-shared.jsx";

export function domainHostedBimiHref(domain) {
  return `/api/v1/domains/${encodeURIComponent(domain)}/hosted-bimi`;
}

export function domainBimiReportingHref(domain) {
  return `/api/v1/domains/${encodeURIComponent(domain)}/bimi-reporting`;
}

export default function DomainBimiPage({ domain, request = defaultFetch }) {
  const [hostedState, setHostedState] = useState(
    /** @type {{status:string,message?:string,retryable?:boolean,data?:object}} */ ({
      status: "loading",
    }),
  );
  const [reportingState, setReportingState] = useState(
    /** @type {{status:string,message?:string,retryable?:boolean,data?:object}} */ ({
      status: "loading",
    }),
  );

  const refreshHosted = useCallback(async () => {
    const normalized = normalizeDomainInput(domain);
    if (normalized === null) {
      setHostedState({
        status: "error",
        message: "The monitored domain is invalid.",
        retryable: false,
      });
      return;
    }
    setHostedState({ status: "loading" });
    try {
      const response = await request(domainHostedBimiHref(normalized), {
        headers: { accept: "application/json" },
      });
      const body = await response.json().catch(() => null);
      if (!response.ok || body?.status !== "ok" || !validHostedBimi(body.data)) {
        throw new Error(body?.error?.message ?? "Hosted BIMI could not be loaded.");
      }
      setHostedState({ status: "ready", data: body.data });
    } catch (error) {
      setHostedState({
        status: "error",
        message: error instanceof Error ? error.message : "Hosted BIMI could not be loaded.",
        retryable: true,
      });
    }
  }, [domain, request]);

  const refreshReporting = useCallback(async () => {
    const normalized = normalizeDomainInput(domain);
    if (normalized === null) {
      setReportingState({
        status: "error",
        message: "The monitored domain is invalid.",
        retryable: false,
      });
      return;
    }
    setReportingState({ status: "loading" });
    try {
      const response = await request(domainBimiReportingHref(normalized), {
        headers: { accept: "application/json" },
      });
      const body = await response.json().catch(() => null);
      if (!response.ok || body?.status !== "ok" || !validBimiReporting(body.data)) {
        throw new Error(body?.error?.message ?? "BIMI reporting evidence could not be loaded.");
      }
      setReportingState({ status: "ready", data: body.data });
    } catch (error) {
      setReportingState({
        status: "error",
        message:
          error instanceof Error ? error.message : "BIMI reporting evidence could not be loaded.",
        retryable: true,
      });
    }
  }, [domain, request]);

  useEffect(() => {
    void refreshHosted();
  }, [refreshHosted]);
  useEffect(() => {
    void refreshReporting();
  }, [refreshReporting]);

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
      {hostedState.status === "loading" ? (
        <p aria-live="polite" className="text-sm text-ink-muted">
          Loading hosted BIMI…
        </p>
      ) : null}
      {hostedState.status === "error" ? (
        <SurfaceError
          detail={hostedState.message}
          onRetry={hostedState.retryable ? refreshHosted : undefined}
          title="Hosted BIMI is unavailable"
        />
      ) : null}
      {hostedState.status === "ready" ? (
        <HostedBimiAssets data={hostedState.data} request={request} refresh={refreshHosted} />
      ) : null}
      <BimiReportingPanel
        state={reportingState}
        onRetry={reportingState.retryable ? refreshReporting : undefined}
      />
    </section>
  );
}

function HostedBimiAssets({ data, request, refresh }) {
  const [message, setMessage] = useState(null);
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
      await refresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Asset upload was rejected.");
    }
  };
  return (
    <div>
      <V2Region aria-label="Hosted BIMI assets">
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
        {message === null ? null : <p aria-live="polite">{message}</p>}
      </V2Region>
      <V2Region aria-label="Generated BIMI DNS record">
        <h2>Generated BIMI DNS record</h2>
        {data.record === null ? (
          <V2EmptyState title="Record not ready">
            <p>Upload both validated assets before a record can be generated.</p>
          </V2EmptyState>
        ) : (
          <>
            <code>{data.record}</code>
            <CopyButton key={data.record} label="Copy BIMI record" value={data.record} />
            <p>{data.publishing}</p>
          </>
        )}
      </V2Region>
    </div>
  );
}

function BimiReportingPanel({ state, onRetry }) {
  return (
    <V2Region aria-label="BIMI reporting evidence" data-bimi-reporting-state={state.status}>
      <h2>BIMI reporting evidence</h2>
      <p>
        This is typed evidence reported by mail infrastructure. It is separate from hosted assets
        and does not claim DNS, authentication, or brand-posture success.
      </p>
      {state.status === "loading" ? (
        <V2LoadingState label="Loading BIMI reporting evidence" />
      ) : null}
      {state.status === "error" ? (
        <V2ErrorState onRetry={onRetry} title="Reporting evidence is unavailable">
          {state.message}
        </V2ErrorState>
      ) : null}
      {state.status === "ready" ? <BimiReportingState data={state.data} /> : null}
    </V2Region>
  );
}

export function BimiReportingState({ data }) {
  if (data.state === "absent") {
    return (
      <V2EmptyState title="No BIMI reporting evidence">
        <p>
          No BIMI reporting extension evidence has been stored for this active domain. This is an
          absence of evidence, not a pass or failure.
        </p>
      </V2EmptyState>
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

function normalizeDomainInput(value) {
  const normalized = value?.trim().toLowerCase() ?? "";
  return normalized === "" ? null : normalized;
}

function V2Region({ className = "", children, ...props }) {
  return (
    <section
      className={["border-y border-border bg-surface px-6 py-4", className]
        .filter(Boolean)
        .join(" ")}
      {...props}
    >
      {children}
    </section>
  );
}

function V2LoadingState({ label }) {
  return (
    <section className="grid gap-3 border-y border-border bg-surface px-6 py-4" role="status">
      <Skeleton aria-label={label} className="h-24 w-full" role="status" />
      <span className="flex items-center gap-2 text-sm text-ink-soft">
        <CircleNotchIcon aria-hidden="true" className="size-4 animate-spin" />
        {label}
      </span>
    </section>
  );
}

function V2ErrorState({ title, children, onRetry }) {
  return (
    <section className={calloutClass({ tone: "fail", className: "flex gap-3" })} role="alert">
      <WarningIcon aria-hidden="true" className="mt-0.5 size-4 text-fail" />
      <div>
        <h2 className="text-sm font-semibold text-ink">{title}</h2>
        <div className="mt-1 text-sm text-ink-soft">{children}</div>
        {typeof onRetry === "function" ? (
          <Button aria-label="Retry loading this view" className="mt-3 w-fit" onClick={onRetry}>
            Try again
          </Button>
        ) : null}
      </div>
    </section>
  );
}

function V2EmptyState({ title, children }) {
  return (
    <section className={calloutClass({ className: "flex gap-3" })} role="status">
      <InfoIcon aria-hidden="true" className="mt-0.5 size-4 text-ink-muted" />
      <div>
        <h2 className="text-sm font-semibold text-ink">{title}</h2>
        <div className="mt-1 text-sm text-ink-soft">{children}</div>
      </div>
    </section>
  );
}

function ReportingStatus({ tone, children }) {
  if (tone === "warn")
    return <StatusWord data-v2-status-word="bimi" note={children} status="warn" />;
  return (
    <span className="font-mono text-xs font-medium text-ink-muted" data-v2-status-word="bimi">
      ○ {children}
    </span>
  );
}
