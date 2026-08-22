import { Download, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import {
  Button,
  EmptyState,
  ErrorState,
  Explanation,
  LoadingState,
  Panel,
} from "./design-system.jsx";

export function ScheduledExportsGuidance() {
  return (
    <Explanation id="scheduled-exports-guidance" summary="What this page can do">
      <p>
        A schedule defines which monitored domains are included and when a durable report is
        produced. Selecting a schedule only changes which completed files are shown; downloading a
        file does not change the schedule or domain.
      </p>
      <p>
        Refresh reloads the list and completed files. It does not start an export. You cannot
        create, pause, or change a schedule on this page; those management controls are not
        available here.
      </p>
    </Explanation>
  );
}

const MAX_CLIENT_PAGES = 1_000;

export function createScheduledExportsRequestCoordinator(request) {
  let epoch = 0;
  return {
    async refresh() {
      const requestEpoch = ++epoch;
      try {
        const schedules = await loadScheduledExports(request);
        return requestEpoch === epoch ? { current: true, schedules } : { current: false };
      } catch (error) {
        if (requestEpoch !== epoch) return { current: false };
        throw error;
      }
    },
    async detail(scheduleId) {
      const requestEpoch = epoch;
      try {
        const detail = await loadScheduledExport(scheduleId, request);
        return requestEpoch === epoch ? { current: true, detail } : { current: false };
      } catch (error) {
        if (requestEpoch !== epoch) return { current: false };
        throw error;
      }
    },
    invalidate() {
      epoch += 1;
    },
  };
}

export default function ScheduledExportsPage({ request = defaultFetch }) {
  const [state, setState] = useState({ status: "loading" });
  const [selectedScheduleId, setSelectedScheduleId] = useState(null);
  const requestCoordinator = useMemo(
    () => createScheduledExportsRequestCoordinator(request),
    [request],
  );

  const refresh = useCallback(async () => {
    setState({ status: "loading" });
    try {
      const result = await requestCoordinator.refresh();
      if (!result.current) return;
      const schedules = result.schedules;
      setState({ status: "ready", schedules, details: {} });
      setSelectedScheduleId((current) =>
        current !== null && schedules.some((item) => item.scheduleId === current)
          ? current
          : (schedules[0]?.scheduleId ?? null),
      );
    } catch (error) {
      setState({
        status: "error",
        message: error instanceof Error ? error.message : "Scheduled exports could not load.",
      });
    }
  }, [requestCoordinator]);

  useEffect(() => void refresh(), [refresh]);
  useEffect(() => () => requestCoordinator.invalidate(), [requestCoordinator]);

  const loadDetails = useCallback(
    async (scheduleId) => {
      if (state.status !== "ready") return;
      setState((current) => ({
        ...current,
        details: {
          ...current.details,
          [scheduleId]: { status: "loading" },
        },
      }));
      try {
        const result = await requestCoordinator.detail(scheduleId);
        if (!result.current) return;
        const detail = result.detail;
        setState((current) => ({
          ...current,
          details: {
            ...current.details,
            [scheduleId]: { status: "ready", detail },
          },
        }));
      } catch (error) {
        setState((current) => ({
          ...current,
          details: {
            ...current.details,
            [scheduleId]: {
              status: "error",
              message:
                error instanceof Error
                  ? error.message
                  : "The scheduled export detail could not load.",
            },
          },
        }));
      }
    },
    [requestCoordinator, state.status],
  );

  useEffect(() => {
    if (selectedScheduleId !== null) void loadDetails(selectedScheduleId);
  }, [loadDetails, selectedScheduleId]);

  if (state.status === "loading") {
    return (
      <div data-screen="scheduled-exports">
        <LoadingState count={3} label="Loading scheduled exports" />
      </div>
    );
  }
  if (state.status === "error") {
    return (
      <div data-screen="scheduled-exports">
        <ErrorState
          title="Scheduled exports could not load"
          action={<Button onClick={() => void refresh()}>Try again</Button>}
        >
          {state.message}
        </ErrorState>
      </div>
    );
  }

  const schedules = state.schedules;
  const selected = schedules.find((schedule) => schedule.scheduleId === selectedScheduleId);
  const detailState = selectedScheduleId === null ? null : state.details[selectedScheduleId];

  return (
    <div data-screen="scheduled-exports">
      <header className="page-heading page-heading-with-action">
        <div>
          <h1>Scheduled exports</h1>
          <p>
            Durable technical, stakeholder, CSV, and JSON reports for one domain or all monitored
            domains.
          </p>
        </div>
        <Button intent="secondary" onClick={() => void refresh()}>
          <RefreshCw aria-hidden="true" size={16} />
          Refresh
        </Button>
      </header>

      <ScheduledExportsGuidance />

      {schedules.length === 0 ? (
        <EmptyState title="No scheduled exports">
          Create a schedule through the authenticated API to make a report available here.
        </EmptyState>
      ) : (
        <div style={layout}>
          <Panel data-section="schedule">
            <h2>Report schedules</h2>
            <div style={stack}>
              {schedules.map((schedule) => (
                <button
                  className={`scheduled-export-row${
                    schedule.scheduleId === selectedScheduleId
                      ? " scheduled-export-row-selected"
                      : ""
                  }`}
                  type="button"
                  key={schedule.scheduleId}
                  onClick={() => setSelectedScheduleId(schedule.scheduleId)}
                  aria-pressed={schedule.scheduleId === selectedScheduleId}
                >
                  <span>
                    <strong>{scopeLabel(schedule.scope)}</strong>
                    <small>
                      {cadenceLabel(schedule.cadence)} · {schedule.enabled ? "Enabled" : "Paused"}
                    </small>
                  </span>
                  <span aria-hidden="true">›</span>
                </button>
              ))}
            </div>
          </Panel>

          <Panel data-section="downloads">
            <h2>Downloads</h2>
            <div
              aria-live="polite"
              aria-busy={
                selected === undefined ||
                detailState === undefined ||
                detailState?.status === "loading"
              }
            >
              {selected === undefined ||
              detailState === undefined ||
              detailState.status === "loading" ? (
                <p>Loading artifacts…</p>
              ) : detailState?.status === "error" ? (
                <ErrorState title="Downloads could not load">{detailState.message}</ErrorState>
              ) : (
                <ArtifactList schedule={selected} artifacts={detailState.detail.artifacts} />
              )}
            </div>
          </Panel>
        </div>
      )}
    </div>
  );
}

export async function loadScheduledExports(request = defaultFetch) {
  const schedules = [];
  const seenCursors = new Set();
  let cursor = null;
  for (let page = 0; page < MAX_CLIENT_PAGES; page += 1) {
    const path = pagedPath("/api/v1/scheduled-exports", cursor);
    const body = await getJson(request, path);
    if (!Array.isArray(body.data?.schedules) || !body.data.schedules.every(isSchedule)) {
      throw new Error("The scheduled export response was invalid.");
    }
    schedules.push(...body.data.schedules);
    const nextCursor = responseCursor(
      body.data.nextCursor,
      "The scheduled export response was invalid.",
    );
    if (nextCursor === null) return schedules;
    if (seenCursors.has(nextCursor)) {
      throw new Error("The scheduled export pagination cursor repeated.");
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }
  throw new Error("The scheduled export pagination limit was exceeded.");
}

export async function loadScheduledExport(scheduleId, request = defaultFetch) {
  if (!isId(scheduleId)) throw new Error("A valid schedule is required.");
  const basePath = `/api/v1/scheduled-exports/${encodeURIComponent(scheduleId)}`;
  const seenCursors = new Set();
  const runs = [];
  const artifacts = [];
  let cursor = null;
  let schedule = null;
  for (let page = 0; page < MAX_CLIENT_PAGES; page += 1) {
    const body = await getJson(request, pagedPath(basePath, cursor));
    if (
      !isSchedule(body.data?.schedule) ||
      body.data.schedule.scheduleId !== scheduleId ||
      !Array.isArray(body.data?.runs) ||
      !Array.isArray(body.data?.artifacts) ||
      !body.data.artifacts.every(isArtifact)
    ) {
      throw new Error("The scheduled export detail response was invalid.");
    }
    if (schedule !== null && body.data.schedule.tenantId !== schedule.tenantId) {
      throw new Error("The scheduled export detail response was invalid.");
    }
    schedule ??= body.data.schedule;
    runs.push(...body.data.runs);
    artifacts.push(...body.data.artifacts);
    const nextCursor = responseCursor(
      body.data.nextCursor,
      "The scheduled export detail response was invalid.",
    );
    if (nextCursor === null) {
      return { schedule, runs, artifacts, nextCursor: null };
    }
    if (seenCursors.has(nextCursor)) {
      throw new Error("The scheduled export pagination cursor repeated.");
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }
  throw new Error("The scheduled export pagination limit was exceeded.");
}

function pagedPath(basePath, cursor) {
  return cursor === null ? basePath : `${basePath}?cursor=${encodeURIComponent(cursor)}`;
}

function responseCursor(value, message) {
  if (value === undefined || value === null) return null;
  if (
    typeof value !== "string" ||
    value === "" ||
    value.length > 1_024 ||
    !/^[A-Za-z0-9_-]+$/u.test(value)
  ) {
    throw new Error(message);
  }
  return value;
}

function ArtifactList({ schedule, artifacts }) {
  if (artifacts.length === 0) {
    return <p>No completed artifacts are available yet.</p>;
  }
  return (
    <ul style={artifactList}>
      {artifacts.map((artifact) => (
        <li key={artifact.artifactId}>
          <a
            href={`/api/v1/scheduled-exports/${encodeURIComponent(
              schedule.scheduleId,
            )}/artifacts/${encodeURIComponent(artifact.artifactId)}`}
            download={artifact.filename}
          >
            <Download aria-hidden="true" size={15} />
            <span>
              <strong>{artifact.filename}</strong>
              <small>
                {artifact.kind} · {formatBytes(artifact.byteLength)} ·{" "}
                {formatDate(artifact.createdAt)}
              </small>
            </span>
          </a>
        </li>
      ))}
    </ul>
  );
}

async function getJson(request, path) {
  const response = await request(path, {
    headers: { accept: "application/json" },
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.status !== "ok") {
    throw new Error(body?.error?.message ?? `The request failed with ${response.status}.`);
  }
  return body;
}

function isSchedule(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    isId(value.scheduleId) &&
    typeof value.tenantId === "string" &&
    isScope(value.scope) &&
    isCadence(value.cadence) &&
    typeof value.anchorAt === "string" &&
    typeof value.enabled === "boolean" &&
    (value.emailChannelId === null || typeof value.emailChannelId === "string")
  );
}

function isCadence(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    ["day", "week", "month"].includes(value.unit) &&
    Number.isSafeInteger(value.interval) &&
    value.interval >= 1 &&
    value.interval <= (value.unit === "day" ? 31 : 12) &&
    typeof value.atUtc === "string" &&
    /^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(value.atUtc) &&
    (value.unit !== "day" || (value.weekday === undefined && value.dayOfMonth === undefined)) &&
    (value.unit !== "week" ||
      (Number.isSafeInteger(value.weekday) &&
        value.weekday >= 0 &&
        value.weekday <= 6 &&
        value.dayOfMonth === undefined)) &&
    (value.unit !== "month" ||
      (Number.isSafeInteger(value.dayOfMonth) &&
        value.dayOfMonth >= 1 &&
        value.dayOfMonth <= 28 &&
        value.weekday === undefined))
  );
}

function isArtifact(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    isId(value.artifactId) &&
    typeof value.scheduleId === "string" &&
    typeof value.periodKey === "string" &&
    ["technical", "stakeholder", "csv", "json"].includes(value.kind) &&
    typeof value.filename === "string" &&
    typeof value.contentType === "string" &&
    (value.byteLength === null || Number.isSafeInteger(value.byteLength)) &&
    typeof value.createdAt === "string"
  );
}

function isScope(value) {
  return (
    value?.kind === "all-domains" ||
    (value?.kind === "policy-domain" && typeof value.policyDomain === "string")
  );
}

function isId(value) {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value);
}

function scopeLabel(scope) {
  return scope.kind === "all-domains" ? "All monitored domains" : scope.policyDomain;
}

function cadenceLabel(cadence) {
  const interval = cadence.interval === 1 ? "" : `every ${cadence.interval} `;
  const unit = cadence.interval === 1 ? cadence.unit : `${cadence.unit}s`;
  const when =
    cadence.unit === "week"
      ? ` on ${weekdayNames[cadence.weekday] ?? `weekday ${cadence.weekday}`}`
      : cadence.unit === "month"
        ? ` on day ${cadence.dayOfMonth}`
        : "";
  return `${interval}${unit}${when} at ${cadence.atUtc} UTC`;
}

const weekdayNames = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function formatBytes(value) {
  if (value === null) return "size unavailable";
  if (value < 1_024) return `${value} B`;
  if (value < 1_024 * 1_024) return `${Math.round(value / 1_024)} KiB`;
  return `${Math.round((value / (1_024 * 1_024)) * 10) / 10} MiB`;
}

function formatDate(value) {
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed.toLocaleString() : value;
}

const layout = {
  display: "grid",
  gridTemplateColumns: "minmax(260px, 0.8fr) minmax(0, 1.2fr)",
  gap: "var(--space-5)",
  alignItems: "start",
};

const stack = { display: "grid", gap: "var(--space-2)" };
const artifactList = {
  listStyle: "none",
  margin: 0,
  padding: 0,
  display: "grid",
  gap: "var(--space-2)",
};
