import { useCallback, useEffect, useRef, useState } from 'react';

import AssessmentSurface from '../features/assessments/assessment-surface.jsx';
import { defaultFetch } from '../shared/fetcher.ts';
import ReportsPage from './reports.jsx';
import SourceDrilldown from '../features/sources/source-drilldown.jsx';
import SourceInventory from '../features/sources/source-inventory.jsx';
import { TlsRptAnalyticsView } from '../features/tls/analytics-view';
import { updateSourceDecision, updateSourceDecisions } from './sources.jsx';

export function ReportSurfacePage({ search = '' }) {
  const policyDomain = parameter(search, 'policyDomain');
  const filters = reportFilters(search, policyDomain);
  const path = policyDomain === null ? null : reportSurfacePath(filters);
  const state = useSurface(path);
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
        state: 'pending',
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
              state: 'rejected',
              reason: 'Choose a supported report file type.',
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
              state: 'complete',
              outcome,
            });
          } catch (error) {
            replaceImportOutcome(setImportOutcomes, entry.id, {
              id: entry.id,
              fileName: entry.fileName,
              state: 'rejected',
              reason:
                error instanceof Error
                  ? error.message
                  : 'The report file could not be submitted.',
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
    const objectKey = report.archive?.objectKey;
    if (
      reprocessingReportIdRef.current !== null ||
      typeof objectKey !== 'string' ||
      objectKey.length === 0
    ) {
      return;
    }
    reprocessingReportIdRef.current = report.id;
    setReprocessingReportId(report.id);
    try {
      const outcome = await reprocessArchivedReport(objectKey);
      setReprocessResults((current) => ({
        ...current,
        [report.id]: { state: 'complete', outcome },
      }));
    } catch (error) {
      setReprocessResults((current) => ({
        ...current,
        [report.id]: {
          state: 'rejected',
          reason:
            error instanceof Error
              ? error.message
              : 'The archived report could not be queued for reprocessing.',
        },
      }));
    } finally {
      reprocessingReportIdRef.current = null;
      setReprocessingReportId(null);
    }
  }, []);
  if (policyDomain === null) return <DomainSelection surface="reports" />;
  if (state.status !== 'ready') return <SurfaceState state={state} />;
  return (
    <ReportsPage
      policyDomain={policyDomain}
      filters={filters}
      reports={state.data.reports}
      failureReports={state.data.failureReports}
      failureReportPrivacy={state.data.failureReportPrivacy}
      triageItems={state.data.triageItems}
      sourceVolume={state.data.sourceVolume}
      alignment={state.data.alignment}
      importOutcomes={importOutcomes.filter(
        (entry) => entry.policyDomain === policyDomain,
      )}
      importBusy={importBusy}
      onImportFiles={importFiles}
      onReprocess={reprocessReport}
      reprocessingReportId={reprocessingReportId}
      reprocessResults={reprocessResults}
    />
  );
}

const reportMediaTypes = new Set([
  'message/rfc822',
  'application/gzip',
  'application/zip',
  'application/xml',
  'text/xml',
  'application/json',
]);

const reportExtensionMediaTypes = new Map([
  ['eml', 'message/rfc822'],
  ['gz', 'application/gzip'],
  ['gzip', 'application/gzip'],
  ['zip', 'application/zip'],
  ['xml', 'application/xml'],
  ['json', 'application/json'],
]);

export function contentTypeForReportFile(file) {
  const declared = file.type.trim().toLowerCase();
  if (reportMediaTypes.has(declared)) return declared;
  const separator = file.name.lastIndexOf('.');
  if (separator < 0) return null;
  return (
    reportExtensionMediaTypes.get(
      file.name.slice(separator + 1).toLowerCase(),
    ) ?? null
  );
}

export async function importReportFile(
  policyDomain,
  file,
  request = defaultFetch,
  contentType = contentTypeForReportFile(file),
) {
  if (contentType === null) {
    throw new Error('Choose a supported report file type.');
  }
  const parameters = new globalThis.URLSearchParams({ policyDomain });
  const response = await request(`/api/v1/reports/import?${parameters}`, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': contentType,
    },
    body: file,
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.status !== 'ok') {
    throw new Error(
      body?.error?.message ?? `The request failed with ${response.status}.`,
    );
  }
  const outcome = body.data?.import;
  if (!isImportOutcome(outcome)) {
    throw new Error('The import response was invalid.');
  }
  return outcome;
}

export async function reprocessArchivedReport(
  objectKey,
  request = defaultFetch,
) {
  const response = await request('/api/v1/reports/reprocess', {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ objectKey }),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.status !== 'ok') {
    throw new Error(
      body?.error?.message ?? `The request failed with ${response.status}.`,
    );
  }
  const outcome = body.data?.import;
  if (!isImportOutcome(outcome) || outcome.source !== 'archive-reprocess') {
    throw new Error('The reprocess response was invalid.');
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
  if (value === null || typeof value !== 'object') return false;
  const keys = Object.keys(value).sort();
  if (
    keys.join(',') !==
    'detectedFormat,objectKey,queued,rawSize,rejectedReason,sha256,source'
  ) {
    return false;
  }
  const reportTypes = new Set([
    'dmarc-aggregate',
    'dmarc-failure',
    'tlsrpt',
    'unknown',
  ]);
  return (
    (value.source === 'operator-upload' ||
      value.source === 'archive-reprocess') &&
    typeof value.objectKey === 'string' &&
    value.objectKey.length > 0 &&
    reportTypes.has(value.detectedFormat) &&
    Number.isSafeInteger(value.rawSize) &&
    value.rawSize >= 0 &&
    typeof value.sha256 === 'string' &&
    /^[0-9a-f]{64}$/u.test(value.sha256) &&
    typeof value.queued === 'boolean' &&
    (value.queued
      ? value.rejectedReason === null
      : typeof value.rejectedReason === 'string' &&
        value.rejectedReason.length > 0)
  );
}

export function AssessmentSurfacePage({ search = '' }) {
  const policyDomain = parameter(search, 'policyDomain');
  const selectedRun = parameter(search, 'runId');
  const [rangeDays, setRangeDays] = useState(30);
  const path =
    policyDomain === null
      ? null
      : `/api/v1/assessment-surface?policyDomain=${encodeURIComponent(policyDomain)}&rangeDays=${rangeDays}${selectedRun === null ? '' : `&runId=${encodeURIComponent(selectedRun)}`}`;
  const state = useSurface(path);
  if (policyDomain === null) return <DomainSelection surface="assessments" />;
  if (state.status !== 'ready') return <SurfaceState state={state} />;
  return (
    <AssessmentSurface
      history={state.data.history}
      detail={state.data.detail}
      selectorHealth={state.data.selectorHealth}
      complianceTrend={state.data.complianceTrend}
      onRangeChange={setRangeDays}
    />
  );
}

export function SourceInventoryPage() {
  const state = useSurface('/api/v1/sources');
  const [selectedAsn, setSelectedAsn] = useState('all');
  const [selectedSourceIps, setSelectedSourceIps] = useState([]);
  const [bulkState, setBulkState] = useState({ busy: false, message: null });
  const bulkBusyRef = useRef(false);
  const updateSelection = useCallback((sourceIp, selected) => {
    setSelectedSourceIps((current) =>
      selected
        ? [...new Set([...current, sourceIp])]
        : current.filter((candidate) => candidate !== sourceIp),
    );
  }, []);
  const applyBulkDecision = useCallback(async (sourceIps, decision) => {
    if (bulkBusyRef.current) return;
    bulkBusyRef.current = true;
    setBulkState({ busy: true, message: null });
    try {
      const outcome = await updateSourceDecisions(sourceIps, { decision });
      setSelectedSourceIps([]);
      setBulkState({
        busy: false,
        message: `${outcome.applied.length} applied; ${outcome.rejected.length} rejected.`,
      });
    } catch (error) {
      setBulkState({
        busy: false,
        message:
          error instanceof Error
            ? error.message
            : 'The source decisions could not be stored.',
      });
    } finally {
      bulkBusyRef.current = false;
    }
  }, []);
  if (state.status !== 'ready') return <SurfaceState state={state} />;
  return (
    <>
      {bulkState.message === null ? null : (
        <p className="notice" role="status">
          {bulkState.message}
        </p>
      )}
      <SourceInventory
        sources={state.data.sources}
        truncated={state.data.truncated}
        selectedAsn={selectedAsn}
        onAsnChange={setSelectedAsn}
        selectedSourceIps={selectedSourceIps}
        onSelectionChange={updateSelection}
        onBulkDecision={applyBulkDecision}
        busy={bulkState.busy}
      />
    </>
  );
}

export function SourceDrilldownPage({ pathname }) {
  const encoded = pathname.slice('/sources/'.length);
  const sourceIp = encoded === '' ? null : safeDecode(encoded);
  const path =
    sourceIp === null || sourceIp === ''
      ? null
      : `/api/v1/sources/${encodeURIComponent(sourceIp)}`;
  const state = useSurface(path);
  const observations = useSourceObservations(sourceIp);
  const [decisionState, setDecisionState] = useState({
    decision: null,
    history: [],
    busy: false,
    error: null,
  });
  useEffect(() => {
    if (state.status !== 'ready') return;
    setDecisionState({
      decision: state.data.source.decision,
      history: state.data.source.decisionHistory,
      busy: false,
      error: null,
    });
  }, [sourceIp, state]);
  const applyDecision = useCallback(async (requestedSource, patch) => {
    setDecisionState((current) => ({ ...current, busy: true, error: null }));
    try {
      const result = await updateSourceDecision(requestedSource, patch);
      setDecisionState({
        decision: result.decision,
        history: result.history,
        busy: false,
        error: null,
      });
    } catch (error) {
      setDecisionState((current) => ({
        ...current,
        busy: false,
        error:
          error instanceof Error
            ? error.message
            : 'The source decision could not be stored.',
      }));
    }
  }, []);
  if (path === null)
    return <SurfaceError detail="The source address is missing." />;
  if (state.status !== 'ready') return <SurfaceState state={state} />;
  const history =
    observations.status === 'ready'
      ? observations.items
      : state.data.source.data.history;
  return (
    <>
      {decisionState.error === null ? null : (
        <p className="notice" role="alert">
          {decisionState.error}
        </p>
      )}
      <SourceDrilldown
        data={{ ...state.data.source.data, history }}
        forwarding={state.data.source.forwarding}
        actionsAvailable={!decisionState.busy}
        decision={decisionState.decision}
        decisionHistory={decisionState.history}
        onApprove={(ip) => applyDecision(ip, { decision: 'approved' })}
        onMarkThirdParty={(ip) =>
          applyDecision(ip, { decision: 'third-party' })
        }
        onForwardingDecision={(ip, forwardingVerdict) =>
          applyDecision(ip, { forwardingVerdict })
        }
        onTag={(ip, patch) => applyDecision(ip, patch)}
        onMute={(ip, patch) => applyDecision(ip, patch)}
        historyHasMore={
          observations.status === 'ready' && observations.nextCursor !== null
        }
        historyLoading={observations.loadingMore === true}
        historyError={observations.pageError}
        onLoadMoreHistory={observations.loadMore}
      />
    </>
  );
}

function useSourceObservations(sourceIp) {
  const activeSource = useRef(sourceIp);
  const [state, setState] = useState({
    status: sourceIp === null ? 'idle' : 'loading',
    items: [],
    nextCursor: null,
    loadingMore: false,
    pageError: null,
  });
  useEffect(() => {
    activeSource.current = sourceIp;
    if (sourceIp === null) return undefined;
    const controller = new globalThis.AbortController();
    let ignore = false;
    setState({
      status: 'loading',
      items: [],
      nextCursor: null,
      loadingMore: false,
      pageError: null,
    });
    void fetchObservationPage(sourceIp, null, controller.signal)
      .then((page) => {
        if (!ignore) {
          setState({
            status: 'ready',
            items: page.observations,
            nextCursor: page.nextCursor,
            loadingMore: false,
            pageError: null,
          });
        }
      })
      .catch((error) => {
        if (ignore || error?.name === 'AbortError') return;
        setState({
          status: 'error',
          items: [],
          nextCursor: null,
          loadingMore: false,
          pageError: null,
        });
      });
    return () => {
      ignore = true;
      controller.abort();
    };
  }, [sourceIp]);

  const loadMore = useCallback(() => {
    if (
      sourceIp === null ||
      state.status !== 'ready' ||
      state.nextCursor === null ||
      state.loadingMore
    ) {
      return;
    }
    const cursor = state.nextCursor;
    const requestedSource = sourceIp;
    setState((current) => ({
      ...current,
      loadingMore: true,
      pageError: null,
    }));
    void fetchObservationPage(requestedSource, cursor)
      .then((page) => {
        if (activeSource.current !== requestedSource) return;
        setState((current) => ({
          status: 'ready',
          items: appendUniqueObservations(current.items, page.observations),
          nextCursor: page.nextCursor,
          loadingMore: false,
          pageError: null,
        }));
      })
      .catch((error) => {
        if (activeSource.current !== requestedSource) return;
        setState((current) => ({
          ...current,
          loadingMore: false,
          pageError:
            error instanceof Error
              ? error.message
              : 'Older observations could not be loaded.',
        }));
      });
  }, [sourceIp, state]);

  return { ...state, loadMore };
}

async function fetchObservationPage(sourceIp, cursor, signal) {
  const parameters = new globalThis.URLSearchParams({ limit: '50' });
  if (cursor !== null) parameters.set('cursor', cursor);
  const response = await defaultFetch(
    `/api/v1/sources/${encodeURIComponent(sourceIp)}/observations?${parameters.toString()}`,
    signal === undefined ? undefined : { signal },
  );
  const body = await response.json();
  if (!response.ok || body?.status !== 'ok') {
    throw new Error(
      body?.error?.message ?? `The request failed with ${response.status}.`,
    );
  }
  return body.data;
}

export function appendUniqueObservations(current, next) {
  const seen = new Set(current.map((item) => item.rowId));
  return [...current, ...next.filter((item) => !seen.has(item.rowId))];
}

export function TlsSurfacePage({ search = '' }) {
  const policyDomain = parameter(search, 'policyDomain');
  const [rangeDays, setRangeDays] = useState(30);
  const path =
    policyDomain === null
      ? null
      : `/api/v1/tls?policyDomain=${encodeURIComponent(policyDomain)}&rangeDays=${rangeDays}`;
  const state = useSurface(path);
  if (policyDomain === null) return <DomainSelection surface="TLS reporting" />;
  if (state.status !== 'ready') return <SurfaceState state={state} />;
  return (
    <div data-feature="tls-surface">
      <label>
        Reporting range{' '}
        <select
          value={rangeDays}
          onChange={(event) => setRangeDays(Number(event.target.value))}
        >
          <option value="7">7 days</option>
          <option value="30">30 days</option>
          <option value="90">90 days</option>
        </select>
      </label>
      <TlsRptAnalyticsView analytics={state.data.analytics} />
    </div>
  );
}

function useSurface(path) {
  const [state, setState] = useState({
    status: path === null ? 'idle' : 'loading',
  });
  useEffect(() => {
    if (path === null) {
      setState({ status: 'idle' });
      return undefined;
    }
    const controller = new globalThis.AbortController();
    let ignore = false;
    setState({ status: 'loading' });
    void defaultFetch(path, {
      headers: { accept: 'application/json' },
      signal: controller.signal,
    })
      .then(async (response) => {
        const body = await response.json();
        if (!response.ok || body?.status !== 'ok') {
          throw new Error(
            body?.error?.message ??
              `The request failed with ${response.status}.`,
          );
        }
        if (!ignore) setState({ status: 'ready', data: body.data });
      })
      .catch((error) => {
        if (ignore || error?.name === 'AbortError') return;
        setState({
          status: 'error',
          detail:
            error instanceof Error
              ? error.message
              : 'The surface could not be loaded.',
        });
      });
    return () => {
      ignore = true;
      controller.abort();
    };
  }, [path]);
  return state;
}

function SurfaceState({ state }) {
  return state.status === 'error' ? (
    <SurfaceError detail={state.detail} />
  ) : (
    <section className="empty-state" aria-live="polite">
      <h1>Loading product data</h1>
      <p>The authenticated view is reading tenant-scoped data.</p>
    </section>
  );
}

function SurfaceError({ detail }) {
  return (
    <section className="empty-state" role="alert">
      <h1>This view could not be loaded</h1>
      <p>{detail}</p>
    </section>
  );
}

function DomainSelection({ surface }) {
  return (
    <section className="empty-state">
      <h1>Choose a policy domain</h1>
      <p>
        Open this {surface} view with a validated <code>policyDomain</code>{' '}
        query parameter. Domain onboarding remains unavailable until its API and
        DNS-verification contract is frozen.
      </p>
      <a className="button" href="/domains">
        Review domain setup
      </a>
    </section>
  );
}

function parameter(search, name) {
  const values = new globalThis.URLSearchParams(search).getAll(name);
  if (values.length !== 1) return null;
  const value = values[0]?.trim();
  return value ? value : null;
}

function reportFilters(search, policyDomain) {
  const parameters = new globalThis.URLSearchParams(search);
  const reporter = singleOptional(parameters, 'reporter');
  const reportType = singleOptional(parameters, 'reportType');
  const periodStart = dateEpoch(singleOptional(parameters, 'periodStart'));
  const periodEndValue = singleOptional(parameters, 'periodEnd');
  const periodEnd =
    periodEndValue === null ? undefined : dateEpoch(periodEndValue, 86_399);
  return {
    policyDomain,
    ...(reporter === null ? {} : { reporter }),
    ...(reportType === null ? {} : { reportType }),
    ...(periodStart === undefined ? {} : { periodStart }),
    ...(periodEnd === undefined ? {} : { periodEnd }),
  };
}

function reportSurfacePath(filters) {
  const parameters = new globalThis.URLSearchParams({
    policyDomain: filters.policyDomain,
  });
  for (const key of ['reporter', 'reportType', 'periodStart', 'periodEnd']) {
    const value = filters[key];
    if (value !== undefined && value !== null) {
      parameters.set(key, String(value));
    }
  }
  return `/api/v1/report-surface?${parameters.toString()}`;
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

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return '';
  }
}
