import { useCallback, useRef, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { Explanation } from "./design-system.jsx";
import ReportsPage from "./reports.jsx";
import { DomainSelection, parameter, useSurface, SurfaceState } from "./surface-shared.jsx";

export function ReportSurfaceGuidance() {
  return (
    <Explanation id="reports-guidance" summary="How to use report evidence">
      <p>
        Reports show what receiving systems observed for the selected domain. Use ingested reports
        to inspect individual evidence, then use alignment and volume to find sending sources that
        need attention. Import report files only when they belong to the selected domain.
      </p>
    </Explanation>
  );
}

export function reportFilters(search, policyDomain) {
  const parameters = new globalThis.URLSearchParams(search);
  const reporter = singleOptional(parameters, "reporter");
  const reportType = singleOptional(parameters, "reportType");
  const periodStart = dateEpoch(singleOptional(parameters, "periodStart"));
  const periodEndValue = singleOptional(parameters, "periodEnd");
  const periodEnd = periodEndValue === null ? undefined : dateEpoch(periodEndValue, 86_399);
  return {
    policyDomain,
    ...(reporter === null ? {} : { reporter }),
    ...(reportType === null ? {} : { reportType }),
    ...(periodStart === undefined ? {} : { periodStart }),
    ...(periodEnd === undefined ? {} : { periodEnd }),
  };
}

export function reportSurfacePath(filters) {
  const parameters = new globalThis.URLSearchParams({ policyDomain: filters.policyDomain });
  for (const key of ["reporter", "reportType", "periodStart", "periodEnd"]) {
    const value = filters[key];
    if (value !== undefined && value !== null) parameters.set(key, String(value));
  }
  return `/api/v1/report-surface?${parameters.toString()}`;
}

export function reportCollectionPath(policyDomain) {
  const parameters = new globalThis.URLSearchParams({ policyDomain, limit: "100" });
  return `/api/v1/reports?${parameters.toString()}`;
}

function singleOptional(parameters, name) {
  const values = parameters.getAll(name);
  if (values.length !== 1) return null;
  const value = values[0]?.trim();
  return value ? value : null;
}

function dateEpoch(value, offsetSeconds = 0) {
  if (value === null || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return undefined;
  const milliseconds = globalThis.Date.parse(`${value}T00:00:00.000Z`);
  return globalThis.Number.isFinite(milliseconds)
    ? Math.floor(milliseconds / 1_000) + offsetSeconds
    : undefined;
}

export function ReportSurfacePage({ search = "" }) {
  const policyDomain = parameter(search, "policyDomain");
  const filters = reportFilters(search, policyDomain);
  const path = policyDomain === null ? null : reportSurfacePath(filters);
  const state = useSurface(path);
  const reportIndex = useSurface(policyDomain === null ? null : reportCollectionPath(policyDomain));
  const domains = useSurface("/api/v1/domains");
  const [importOutcomes, setImportOutcomes] = useState([]);
  const [importBusy, setImportBusy] = useState(false);
  const importBusyRef = useRef(false);
  const importSequence = useRef(0);
  const [reprocessingReportId, setReprocessingReportId] = useState(null);
  const reprocessingReportIdRef = useRef(null);
  const [reprocessResults, setReprocessResults] = useState({});
  const importFiles = useCallback(
    async (selectedFiles) => {
      if (policyDomain === null || importBusyRef.current) return;
      const files = [...selectedFiles];
      if (files.length === 0) return;
      const entries = files.map((file) => ({
        id: `report-import-${String((importSequence.current += 1))}`,
        policyDomain,
        fileName: file.name,
        file,
        state: "pending",
      }));
      setImportOutcomes((current) => [...entries, ...current]);
      importBusyRef.current = true;
      setImportBusy(true);
      try {
        for (const entry of entries) {
          const contentType = contentTypeForReportFile(entry.file);
          if (contentType === null) {
            replaceImportOutcome(setImportOutcomes, entry.id, {
              id: entry.id,
              fileName: entry.fileName,
              state: "rejected",
              reason: "Choose a supported report file type.",
            });
            continue;
          }
          try {
            const outcome = await importReportFile(
              policyDomain,
              entry.file,
              defaultFetch,
              contentType,
            );
            replaceImportOutcome(setImportOutcomes, entry.id, {
              id: entry.id,
              fileName: entry.fileName,
              state: "complete",
              outcome,
            });
          } catch (error) {
            replaceImportOutcome(setImportOutcomes, entry.id, {
              id: entry.id,
              fileName: entry.fileName,
              state: "rejected",
              reason:
                error instanceof Error ? error.message : "The report file could not be submitted.",
            });
          }
        }
      } finally {
        importBusyRef.current = false;
        setImportBusy(false);
      }
    },
    [policyDomain],
  );
  const reprocessReport = useCallback(async (report) => {
    if (
      reprocessingReportIdRef.current !== null ||
      !Number.isSafeInteger(report.id) ||
      report.id < 1
    ) {
      return;
    }
    reprocessingReportIdRef.current = report.id;
    setReprocessingReportId(report.id);
    try {
      const outcome = await reprocessArchivedReport(report.id);
      setReprocessResults((current) => ({
        ...current,
        [report.id]: { state: "complete", outcome },
      }));
    } catch (error) {
      setReprocessResults((current) => ({
        ...current,
        [report.id]: {
          state: "rejected",
          reason:
            error instanceof Error
              ? error.message
              : "The archived report could not be queued for reprocessing.",
        },
      }));
    } finally {
      reprocessingReportIdRef.current = null;
      setReprocessingReportId(null);
    }
  }, []);
  if (policyDomain === null) {
    return <DomainSelection surface="Reports" path="/reports" state={domains} />;
  }
  if (state.status !== "ready") {
    return (
      <>
        <DomainSelection
          surface="Reports"
          path="/reports"
          policyDomain={policyDomain}
          state={domains}
        />
        <SurfaceState state={state} />
      </>
    );
  }
  return (
    <>
      <DomainSelection
        surface="Reports"
        path="/reports"
        policyDomain={policyDomain}
        state={domains}
      />
      <ReportSurfaceGuidance />
      <ReportsPage
        policyDomain={policyDomain}
        filters={filters}
        reports={state.data.reports}
        failureReports={state.data.failureReports}
        failureReportPrivacy={state.data.failureReportPrivacy}
        triageItems={state.data.triageItems}
        sourceVolume={state.data.sourceVolume}
        alignment={state.data.alignment}
        importOutcomes={importOutcomes.filter((entry) => entry.policyDomain === policyDomain)}
        importBusy={importBusy}
        onImportFiles={importFiles}
        onReprocess={reprocessReport}
        reprocessingReportId={reprocessingReportId}
        reprocessResults={reprocessResults}
        reportIndex={reportIndex}
      />
    </>
  );
}

const reportMediaTypes = new Set([
  "message/rfc822",
  "application/gzip",
  "application/zip",
  "application/xml",
  "text/xml",
  "application/json",
]);

const reportExtensionMediaTypes = new Map([
  ["eml", "message/rfc822"],
  ["gz", "application/gzip"],
  ["gzip", "application/gzip"],
  ["zip", "application/zip"],
  ["xml", "application/xml"],
  ["json", "application/json"],
]);

export function contentTypeForReportFile(file) {
  const declared = file.type.trim().toLowerCase();
  if (reportMediaTypes.has(declared)) return declared;
  const separator = file.name.lastIndexOf(".");
  if (separator < 0) return null;
  return reportExtensionMediaTypes.get(file.name.slice(separator + 1).toLowerCase()) ?? null;
}

export async function importReportFile(
  policyDomain,
  file,
  request = defaultFetch,
  contentType = contentTypeForReportFile(file),
) {
  if (contentType === null) {
    throw new Error("Choose a supported report file type.");
  }
  const parameters = new globalThis.URLSearchParams({ policyDomain });
  const response = await request(`/api/v1/reports/import?${parameters}`, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": contentType,
    },
    body: file,
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.status !== "ok") {
    throw new Error(body?.error?.message ?? `The request failed with ${response.status}.`);
  }
  const outcome = body.data?.import;
  if (!isImportOutcome(outcome)) {
    throw new Error("The import response was invalid.");
  }
  return outcome;
}

export async function reprocessArchivedReport(reportId, request = defaultFetch) {
  const response = await request("/api/v1/reports/reprocess", {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
    },
    body: JSON.stringify({ reportId }),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.status !== "ok") {
    throw new Error(body?.error?.message ?? `The request failed with ${response.status}.`);
  }
  const outcome = body.data?.import;
  if (!isImportOutcome(outcome) || outcome.source !== "archive-reprocess") {
    throw new Error("The reprocess response was invalid.");
  }
  return outcome;
}

function replaceImportOutcome(setOutcomes, id, replacement) {
  setOutcomes((current) =>
    current.map((entry) =>
      entry.id === id ? { ...entry, ...replacement, file: undefined } : entry,
    ),
  );
}

function isImportOutcome(value) {
  if (value === null || typeof value !== "object") return false;
  const keys = Object.keys(value).sort();
  if (keys.join(",") !== "detectedFormat,objectKey,queued,rawSize,rejectedReason,sha256,source") {
    return false;
  }
  const reportTypes = new Set(["dmarc-aggregate", "dmarc-failure", "tlsrpt", "unknown"]);
  return (
    (value.source === "operator-upload" || value.source === "archive-reprocess") &&
    typeof value.objectKey === "string" &&
    value.objectKey.length > 0 &&
    reportTypes.has(value.detectedFormat) &&
    Number.isSafeInteger(value.rawSize) &&
    value.rawSize >= 0 &&
    typeof value.sha256 === "string" &&
    /^[0-9a-f]{64}$/u.test(value.sha256) &&
    typeof value.queued === "boolean" &&
    (value.queued
      ? value.rejectedReason === null
      : typeof value.rejectedReason === "string" && value.rejectedReason.length > 0)
  );
}
