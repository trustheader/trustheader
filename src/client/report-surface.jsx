import { useCallback, useEffect, useRef, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { DomainScopeSelector, ownedPolicyDomain } from "./domain-scope.jsx";
import ReportsPage from "./reports.jsx";
import { ForwardedMailExplanation, sourceEntityForIp } from "./forwarded-mail.jsx";
import {
  isDomainList,
  parameter,
  SurfaceError,
  SurfaceState,
  useSurface,
} from "./surface-shared.jsx";

export function ReportSurfaceGuidance() {
  return (
    <details className="max-w-2xl text-sm text-ink-soft" id="reports-guidance">
      <summary
        id="reports-guidance-summary"
        aria-controls="reports-guidance-content"
        className="w-fit cursor-pointer font-semibold text-ink underline decoration-dotted underline-offset-4 hover:text-ink-soft focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
      >
        How to use report evidence
      </summary>
      <div
        id="reports-guidance-content"
        data-v2-guidance="reports"
        className="mt-2 border-l-[3px] border-strong bg-surface px-4 py-3 [&>:first-child]:mt-0 [&>:last-child]:mb-0"
      >
        <p>
          Reports show what receiving systems observed for the selected domain. Use ingested reports
          to inspect individual evidence, then use alignment and volume to find sending sources that
          need attention. Import report files only when they belong to the selected domain.
        </p>
      </div>
    </details>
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

function reportCollectionPath(policyDomain, cursor) {
  const parameters = new globalThis.URLSearchParams({ policyDomain, limit: "100" });
  if (cursor !== null) parameters.set("cursor", cursor);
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

export function ReportSurfacePage({
  search = "",
  onDomainScope = undefined,
  domains = /** @type {ReturnType<typeof useSurface>} */ ({ status: "loading" }),
}) {
  const policyDomain = parameter(search, "policyDomain");
  const scopedPolicyDomain = ownedPolicyDomain(policyDomain, domains);
  const filters = reportFilters(search, scopedPolicyDomain);
  const path = scopedPolicyDomain === null ? null : reportSurfacePath(filters);
  const state = useSurface(path);
  const [archive, setArchive] = useState({ policyDomain: null, cursors: [] });
  const archiveCursors = archive.policyDomain === scopedPolicyDomain ? archive.cursors : [];
  const archiveCursor = archiveCursors.at(-1) ?? null;
  const reportIndex = useSurface(
    scopedPolicyDomain === null ? null : reportCollectionPath(scopedPolicyDomain, archiveCursor),
  );
  const sourceEntities = useSurface(scopedPolicyDomain === null ? null : "/api/v1/source-entities");
  const [importOutcomes, setImportOutcomes] = useState(
    /** @type {Array<Record<string, any>>} */ ([]),
  );
  const [importBusy, setImportBusy] = useState(false);
  const importBusyRef = useRef(false);
  const importSequence = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const pollImportOutcome = useCallback(
    async (entryId, objectKey, uploadPolicyDomain) => {
      try {
        const importStatus = await pollForImportStatus(objectKey, {
          isActive: () => mountedRef.current,
          onUpdate: (status) => {
            if (!mountedRef.current) return;
            replaceImportOutcome(setImportOutcomes, entryId, {
              parseResult: { status: "pending", importStatus: status },
            });
          },
        });
        if (!mountedRef.current) return;
        replaceImportOutcome(setImportOutcomes, entryId, {
          parseResult: { status: "resolved", importStatus },
        });
        if (
          importStatus.state === "stored" &&
          importStatus.reports.some(
            (report) => report.policyDomain.toLowerCase() === uploadPolicyDomain.toLowerCase(),
          )
        ) {
          reportIndex.retry();
        }
      } catch (error) {
        if (!mountedRef.current || error?.name === "AbortError") return;
        if (error?.name === "ImportStatusTimeoutError") {
          replaceImportOutcome(setImportOutcomes, entryId, {
            parseResult: { status: "timeout" },
          });
          return;
        }
        replaceImportOutcome(setImportOutcomes, entryId, {
          parseResult: {
            status: "error",
            reason:
              error instanceof Error ? error.message : "Could not check the import parse status.",
          },
        });
      }
    },
    [reportIndex.retry],
  );
  const [reprocessingReportId, setReprocessingReportId] = useState(null);
  const reprocessingReportIdRef = useRef(null);
  const [reprocessResults, setReprocessResults] = useState({});
  const importFiles = useCallback(
    async (selectedFiles) => {
      if (scopedPolicyDomain === null || importBusyRef.current) return;
      const files = [...selectedFiles];
      if (files.length === 0) return;
      const entries = files.map((file) => {
        importSequence.current += 1;
        return {
          id: `report-import-${String(importSequence.current)}`,
          policyDomain: scopedPolicyDomain,
          fileName: file.name,
          file,
          state: "pending",
        };
      });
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
              scopedPolicyDomain,
              entry.file,
              defaultFetch,
              contentType,
            );
            replaceImportOutcome(setImportOutcomes, entry.id, {
              id: entry.id,
              fileName: entry.fileName,
              state: "complete",
              outcome,
              parseResult: outcome.queued ? { status: "pending" } : null,
            });
            if (outcome.queued) {
              void pollImportOutcome(entry.id, outcome.objectKey, scopedPolicyDomain);
            }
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
    [pollImportOutcome, scopedPolicyDomain],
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
  if (domains.status !== "ready" || !isDomainList(domains.data?.domains)) {
    return (
      <div className="grid min-w-0 gap-6" data-screen="reports">
        <header className="grid gap-1">
          <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
            Monitoring
          </p>
          <h1 className="text-lg font-semibold text-ink">Reports</h1>
        </header>
        <DomainScopeSelector
          onDomainScope={onDomainScope}
          surface="Reports"
          path="/reports"
          policyDomain={policyDomain}
          state={domains}
        />
      </div>
    );
  }
  if (scopedPolicyDomain === null) {
    return (
      <div className="grid min-w-0 gap-6" data-screen="reports">
        <header className="grid gap-1">
          <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
            Monitoring
          </p>
          <h1 className="text-lg font-semibold text-ink">Reports</h1>
        </header>
        <DomainScopeSelector
          onDomainScope={onDomainScope}
          surface="Reports"
          path="/reports"
          policyDomain={policyDomain}
          state={domains}
        />
        {policyDomain === null ? null : (
          <SurfaceError detail="The selected policy domain is not available to this authenticated tenant." />
        )}
      </div>
    );
  }
  if (state.status !== "ready") {
    return (
      <div className="grid min-w-0 gap-6" data-screen="reports">
        <header className="grid gap-1">
          <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
            Monitoring
          </p>
          <h1 className="text-lg font-semibold text-ink">Reports</h1>
        </header>
        <DomainScopeSelector
          onDomainScope={onDomainScope}
          surface="Reports"
          path="/reports"
          policyDomain={scopedPolicyDomain}
          state={domains}
        />
        <SurfaceState state={state} />
      </div>
    );
  }
  return (
    <>
      <DomainScopeSelector
        onDomainScope={onDomainScope}
        surface="Reports"
        path="/reports"
        policyDomain={scopedPolicyDomain}
        state={domains}
      />
      <ReportSurfaceGuidance />
      <ForwardedMailReportTriage
        search={search}
        alignment={state.data.alignment}
        entities={sourceEntities.status === "ready" ? sourceEntities.data.entities : []}
        entityEvidenceAvailable={sourceEntities.status === "ready"}
      />
      <ReportsPage
        search={search}
        policyDomain={scopedPolicyDomain}
        filters={filters}
        reports={state.data.reports}
        failureReports={state.data.failureReports}
        failureReportsRestricted={state.data.failureReportsRestricted === true}
        failureReportCount={state.data.failureReportCount}
        failureReportPrivacy={state.data.failureReportPrivacy}
        triageItems={state.data.triageItems}
        sourceVolume={state.data.sourceVolume}
        alignment={state.data.alignment}
        importOutcomes={importOutcomes.filter((entry) => entry.policyDomain === scopedPolicyDomain)}
        importBusy={importBusy}
        onImportFiles={importFiles}
        onReprocess={reprocessReport}
        reprocessingReportId={reprocessingReportId}
        reprocessResults={reprocessResults}
        reportIndex={reportIndex}
        archivePage={archiveCursors.length + 1}
        onNextArchivePage={(cursor) =>
          setArchive({
            policyDomain: scopedPolicyDomain,
            cursors: [...archiveCursors, cursor],
          })
        }
        onPreviousArchivePage={() =>
          setArchive({
            policyDomain: scopedPolicyDomain,
            cursors: archiveCursors.slice(0, -1),
          })
        }
        evidenceAvailability={
          state.data.alignment?.evidenceAvailability ??
          state.data.sourceVolume?.evidenceAvailability ??
          "available"
        }
      />
    </>
  );
}

export function ForwardedMailReportTriage({
  search = "",
  alignment,
  entities,
  entityEvidenceAvailable = true,
}) {
  const items = forwardedMailTriageItems(alignment?.details ?? [], entities);
  if (items.length === 0) return null;
  const returnQuery = new URLSearchParams({ returnTo: `/reports${search}` });
  return (
    <section
      aria-labelledby="forwarded-mail-triage-heading"
      className="grid min-w-0 gap-5 text-sm text-ink-soft"
      data-forwarded-mail-triage=""
    >
      <div className="grid min-w-0 gap-1">
        <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
          Authentication failure triage
        </p>
        <h2 className="text-md font-semibold text-ink" id="forwarded-mail-triage-heading">
          Forwarding, broken signatures and spoofing
        </h2>
        <p>
          These source-specific explanations use count-weighted alignment evidence. They do not
          infer intent from one failed message.
        </p>
      </div>
      <div className="mt-5 grid min-w-0 gap-5">
        {items.map((item, index) => (
          <article key={item.sourceIp} data-forwarded-mail-source={item.sourceIp}>
            <p>
              Source:{" "}
              <a
                className="break-all font-mono font-medium text-ink underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
                href={`/sources/${encodeURIComponent(item.sourceIp)}?${returnQuery}`}
              >
                {item.sourceIp}
              </a>
            </p>
            <ForwardedMailExplanation
              forwarding={item.forwarding}
              entity={item.entity}
              entityEvidenceAvailable={entityEvidenceAvailable}
              idPrefix={`report-forwarded-mail-${String(index)}`}
            />
          </article>
        ))}
      </div>
    </section>
  );
}

export function forwardedMailTriageItems(details, entities) {
  const bySource = new Map();
  for (const detail of details) {
    if (detail.bucket !== "dkim-only" && detail.bucket !== "neither") continue;
    const count = Number.isSafeInteger(detail.count) && detail.count > 0 ? detail.count : 0;
    if (count === 0 || typeof detail.sourceIp !== "string" || detail.sourceIp === "") continue;
    const current = bySource.get(detail.sourceIp) ?? {
      sourceIp: detail.sourceIp,
      forwardedMessages: 0,
      unauthorisedMessages: 0,
    };
    if (detail.bucket === "dkim-only") current.forwardedMessages += count;
    else current.unauthorisedMessages += count;
    bySource.set(detail.sourceIp, current);
  }
  return [...bySource.values()]
    .map((item) => ({
      sourceIp: item.sourceIp,
      forwarding: forwardingFromAlignment(item.forwardedMessages, item.unauthorisedMessages),
      entity: sourceEntityForIp(entities, item.sourceIp),
    }))
    .sort(
      (left, right) =>
        right.forwarding.evaluatedFailureMessages - left.forwarding.evaluatedFailureMessages ||
        left.sourceIp.localeCompare(right.sourceIp),
    );
}

function forwardingFromAlignment(forwardedMessages, unauthorisedMessages) {
  const evaluatedFailureMessages = forwardedMessages + unauthorisedMessages;
  const forwardedShare =
    evaluatedFailureMessages === 0 ? 0 : forwardedMessages / evaluatedFailureMessages;
  const unauthorisedShare =
    evaluatedFailureMessages === 0 ? 0 : unauthorisedMessages / evaluatedFailureMessages;
  const label =
    forwardedShare >= 0.6
      ? "likely-forwarded"
      : unauthorisedShare >= 0.6
        ? "likely-unauthorised"
        : "inconclusive";
  return {
    label,
    confidence: label === "inconclusive" ? "low" : "medium",
    signals: [
      `${Number(evaluatedFailureMessages).toLocaleString("en-GB")} messages with failed alignment were retained for this source in the selected domain view.`,
      "Aggregate reports do not include message headers, so this classification is evidence-led rather than proof of intent.",
    ],
    likelyForwardedMessages: forwardedMessages,
    likelyUnauthorisedMessages: unauthorisedMessages,
    evaluatedFailureMessages,
    periodsObserved: 0,
  };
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

class ImportStatusRateLimitError extends Error {
  constructor(message, retryAfterMs) {
    super(message);
    this.name = "ImportStatusRateLimitError";
    this.status = 429;
    this.retryAfterMs = retryAfterMs;
  }
}

export async function fetchImportStatus(
  objectKey,
  { request = defaultFetch, signal = undefined, now = () => globalThis.Date.now() } = {},
) {
  const parameters = new globalThis.URLSearchParams({ objectKey });
  const response = await request(`/api/v1/reports/import-status?${parameters}`, {
    headers: { accept: "application/json" },
    ...(signal === undefined ? {} : { signal }),
  });
  const body = await response.json().catch(() => null);
  if (response.status === 429) {
    throw new ImportStatusRateLimitError(
      body?.error?.message ?? "Rate limit exceeded.",
      parseRetryAfterMs(response.headers?.get?.("retry-after") ?? null, now()),
    );
  }
  if (!response.ok || body?.status !== "ok") {
    throw new Error(body?.error?.message ?? `The request failed with ${response.status}.`);
  }
  const importStatus = body.data?.importStatus;
  if (!isImportStatus(importStatus) || importStatus.objectKey !== objectKey) {
    throw new Error("The import status response was invalid.");
  }
  return importStatus;
}

const IMPORT_STATUS_INITIAL_DELAY_MS = 1_500;
const IMPORT_STATUS_POLL_INTERVAL_MS = 2_000;
const IMPORT_STATUS_MAX_ATTEMPTS = 15;
// Keep combined status polling across all concurrent uploads at <= 40 req/min so
// it stays well within the shared 100 req/min authenticated API identity budget.
const IMPORT_STATUS_MIN_REQUEST_SPACING_MS = 1_500;
const IMPORT_STATUS_DEFAULT_RETRY_AFTER_MS = 5_000;
const IMPORT_STATUS_MAX_RETRY_AFTER_MS = 60_000;
const IMPORT_STATUS_MAX_RATE_LIMIT_RETRIES = 6;

export function parseRetryAfterMs(value, nowMs = globalThis.Date.now()) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (/^\d+$/u.test(trimmed)) {
    const seconds = globalThis.Number(trimmed);
    if (!globalThis.Number.isSafeInteger(seconds)) return IMPORT_STATUS_MAX_RETRY_AFTER_MS;
    return Math.min(seconds * 1_000, IMPORT_STATUS_MAX_RETRY_AFTER_MS);
  }
  const retryAt = globalThis.Date.parse(trimmed);
  if (!globalThis.Number.isFinite(retryAt)) return null;
  return Math.min(Math.max(retryAt - nowMs, 0), IMPORT_STATUS_MAX_RETRY_AFTER_MS);
}

export function createImportStatusPollScheduler({
  minRequestSpacingMs = IMPORT_STATUS_MIN_REQUEST_SPACING_MS,
  now = () => globalThis.Date.now(),
} = {}) {
  let nextAllowedAt = 0;
  let queueTail = Promise.resolve();

  function backoff(delayMs) {
    if (!globalThis.Number.isFinite(delayMs) || delayMs <= 0) return;
    const clamped = Math.min(delayMs, IMPORT_STATUS_MAX_RETRY_AFTER_MS);
    nextAllowedAt = Math.max(nextAllowedAt, now() + clamped);
  }

  function schedule(
    operation,
    { wait = waitForImportPoll, isActive = /** @returns {boolean} */ () => true } = {},
  ) {
    const run = async () => {
      if (!isActive()) throw importPollAbortError();
      let targetAt = nextAllowedAt;
      let delayMs = targetAt - now();
      while (delayMs > 0) {
        await wait(delayMs);
        if (!isActive()) throw importPollAbortError();
        if (nextAllowedAt <= targetAt) break;
        delayMs = nextAllowedAt - Math.max(now(), targetAt);
        targetAt = nextAllowedAt;
      }
      if (minRequestSpacingMs > 0) {
        nextAllowedAt = now() + minRequestSpacingMs;
      }
      return operation();
    };
    const result = queueTail.then(run, run);
    queueTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  return { schedule, backoff };
}

const defaultImportStatusPollScheduler = createImportStatusPollScheduler();

export async function pollForImportStatus(
  objectKey,
  {
    request = defaultFetch,
    wait = waitForImportPoll,
    now = () => globalThis.Date.now(),
    scheduler = defaultImportStatusPollScheduler,
    initialDelayMs = IMPORT_STATUS_INITIAL_DELAY_MS,
    intervalMs = IMPORT_STATUS_POLL_INTERVAL_MS,
    maxAttempts = IMPORT_STATUS_MAX_ATTEMPTS,
    maxRateLimitRetries = IMPORT_STATUS_MAX_RATE_LIMIT_RETRIES,
    isActive = /** @returns {boolean} */ () => true,
    onUpdate = (_status) => {},
  } = {},
) {
  if (initialDelayMs > 0) await wait(initialDelayMs);
  let attempts = 0;
  let rateLimitRetries = 0;
  while (attempts < maxAttempts) {
    if (!isActive()) throw importPollAbortError();
    let status;
    try {
      status = await scheduler.schedule(
        async () => {
          try {
            return await fetchImportStatus(objectKey, { request, now });
          } catch (error) {
            if (error?.name === "ImportStatusRateLimitError") {
              const fallbackMs = Math.min(
                IMPORT_STATUS_DEFAULT_RETRY_AFTER_MS * 2 ** rateLimitRetries,
                IMPORT_STATUS_MAX_RETRY_AFTER_MS,
              );
              const delayMs =
                typeof error.retryAfterMs === "number" &&
                globalThis.Number.isFinite(error.retryAfterMs)
                  ? Math.max(error.retryAfterMs, 0)
                  : fallbackMs;
              scheduler.backoff(delayMs);
            }
            throw error;
          }
        },
        { wait, isActive },
      );
    } catch (error) {
      if (error?.name === "ImportStatusRateLimitError") {
        rateLimitRetries += 1;
        if (rateLimitRetries <= maxRateLimitRetries) {
          continue;
        }
        throw importStatusTimeoutError();
      }
      throw error;
    }
    if (!isActive()) throw importPollAbortError();
    attempts += 1;
    onUpdate(status);
    if (status.state !== "pending") return status;
    if (attempts < maxAttempts && intervalMs > 0) await wait(intervalMs);
  }
  throw importStatusTimeoutError();
}

function importStatusTimeoutError() {
  const error = new Error(
    "The imported report is still queued for parsing; its report type and policy domain are not yet known.",
  );
  error.name = "ImportStatusTimeoutError";
  return error;
}

function waitForImportPoll(milliseconds) {
  return new Promise((resolve) => globalThis.setTimeout(resolve, milliseconds));
}

function importPollAbortError() {
  return new globalThis.DOMException("The import status wait was cancelled.", "AbortError");
}

function replaceImportOutcome(setOutcomes, id, replacement) {
  setOutcomes((current) =>
    current.map((entry) =>
      entry.id === id ? { ...entry, ...replacement, file: undefined } : entry,
    ),
  );
}

const IMPORT_OUTCOME_REQUIRED_KEYS = new Set([
  "source",
  "objectKey",
  "detectedFormat",
  "rawSize",
  "sha256",
  "queued",
  "rejectedReason",
]);

const IMPORT_OUTCOME_OPTIONAL_KEYS = new Set([
  "selectedPolicyDomain",
  "parseStatus",
  "statusDetail",
]);

function isImportOutcome(value) {
  if (value === null || typeof value !== "object") return false;
  const keys = Object.keys(value);
  for (const required of IMPORT_OUTCOME_REQUIRED_KEYS) {
    if (!Object.hasOwn(value, required)) return false;
  }
  for (const key of keys) {
    if (!IMPORT_OUTCOME_REQUIRED_KEYS.has(key) && !IMPORT_OUTCOME_OPTIONAL_KEYS.has(key)) {
      return false;
    }
  }
  const reportTypes = new Set(["dmarc-aggregate", "dmarc-failure", "tlsrpt", "unknown"]);
  if (
    value.selectedPolicyDomain !== undefined &&
    value.selectedPolicyDomain !== null &&
    (typeof value.selectedPolicyDomain !== "string" || value.selectedPolicyDomain.length === 0)
  ) {
    return false;
  }
  if (
    value.parseStatus !== undefined &&
    value.parseStatus !== "pending" &&
    value.parseStatus !== "not-queued"
  ) {
    return false;
  }
  if (
    value.statusDetail !== undefined &&
    value.statusDetail !== null &&
    typeof value.statusDetail !== "string"
  ) {
    return false;
  }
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

function isImportStatus(value) {
  if (value === null || typeof value !== "object") return false;
  const validStates = new Set(["pending", "stored", "duplicate", "triage", "failed"]);
  const reportTypes = new Set(["dmarc-aggregate", "dmarc-failure", "tlsrpt", "unknown"]);
  if (
    typeof value.objectKey !== "string" ||
    value.objectKey.length === 0 ||
    !validStates.has(value.state) ||
    !Array.isArray(value.reports) ||
    !Array.isArray(value.triageItems)
  ) {
    return false;
  }
  const reportsValid = value.reports.every(
    (report) =>
      report !== null &&
      typeof report === "object" &&
      Number.isSafeInteger(report.id) &&
      report.id > 0 &&
      reportTypes.has(report.reportType) &&
      typeof report.policyDomain === "string" &&
      report.policyDomain.length > 0 &&
      (report.reporterName === null || typeof report.reporterName === "string") &&
      typeof report.receivedAt === "string" &&
      Number.isSafeInteger(report.recordCount) &&
      report.recordCount >= 0,
  );
  if (!reportsValid) return false;
  return value.triageItems.every(
    (item) =>
      item !== null &&
      typeof item === "object" &&
      Number.isSafeInteger(item.id) &&
      item.id > 0 &&
      typeof item.kind === "string" &&
      (item.policyDomain === null || typeof item.policyDomain === "string") &&
      reportTypes.has(item.reportTypeHint) &&
      (item.detectedReportType === null || reportTypes.has(item.detectedReportType)) &&
      typeof item.errorCode === "string" &&
      typeof item.errorDetail === "string" &&
      typeof item.reprocessStatus === "string",
  );
}
