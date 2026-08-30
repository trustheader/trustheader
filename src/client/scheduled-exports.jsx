import { Download, Pause, Play, Plus, RefreshCw, Trash2 } from "lucide-react";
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
import { formatOperatorTimestamp } from "./presentation.jsx";

export function ScheduledExportsGuidance() {
  return (
    <Explanation id="scheduled-exports-guidance" summary="What this page can do">
      <p>
        A schedule defines which monitored domains are included and when a durable report is
        produced. Selecting a schedule only changes which completed files are shown; downloading a
        file does not change the schedule or domain.
      </p>
      <p>
        Refresh reloads the list and completed files. Creating a schedule establishes its first
        reporting boundary; pausing it prevents future reports without removing completed files.
        Removing a schedule is permanent.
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
  const [actionState, setActionState] = useState({
    busy: false,
    error: "",
    notice: "",
  });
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

  const runAction = useCallback(
    async (action, successMessage) => {
      setActionState({ busy: true, error: "", notice: "" });
      try {
        await action();
        setActionState({ busy: false, error: "", notice: successMessage });
        await refresh();
        return true;
      } catch (error) {
        setActionState({
          busy: false,
          error: error instanceof Error ? error.message : "The schedule could not be changed.",
          notice: "",
        });
        return false;
      }
    },
    [refresh],
  );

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
            Durable technical reports, formatted HTML stakeholder summaries, CSV, and JSON for one
            domain or all monitored domains.
          </p>
        </div>
        <Button intent="secondary" onClick={() => void refresh()}>
          <RefreshCw aria-hidden="true" size={16} />
          Refresh
        </Button>
      </header>

      <ScheduledExportsGuidance />

      {actionState.error ? <p role="alert">{actionState.error}</p> : null}
      {actionState.notice ? <p role="status">{actionState.notice}</p> : null}

      <ScheduleCreationForm
        disabled={actionState.busy}
        onCreate={(input) =>
          runAction(
            () =>
              scheduledExportApiRequest(
                "/api/v1/scheduled-exports",
                { method: "POST", body: input },
                request,
              ),
            "Scheduled export created.",
          )
        }
      />

      {schedules.length === 0 ? (
        <EmptyState title="No scheduled exports">
          Use the form above to create the first schedule. Completed reports will appear here.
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
                  data-schedule-row=""
                  type="button"
                  key={schedule.scheduleId}
                  style={scheduleRow}
                  onClick={() => setSelectedScheduleId(schedule.scheduleId)}
                  aria-pressed={schedule.scheduleId === selectedScheduleId}
                  aria-label={`${scopeLabel(schedule.scope)}, ${cadenceLabel(schedule.cadence)}, ${schedule.enabled ? "enabled" : "paused"}`}
                >
                  <span style={scheduleRowContent}>
                    <strong data-field="scope" style={boundedText}>
                      {scopeLabel(schedule.scope)}
                    </strong>
                    <small style={scheduleMetadata}>
                      <span data-field="cadence">{cadenceLabel(schedule.cadence)}</span>
                      <span data-field="status">{schedule.enabled ? "Enabled" : "Paused"}</span>
                    </small>
                  </span>
                  <span aria-hidden="true" data-field="disclosure" style={disclosureMarker}>
                    ›
                  </span>
                </button>
              ))}
            </div>
          </Panel>

          <div style={detailColumn}>
            {selected === undefined ? null : (
              <SelectedScheduleActions
                schedule={selected}
                busy={actionState.busy}
                onUpdateTime={(atUtc) =>
                  runAction(
                    () =>
                      scheduledExportApiRequest(
                        `/api/v1/scheduled-exports/${encodeURIComponent(selected.scheduleId)}`,
                        {
                          method: "PATCH",
                          body: buildScheduledExportTimePatch(selected, atUtc),
                        },
                        request,
                      ),
                    "Schedule time updated.",
                  )
                }
                onToggle={() =>
                  runAction(
                    () =>
                      scheduledExportApiRequest(
                        `/api/v1/scheduled-exports/${encodeURIComponent(selected.scheduleId)}`,
                        {
                          method: "PATCH",
                          body: { enabled: !selected.enabled },
                        },
                        request,
                      ),
                    selected.enabled ? "Schedule paused." : "Schedule resumed.",
                  )
                }
                onRemove={() =>
                  runAction(
                    () =>
                      scheduledExportApiRequest(
                        `/api/v1/scheduled-exports/${encodeURIComponent(selected.scheduleId)}`,
                        { method: "DELETE" },
                        request,
                      ),
                    "Scheduled export removed.",
                  )
                }
              />
            )}

            <Panel data-section="downloads" aria-labelledby="scheduled-export-downloads-title">
              <h2 id="scheduled-export-downloads-title">Downloads</h2>
              <div
                aria-live="polite"
                aria-busy={
                  selected === undefined ||
                  detailState === undefined ||
                  detailState?.status === "loading"
                }
              >
                <ScheduledExportDownloadState
                  schedule={selected}
                  detailState={detailState}
                  onRetry={
                    selectedScheduleId === null
                      ? undefined
                      : () => void loadDetails(selectedScheduleId)
                  }
                />
              </div>
            </Panel>
          </div>
        </div>
      )}
    </div>
  );
}

export function ScheduledExportDownloadState({ schedule, detailState, onRetry = undefined }) {
  if (schedule === undefined || detailState === undefined || detailState.status === "loading") {
    return <p role="status">Loading downloads…</p>;
  }
  if (detailState.status === "error") {
    return (
      <ErrorState
        title="Downloads could not load"
        action={
          typeof onRetry === "function" ? (
            <Button
              aria-label={`Retry loading downloads for ${scopeLabel(schedule.scope)}`}
              onClick={onRetry}
            >
              Try again
            </Button>
          ) : null
        }
      >
        {detailState.message}
      </ErrorState>
    );
  }
  return <ArtifactList schedule={schedule} artifacts={detailState.detail.artifacts} />;
}

export function SelectedScheduleActions({
  schedule,
  busy = false,
  onUpdateTime,
  onToggle,
  onRemove,
}) {
  const removalConsequenceId = "remove-schedule-consequence";

  return (
    <Panel data-section="selected-schedule" aria-labelledby="selected-schedule-title">
      <h2 id="selected-schedule-title">Selected schedule</h2>
      <p>
        <strong>{scopeLabel(schedule.scope)}</strong> · {cadenceLabel(schedule.cadence)}
      </p>
      <p id={removalConsequenceId}>
        Removing this schedule stops its future reports. Already-generated download files will no
        longer be available from this schedule.
      </p>
      <form
        aria-label="Schedule UTC time"
        onSubmit={(event) => {
          event.preventDefault();
          const values = new globalThis.FormData(event.currentTarget);
          void onUpdateTime(String(values.get("atUtc") ?? ""));
        }}
      >
        <label>
          UTC time
          <input
            key={schedule.scheduleId}
            name="atUtc"
            type="time"
            defaultValue={schedule.cadence.atUtc}
            required
          />
        </label>
        <Button type="submit" intent="secondary" disabled={busy}>
          Update UTC time
        </Button>
      </form>
      <div style={managementActions} role="group" aria-label="Schedule management">
        <Button intent="secondary" disabled={busy} onClick={() => void onToggle()}>
          {schedule.enabled ? (
            <Pause aria-hidden="true" size={16} />
          ) : (
            <Play aria-hidden="true" size={16} />
          )}
          {schedule.enabled ? "Pause schedule" : "Resume schedule"}
        </Button>
        <Button
          intent="secondary"
          disabled={busy}
          aria-describedby={removalConsequenceId}
          onClick={() => {
            if (
              !globalThis.confirm(
                `Remove the scheduled export for ${scopeLabel(schedule.scope)}? Completed download files will no longer be available from this schedule.`,
              )
            )
              return;
            void onRemove();
          }}
        >
          <Trash2 aria-hidden="true" size={16} />
          Remove schedule
        </Button>
      </div>
    </Panel>
  );
}

export function buildScheduledExportInput(draft) {
  const interval = Number(draft.interval);
  if (!Number.isSafeInteger(interval) || interval < 1) {
    throw new Error("Interval must be a whole number of at least 1.");
  }
  const maximum = draft.unit === "day" ? 31 : 12;
  if (interval > maximum) throw new Error(`Interval must not exceed ${maximum}.`);
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(draft.atUtc)) {
    throw new Error("Choose a valid UTC time.");
  }
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(draft.anchorDate)) {
    throw new Error("Choose a valid first reporting date.");
  }
  const anchorAt = `${draft.anchorDate}T${draft.atUtc}:00.000Z`;
  const parsedAnchor = new Date(anchorAt);
  const [year, month, day] = draft.anchorDate.split("-").map(Number);
  if (
    !Number.isFinite(parsedAnchor.getTime()) ||
    parsedAnchor.getUTCFullYear() !== year ||
    parsedAnchor.getUTCMonth() + 1 !== month ||
    parsedAnchor.getUTCDate() !== day
  ) {
    throw new Error("Choose a valid first reporting date.");
  }
  const scope =
    draft.scopeKind === "all-domains"
      ? { kind: "all-domains" }
      : {
          kind: "policy-domain",
          policyDomain: draft.policyDomain.trim().toLowerCase(),
        };
  if (scope.kind === "policy-domain" && !isPolicyDomain(scope.policyDomain)) {
    throw new Error("Enter a valid monitored domain.");
  }
  const cadence = { unit: draft.unit, interval, atUtc: draft.atUtc };
  if (draft.unit === "week") cadence.weekday = Number(draft.weekday);
  if (draft.unit === "month") cadence.dayOfMonth = Number(draft.dayOfMonth);
  if (!isCadence(cadence)) throw new Error("Choose a valid reporting cadence.");
  return { scope, cadence, anchorAt, enabled: true, emailChannelId: null };
}

export function buildScheduledExportTimePatch(schedule, atUtc) {
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(atUtc)) {
    throw new Error("Choose a valid UTC time.");
  }
  const anchor = new Date(schedule.anchorAt);
  if (!Number.isFinite(anchor.getTime())) throw new Error("The schedule anchor is invalid.");
  const [hour, minute] = atUtc.split(":").map(Number);
  anchor.setUTCHours(hour, minute, 0, 0);
  return {
    cadence: { ...schedule.cadence, atUtc },
    anchorAt: anchor.toISOString(),
  };
}

export async function scheduledExportApiRequest(path, options = {}, request = defaultFetch) {
  const response = await request(path, {
    method: options.method,
    headers: {
      accept: "application/json",
      ...(options.body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.status !== "ok") {
    throw new Error(body?.error?.message ?? `The request failed with ${response.status}.`);
  }
  return body.data;
}

export function ScheduleCreationForm({ disabled = false, onCreate }) {
  const [expanded, setExpanded] = useState(false);
  const [scopeKind, setScopeKind] = useState("all-domains");
  const [unit, setUnit] = useState("week");
  const [error, setError] = useState("");
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);

  function submit(event) {
    event.preventDefault();
    const values = new globalThis.FormData(event.currentTarget);
    try {
      const input = buildScheduledExportInput({
        scopeKind,
        policyDomain: String(values.get("policyDomain") ?? ""),
        unit,
        interval: String(values.get("interval") ?? ""),
        atUtc: String(values.get("atUtc") ?? ""),
        anchorDate: String(values.get("anchorDate") ?? ""),
        weekday: String(values.get("weekday") ?? ""),
        dayOfMonth: String(values.get("dayOfMonth") ?? ""),
      });
      setError("");
      void Promise.resolve(onCreate(input)).then((created) => {
        if (created) setExpanded(false);
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The schedule is invalid.");
    }
  }

  if (!expanded) {
    return (
      <Button disabled={disabled} onClick={() => setExpanded(true)}>
        <Plus aria-hidden="true" size={16} />
        Create schedule
      </Button>
    );
  }

  return (
    <Panel as="form" onSubmit={submit} aria-labelledby="create-schedule-title">
      <h2 id="create-schedule-title">Create schedule</h2>
      {error ? <p role="alert">{error}</p> : null}
      <div style={formGrid}>
        <label>
          Domain scope
          <select value={scopeKind} onChange={(event) => setScopeKind(event.target.value)}>
            <option value="all-domains">All monitored domains</option>
            <option value="policy-domain">One monitored domain</option>
          </select>
        </label>
        {scopeKind === "policy-domain" ? (
          <label>
            Monitored domain
            <input
              name="policyDomain"
              type="text"
              required
              autoComplete="off"
              placeholder="example.invalid"
            />
          </label>
        ) : null}
        <label>
          Cadence
          <select value={unit} onChange={(event) => setUnit(event.target.value)}>
            <option value="day">Days</option>
            <option value="week">Weeks</option>
            <option value="month">Months</option>
          </select>
        </label>
        <label>
          Every
          <input
            name="interval"
            type="number"
            min="1"
            max={unit === "day" ? "31" : "12"}
            defaultValue="1"
            required
          />
        </label>
        {unit === "week" ? (
          <label>
            Weekday
            <select name="weekday" defaultValue="1">
              {weekdayNames.map((name, index) => (
                <option key={name} value={index}>
                  {name}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        {unit === "month" ? (
          <label>
            Day of month
            <input name="dayOfMonth" type="number" min="1" max="28" defaultValue="1" required />
          </label>
        ) : null}
        <label>
          UTC time
          <input name="atUtc" type="time" defaultValue="07:00" required />
        </label>
        <label>
          First reporting date
          <input name="anchorDate" type="date" defaultValue={tomorrow} required />
        </label>
      </div>
      <div style={managementActions}>
        <Button type="submit" disabled={disabled}>
          Create schedule
        </Button>
        <Button
          type="button"
          intent="secondary"
          disabled={disabled}
          onClick={() => {
            setError("");
            setExpanded(false);
          }}
        >
          Cancel
        </Button>
      </div>
    </Panel>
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
        <li key={artifact.artifactId} data-artifact-row="" style={artifactRow}>
          <a
            href={`/api/v1/scheduled-exports/${encodeURIComponent(
              schedule.scheduleId,
            )}/artifacts/${encodeURIComponent(artifact.artifactId)}`}
            download={artifact.filename}
            style={artifactLink}
            // Without this the accessible name is the concatenated run of every
            // field, because the fields are separated visually rather than by
            // any character a screen reader announces.
            aria-label={`Download ${artifact.filename}, ${artifactFormatLabel(artifact.kind)}, ${formatBytes(
              artifact.byteLength,
            )}, ${formatDate(artifact.createdAt)}`}
          >
            <Download aria-hidden="true" size={15} />
            <span style={artifactContent}>
              <strong data-field="filename" style={boundedText}>
                {artifact.filename}
              </strong>
              <small style={artifactMetadata}>
                <span data-field="format">{artifactFormatLabel(artifact.kind)}</span>
                <span data-field="size">{formatBytes(artifact.byteLength)}</span>
                <span data-field="timestamp">{formatDate(artifact.createdAt)}</span>
              </small>
            </span>
          </a>
        </li>
      ))}
    </ul>
  );
}

export function artifactFormatLabel(kind) {
  switch (kind) {
    case "stakeholder":
      return "Formatted HTML";
    case "technical":
      return "Technical Markdown";
    case "csv":
      return "CSV";
    case "json":
      return "JSON";
    default:
      return "Unknown format";
  }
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

function isPolicyDomain(value) {
  return (
    value.length <= 253 &&
    value.includes(".") &&
    value
      .split(".")
      .every(
        (label) =>
          label.length >= 1 &&
          label.length <= 63 &&
          /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(label),
      )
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
  return formatOperatorTimestamp(value);
}

const layout = {
  display: "grid",
  gridTemplateColumns: "minmax(260px, 0.8fr) minmax(0, 1.2fr)",
  gap: "var(--space-5)",
  alignItems: "start",
};

const stack = { display: "grid", gap: "var(--space-2)" };
const detailColumn = { display: "grid", gap: "var(--space-5)", minWidth: 0 };
const scheduleRow = {
  display: "grid",
  gridTemplateColumns: "minmax(0, 1fr) auto",
  alignItems: "center",
  width: "100%",
  minWidth: 0,
  gap: "var(--space-3)",
  padding: "var(--space-3)",
};
const formGrid = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))",
  gap: "var(--space-4)",
  marginBottom: "var(--space-4)",
};
const managementActions = {
  display: "flex",
  flexWrap: "wrap",
  gap: "var(--space-2)",
  marginBottom: "var(--space-4)",
};
const scheduleRowContent = {
  display: "grid",
  minWidth: 0,
  gap: "var(--space-2)",
  textAlign: "left",
};
const scheduleMetadata = {
  display: "flex",
  flexWrap: "wrap",
  columnGap: "var(--space-4)",
  rowGap: "var(--space-1)",
};
const disclosureMarker = {
  flex: "0 0 auto",
  marginInlineStart: "var(--space-3)",
};
const boundedText = { minWidth: 0, overflowWrap: "anywhere" };
const artifactList = {
  listStyle: "none",
  margin: 0,
  padding: 0,
  display: "grid",
  gap: "var(--space-2)",
};
const artifactRow = { minWidth: 0 };
const artifactLink = {
  display: "grid",
  gridTemplateColumns: "auto minmax(0, 1fr)",
  alignItems: "start",
  minWidth: 0,
  gap: "var(--space-3)",
  paddingBlock: "var(--space-2)",
};
const artifactContent = { display: "grid", minWidth: 0, gap: "var(--space-2)" };
const artifactMetadata = {
  display: "flex",
  flexWrap: "wrap",
  columnGap: "var(--space-4)",
  rowGap: "var(--space-1)",
};
