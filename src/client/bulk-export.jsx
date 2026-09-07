import { Button } from "@m7kni/ui";
import { DownloadSimpleIcon } from "@phosphor-icons/react";
import { useRef, useState } from "react";
import { toast } from "sonner";

import { defaultFetch } from "../shared/fetcher.ts";

export const BULK_EXPORT_RESOURCES = ["reports", "sources", "findings"];
export const BULK_EXPORT_FORMATS = ["csv", "json"];
export const BULK_EXPORT_STATUSES = ["pass", "fail", "warn", "info", "skipped", "error"];
export const BULK_EXPORT_SEVERITIES = ["critical", "warn", "info"];

const MAX_EXPORT_LIMIT = 100_000;
const domainLabelPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const datePattern = /^\d{4}-\d{2}-\d{2}$/u;

const initialDraft = {
  resource: "reports",
  format: "csv",
  policyDomain: "",
  from: "",
  to: "",
  status: "",
  severity: "",
  limit: "10000",
};

export function buildBulkExportPath(draft) {
  if (!BULK_EXPORT_RESOURCES.includes(draft.resource)) {
    throw new Error("Choose reports, sources, or findings to export.");
  }
  if (!BULK_EXPORT_FORMATS.includes(draft.format)) {
    throw new Error("Choose CSV or JSON as the export format.");
  }

  const policyDomain = optionalString(draft.policyDomain).toLowerCase();
  const from = optionalString(draft.from);
  const to = optionalString(draft.to);
  const status = optionalString(draft.status);
  const severity = optionalString(draft.severity);
  const limit = optionalString(draft.limit);

  if (policyDomain !== "" && !isPolicyDomain(policyDomain)) {
    throw new Error("Enter a valid policy domain.");
  }
  if (from !== "" && !isUtcDate(from)) {
    throw new Error("Choose a valid UTC start date.");
  }
  if (to !== "" && !isUtcDate(to)) {
    throw new Error("Choose a valid UTC end date.");
  }
  if (from !== "" && to !== "" && from > to) {
    throw new Error("The end date must be on or after the start date.");
  }
  if (limit !== "" && !isExportLimit(limit)) {
    throw new Error("The row limit must be a whole number from 1 through 100,000.");
  }

  if (draft.resource !== "findings" && (status !== "" || severity !== "")) {
    throw new Error("Status and severity filters are available only for findings exports.");
  }
  if (status !== "" && !BULK_EXPORT_STATUSES.includes(status)) {
    throw new Error("Choose a supported finding status.");
  }
  if (severity !== "" && !BULK_EXPORT_SEVERITIES.includes(severity)) {
    throw new Error("Choose a supported finding severity.");
  }

  const parameters = new URLSearchParams({
    resource: draft.resource,
    format: draft.format,
  });
  appendIfPresent(parameters, "policyDomain", policyDomain);
  appendIfPresent(parameters, "from", from);
  appendIfPresent(parameters, "to", to);
  if (draft.resource === "findings") {
    appendIfPresent(parameters, "status", status);
    appendIfPresent(parameters, "severity", severity);
  }
  appendIfPresent(parameters, "limit", limit);
  return `/api/v1/export?${parameters.toString()}`;
}

export async function requestBulkExport(draft, request = defaultFetch) {
  const path = buildBulkExportPath(draft);
  const response = await request(path, {
    method: "GET",
    headers: {
      accept: draft.format === "csv" ? "text/csv" : "application/json",
    },
  });

  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(body?.error?.message ?? `The export request failed with ${response.status}.`);
  }

  return {
    blob: await response.blob(),
    filename: `${draft.resource}.${draft.format}`,
  };
}

export function saveBulkExport(file, environment = globalThis) {
  const objectUrl = environment.URL.createObjectURL(file.blob);
  const anchor = environment.document.createElement("a");
  anchor.href = objectUrl;
  anchor.download = file.filename;
  anchor.hidden = true;
  environment.document.body.append(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    environment.setTimeout(() => environment.URL.revokeObjectURL(objectUrl), 0);
  }
}

export async function downloadBulkExport(draft, request = defaultFetch, environment = globalThis) {
  const file = await requestBulkExport(draft, request);
  saveBulkExport(file, environment);
  return file.filename;
}

export function BulkExportGuidance() {
  return (
    <details
      id="bulk-export-guidance"
      className="border-y border-border py-3 text-sm text-ink-soft"
    >
      <summary
        id="bulk-export-guidance-summary"
        aria-controls="bulk-export-guidance-content"
        className="cursor-pointer font-medium text-ink focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
      >
        What this export contains
      </summary>
      <div id="bulk-export-guidance-content" className="grid gap-2 pt-3">
        <p>
          Reports, observed sources, and assessment findings are exported from the signed-in tenant.
          A policy-domain or date filter narrows those rows; it never changes which tenant is read.
        </p>
        <p>
          Status and severity apply only to assessment findings. Exports cover the rolling detail
          window and do not include permanent raw archive objects.
        </p>
      </div>
    </details>
  );
}

export function BulkExportForm({
  disabled = false,
  onExport,
  draft = initialDraft,
  onDraftChange = () => {},
}) {
  const findingsSelected = draft.resource === "findings";

  function update(field, value) {
    onDraftChange({
      ...draft,
      [field]: value,
      ...(field === "resource" && value !== "findings" ? { status: "", severity: "" } : {}),
    });
  }

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void onExport(draft);
      }}
    >
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,16rem),1fr))] gap-4">
        <ExportSelect
          label="Data to export"
          name="resource"
          value={draft.resource}
          disabled={disabled}
          onChange={(event) => update("resource", event.target.value)}
        >
          <option value="reports">Reports</option>
          <option value="sources">Observed sources</option>
          <option value="findings">Assessment findings</option>
        </ExportSelect>

        <ExportSelect
          label="Format"
          name="format"
          value={draft.format}
          disabled={disabled}
          onChange={(event) => update("format", event.target.value)}
        >
          <option value="csv">CSV</option>
          <option value="json">JSON</option>
        </ExportSelect>

        <ExportField
          label="Policy domain (optional)"
          name="policyDomain"
          type="text"
          value={draft.policyDomain}
          disabled={disabled}
          autoComplete="off"
          spellCheck="false"
          hint="Narrows rows inside the signed-in tenant; it does not select a tenant."
          onChange={(event) => update("policyDomain", event.target.value)}
        />

        <ExportField
          label="From date (optional)"
          name="from"
          type="date"
          value={draft.from}
          disabled={disabled}
          hint="Start of the UTC day, inclusive."
          onChange={(event) => update("from", event.target.value)}
        />

        <ExportField
          label="To date (optional)"
          name="to"
          type="date"
          value={draft.to}
          disabled={disabled}
          hint="End of the UTC day, inclusive."
          onChange={(event) => update("to", event.target.value)}
        />

        <ExportField
          label="Maximum rows"
          name="limit"
          type="number"
          min="1"
          max={MAX_EXPORT_LIMIT}
          step="1"
          value={draft.limit}
          disabled={disabled}
          hint="From 1 through 100,000; the server defaults to 10,000."
          onChange={(event) => update("limit", event.target.value)}
        />

        {findingsSelected ? (
          <>
            <ExportSelect
              label="Finding status (optional)"
              name="status"
              value={draft.status}
              disabled={disabled}
              onChange={(event) => update("status", event.target.value)}
            >
              <option value="">All statuses</option>
              <option value="pass">Pass</option>
              <option value="fail">Fail</option>
              <option value="warn">Warn</option>
              <option value="info">Info</option>
              <option value="skipped">Skipped</option>
              <option value="error">Error</option>
            </ExportSelect>
            <ExportSelect
              label="Finding severity (optional)"
              name="severity"
              value={draft.severity}
              disabled={disabled}
              onChange={(event) => update("severity", event.target.value)}
            >
              <option value="">All severities</option>
              <option value="critical">Critical</option>
              <option value="warn">Warn</option>
              <option value="info">Info</option>
            </ExportSelect>
          </>
        ) : null}
      </div>

      <div className="mt-5 flex">
        <Button type="submit" size="sm" disabled={disabled}>
          <DownloadSimpleIcon aria-hidden="true" size={16} />
          {disabled ? "Preparing export…" : "Download export"}
        </Button>
      </div>
    </form>
  );
}

export default function BulkExportPage({ request = defaultFetch, environment = globalThis }) {
  const [draft, setDraft] = useState(initialDraft);
  const [state, setState] = useState({ busy: false, error: "" });
  const downloadToastId = useRef(undefined);

  function releaseDownloadToast({ id }) {
    // An exiting toast keeps its mounted component briefly; do not revive that ID.
    if (downloadToastId.current === id) downloadToastId.current = undefined;
  }

  async function runExport(input) {
    setState({ busy: true, error: "" });
    try {
      const filename = await downloadBulkExport(input, request, environment);
      setState({ busy: false, error: "" });
      downloadToastId.current = toast(<span role="status">{filename} download started.</span>, {
        id: downloadToastId.current,
        onDismiss: releaseDownloadToast,
        onAutoClose: releaseDownloadToast,
      });
    } catch (error) {
      setState({
        busy: false,
        error: error instanceof Error ? error.message : "The export could not be prepared.",
      });
    }
  }

  return (
    <div
      data-screen="bulk-export"
      data-v2-list="bulk-export"
      className="grid min-w-0 gap-6 text-sm text-ink"
    >
      <header className="grid gap-1 border-b border-border pb-4">
        <p className="font-mono text-xs tracking-widest text-ink-muted uppercase">Export request</p>
        <h1 className="text-base font-semibold">Data export</h1>
        <p className="text-ink-soft">
          Download report data, observed sources, or assessment findings as CSV or JSON.
        </p>
      </header>

      <BulkExportGuidance />

      {state.error ? (
        <p role="alert" className="border-l-2 border-fail px-3 text-fail">
          {state.error}
        </p>
      ) : null}

      <section
        aria-labelledby="bulk-export-form-title"
        className="grid min-w-0 gap-4 border-y border-border bg-surface p-4 sm:p-6"
      >
        <h2 id="bulk-export-form-title" className="text-sm font-semibold">
          Prepare an export
        </h2>
        <BulkExportForm
          disabled={state.busy}
          draft={draft}
          onDraftChange={setDraft}
          onExport={runExport}
        />
      </section>
    </div>
  );
}

function optionalString(value) {
  return typeof value === "string" ? value.trim() : "";
}

function appendIfPresent(parameters, key, value) {
  if (value !== "") parameters.set(key, value);
}

function isPolicyDomain(value) {
  return (
    value.length >= 1 &&
    value.length <= 253 &&
    value.split(".").every((label) => domainLabelPattern.test(label))
  );
}

function isUtcDate(value) {
  if (!datePattern.test(value)) return false;
  const milliseconds = Date.parse(`${value}T00:00:00.000Z`);
  return (
    Number.isFinite(milliseconds) && new Date(milliseconds).toISOString().slice(0, 10) === value
  );
}

function isExportLimit(value) {
  if (!/^[1-9][0-9]{0,5}$/u.test(value)) return false;
  return Number(value) <= MAX_EXPORT_LIMIT;
}

const exportControl =
  "h-7 min-h-0 w-full min-w-0 rounded-md border border-border bg-canvas px-2 text-xs text-ink focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2 disabled:opacity-50";

function ExportSelect({ label, children, ...props }) {
  const id = props.name;
  return (
    <div className="grid content-start gap-1">
      <label htmlFor={id} className="text-xs text-ink-muted">
        {label}
      </label>
      <select id={id} className={exportControl} {...props}>
        {children}
      </select>
    </div>
  );
}

function ExportField({ label, hint, ...props }) {
  const id = props.name;
  const hintId = `${id}-hint`;
  return (
    <div className="grid content-start gap-1">
      <label htmlFor={id} className="text-xs text-ink-muted">
        {label}
      </label>
      <input
        id={id}
        className={exportControl}
        aria-describedby={hint ? hintId : undefined}
        {...props}
      />
      {hint ? (
        <p id={hintId} className="text-xs text-ink-muted">
          {hint}
        </p>
      ) : null}
    </div>
  );
}
