import { Download } from "lucide-react";
import { useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { Button, Explanation, Panel, Select, TextField } from "./design-system.jsx";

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
    <Explanation id="bulk-export-guidance" summary="What this export contains">
      <p>
        Reports, observed sources, and assessment findings are exported from the signed-in tenant. A
        policy-domain or date filter narrows those rows; it never changes which tenant is read.
      </p>
      <p>
        Status and severity apply only to assessment findings. Exports cover the rolling detail
        window and do not include permanent raw archive objects.
      </p>
    </Explanation>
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
      <div style={formGrid}>
        <Select
          label="Data to export"
          name="resource"
          value={draft.resource}
          disabled={disabled}
          onChange={(event) => update("resource", event.target.value)}
        >
          <option value="reports">Reports</option>
          <option value="sources">Observed sources</option>
          <option value="findings">Assessment findings</option>
        </Select>

        <Select
          label="Format"
          name="format"
          value={draft.format}
          disabled={disabled}
          onChange={(event) => update("format", event.target.value)}
        >
          <option value="csv">CSV</option>
          <option value="json">JSON</option>
        </Select>

        <TextField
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

        <TextField
          label="From date (optional)"
          name="from"
          type="date"
          value={draft.from}
          disabled={disabled}
          hint="Start of the UTC day, inclusive."
          onChange={(event) => update("from", event.target.value)}
        />

        <TextField
          label="To date (optional)"
          name="to"
          type="date"
          value={draft.to}
          disabled={disabled}
          hint="End of the UTC day, inclusive."
          onChange={(event) => update("to", event.target.value)}
        />

        <TextField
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
            <Select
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
            </Select>
            <Select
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
            </Select>
          </>
        ) : null}
      </div>

      <div style={actions}>
        <Button type="submit" disabled={disabled}>
          <Download aria-hidden="true" size={16} />
          {disabled ? "Preparing export…" : "Download export"}
        </Button>
      </div>
    </form>
  );
}

export default function BulkExportPage({ request = defaultFetch, environment = globalThis }) {
  const [draft, setDraft] = useState(initialDraft);
  const [state, setState] = useState({ busy: false, error: "", notice: "" });

  async function runExport(input) {
    setState({ busy: true, error: "", notice: "" });
    try {
      const filename = await downloadBulkExport(input, request, environment);
      setState({ busy: false, error: "", notice: `${filename} download started.` });
    } catch (error) {
      setState({
        busy: false,
        error: error instanceof Error ? error.message : "The export could not be prepared.",
        notice: "",
      });
    }
  }

  return (
    <div data-screen="bulk-export">
      <header className="page-heading">
        <h1>Data export</h1>
        <p>Download report data, observed sources, or assessment findings as CSV or JSON.</p>
      </header>

      <BulkExportGuidance />

      {state.error ? <p role="alert">{state.error}</p> : null}
      {state.notice ? <p role="status">{state.notice}</p> : null}

      <Panel aria-labelledby="bulk-export-form-title">
        <h2 id="bulk-export-form-title">Prepare an export</h2>
        <BulkExportForm
          disabled={state.busy}
          draft={draft}
          onDraftChange={setDraft}
          onExport={runExport}
        />
      </Panel>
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

const formGrid = {
  display: "grid",
  gap: "1rem",
  gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 16rem), 1fr))",
};

const actions = {
  display: "flex",
  marginTop: "1.25rem",
};
