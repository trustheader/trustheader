import {
  ArrowClockwiseIcon,
  DownloadSimpleIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  TrashIcon,
} from "@phosphor-icons/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertDialog, closeAlertDialog } from "./alert-dialog.jsx";

import { defaultFetch } from "../shared/fetcher.ts";
import {
  FieldError,
  formApiError,
  FormError,
  FormValidationError,
  useFormValidation,
  validationControlClass,
} from "./form-validation.jsx";
import { formatOperatorTimestamp } from "./presentation.jsx";
import {
  Button,
  Surface,
  EmptySurface,
  ErrorState,
  RouteLoadingState,
} from "./shell-primitives.jsx";
import { fetchJson, requestData, useLoad } from "./surface-shared.jsx";

function Guidance({ id, summary, children }) {
  return (
    <details className="border-y border-border bg-surface px-6 py-3" id={id}>
      <summary
        aria-controls={`${id}-content`}
        className="cursor-pointer text-sm font-medium text-ink"
      >
        {summary}
      </summary>
      <div className="mt-3 grid gap-2 text-sm text-ink-soft" id={`${id}-content`}>
        {children}
      </div>
    </details>
  );
}

export function ScheduledExportsGuidance() {
  return (
    <Guidance id="scheduled-exports-guidance" summary="What this page can do">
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
    </Guidance>
  );
}

const MAX_CLIENT_PAGES = 1_000;

export default function ScheduledExportsPage({ request = defaultFetch }) {
  const list = useLoad(useCallback((signal) => loadScheduledExports(request, signal), [request]));
  const emailChannels = useLoad(
    useCallback((signal) => loadEmailDeliveryChannels(request, signal), [request]),
  );
  // Kept while the list is read again, so a new schedule that sorts first does not take its place.
  const [chosenScheduleId, setChosenScheduleId] = useState(null);
  const [actionState, setActionState] = useState({
    busy: false,
    error: "",
    notice: "",
  });
  const focusAfterRemoval = useRef(false);
  const removalResultRef = useRef(null);
  useEffect(() => {
    if (!focusAfterRemoval.current || actionState.busy || list.status === "loading") return;
    focusAfterRemoval.current = false;
    removalResultRef.current?.focus();
  }, [actionState.busy, list.status]);
  const schedules = list.data ?? [];
  const selected =
    schedules.find((schedule) => schedule.scheduleId === chosenScheduleId) ?? schedules[0];
  // Nothing is selected while the list is read, so reading it again reads the downloads again too.
  const selectedScheduleId = selected?.scheduleId ?? null;
  useEffect(() => {
    if (selectedScheduleId !== null) setChosenScheduleId(selectedScheduleId);
  }, [selectedScheduleId]);
  const detail = useLoad(
    useMemo(
      () =>
        selectedScheduleId === null
          ? null
          : (signal) => loadScheduledExport(selectedScheduleId, request, signal),
      [request, selectedScheduleId],
    ),
  );

  async function runAction(action, successMessage, onError = undefined) {
    setActionState({ busy: true, error: "", notice: "" });
    try {
      await action();
      setActionState({ busy: false, error: "", notice: successMessage });
      list.retry();
      return true;
    } catch (error) {
      setActionState({
        busy: false,
        error: onError
          ? ""
          : error instanceof Error
            ? error.message
            : "The schedule could not be changed.",
        notice: "",
      });
      onError?.(error);
      return false;
    }
  }

  if (list.status === "loading") {
    return (
      <div data-screen="scheduled-exports">
        <RouteLoadingState label="Loading scheduled exports" />
      </div>
    );
  }
  if (list.status === "error") {
    return (
      <div data-screen="scheduled-exports">
        <ErrorState
          title="Scheduled exports could not load"
          action={
            <Button onClick={list.retry} ref={removalResultRef}>
              Try again
            </Button>
          }
        >
          {list.detail}
        </ErrorState>
      </div>
    );
  }

  return (
    <div
      className="grid min-w-0 gap-6 text-ink"
      data-screen="scheduled-exports"
      data-v2-list="scheduled-exports"
    >
      <header className="flex flex-wrap items-start justify-between gap-4 border-b border-border pb-5">
        <div>
          <h1>Scheduled exports</h1>
          <p>
            Durable technical reports, formatted HTML stakeholder summaries, CSV, and JSON for one
            domain or all monitored domains.
          </p>
        </div>
        <Button
          intent="secondary"
          onClick={() => {
            list.retry();
            emailChannels.retry();
          }}
        >
          <ArrowClockwiseIcon aria-hidden="true" size={16} />
          Refresh
        </Button>
      </header>

      <ScheduledExportsGuidance />

      {actionState.error ? (
        <p ref={removalResultRef} role="alert" tabIndex={-1}>
          {actionState.error}
        </p>
      ) : null}
      {actionState.notice ? (
        <p ref={removalResultRef} role="status" tabIndex={-1}>
          {actionState.notice}
        </p>
      ) : null}

      <ScheduleCreationForm
        disabled={actionState.busy}
        emailChannels={emailChannels}
        onCreate={(input, onError) =>
          runAction(
            async () => {
              const data = await scheduledExportApiRequest(
                "/api/v1/scheduled-exports",
                { method: "POST", body: input },
                request,
              );
              if (
                !isSchedule(data?.schedule) ||
                data.schedule.emailChannelId !== input.emailChannelId ||
                (data.schedule.outputFormat ?? "all") !== (input.outputFormat ?? "all")
              ) {
                throw new Error(
                  "The schedule could not be confirmed. Refresh before trying again.",
                );
              }
            },
            "Scheduled export created.",
            onError,
          )
        }
      />

      {schedules.length === 0 ? (
        <EmptySurface title="No scheduled exports">
          Use the form above to create the first schedule. Completed reports will appear here.
        </EmptySurface>
      ) : (
        <div className="grid min-w-0 items-start gap-6 xl:grid-cols-[minmax(18rem,0.8fr)_minmax(0,1.2fr)]">
          <div
            aria-label="Scrollable scheduled exports table"
            className="w-full max-w-full overflow-x-auto"
            role="region"
            tabIndex={0}
          >
            <table className="w-full min-w-[42rem] border-collapse text-sm text-ink-soft">
              <caption className="sr-only">Scheduled exports</caption>
              <thead className="text-left [&_th]:text-xs [&_th]:font-medium [&_th]:tracking-label [&_th]:text-ink-muted [&_th]:uppercase">
                <tr className="border-b border-border">
                  <th className="px-5 py-3.5" scope="col">
                    Scope
                  </th>
                  <th className="px-5 py-3.5" scope="col">
                    Cadence
                  </th>
                  <th className="px-5 py-3.5" scope="col">
                    Status
                  </th>
                </tr>
              </thead>
              <tbody>
                {schedules.map((schedule) => (
                  <tr
                    className="border-b border-border last:border-0 hover:bg-hover"
                    data-schedule-row=""
                    key={schedule.scheduleId}
                  >
                    <th className="px-5 py-3.5 text-left font-semibold text-ink" scope="row">
                      <button
                        aria-pressed={schedule.scheduleId === selectedScheduleId}
                        className="border-0 bg-transparent p-0 text-left font-semibold text-ink underline-offset-2 hover:underline focus-visible:outline-3 focus-visible:outline-ring"
                        type="button"
                        onClick={() => setChosenScheduleId(schedule.scheduleId)}
                      >
                        {scopeLabel(schedule.scope)}
                      </button>
                    </th>
                    <td className="px-5 py-3.5">{cadenceLabel(schedule.cadence)}</td>
                    <td className="px-5 py-3.5">{schedule.enabled ? "Enabled" : "Paused"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="grid min-w-0 gap-6 text-sm text-ink">
            {selected === undefined ? null : (
              <SelectedScheduleActions
                key={selected.scheduleId}
                schedule={selected}
                busy={actionState.busy}
                emailChannels={emailChannels}
                onUpdateEmailChannel={(emailChannelId) =>
                  runAction(async () => {
                    const data = await scheduledExportApiRequest(
                      `/api/v1/scheduled-exports/${encodeURIComponent(selected.scheduleId)}`,
                      { method: "PATCH", body: { emailChannelId } },
                      request,
                    );
                    if (
                      !isSchedule(data?.schedule) ||
                      data.schedule.scheduleId !== selected.scheduleId ||
                      data.schedule.emailChannelId !== emailChannelId
                    ) {
                      throw new Error(
                        "The email delivery change could not be confirmed. Refresh before trying again.",
                      );
                    }
                  }, "Email delivery updated.")
                }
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
                onRemove={() => {
                  focusAfterRemoval.current = true;
                  return runAction(
                    () =>
                      scheduledExportApiRequest(
                        `/api/v1/scheduled-exports/${encodeURIComponent(selected.scheduleId)}`,
                        { method: "DELETE" },
                        request,
                      ),
                    "Scheduled export removed.",
                  );
                }}
              />
            )}

            <Surface data-section="downloads" aria-labelledby="scheduled-export-downloads-title">
              <h2 id="scheduled-export-downloads-title">Downloads</h2>
              <div aria-live="polite" aria-busy={detail.status === "loading"}>
                <ScheduledExportDownloadState
                  schedule={selected}
                  detailState={{
                    status: detail.status,
                    message: detail.detail,
                    detail: detail.data,
                  }}
                  onRetry={detail.retry}
                />
              </div>
            </Surface>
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
              aria-label={`Try again to load downloads for ${scopeLabel(schedule.scope)}`}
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
  emailChannels = undefined,
  onUpdateEmailChannel,
  onUpdateTime,
  onToggle,
  onRemove,
}) {
  const [emailChannelId, setEmailChannelId] = useState(schedule.emailChannelId ?? "");
  const emailChannelChanged = (emailChannelId || null) !== schedule.emailChannelId;
  const removalConsequenceId = "remove-schedule-consequence";
  const [removeDialogOpen, setRemoveDialogOpen] = useState(false);
  const closeRemoveDialog = () => setRemoveDialogOpen(false);

  return (
    <Surface
      data-section="selected-schedule"
      data-v2-editor="scheduled-export"
      aria-labelledby="selected-schedule-title"
    >
      <h2 id="selected-schedule-title">Selected schedule</h2>
      <p>
        <strong>{scopeLabel(schedule.scope)}</strong> · {cadenceLabel(schedule.cadence)}
      </p>
      <p>
        Format:{" "}
        {schedule.outputFormat === undefined
          ? "All formats"
          : artifactFormatLabel(schedule.outputFormat)}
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
      <form
        aria-label="Schedule email delivery"
        className="grid gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (!busy && emailChannelChanged) void onUpdateEmailChannel(emailChannelId || null);
        }}
      >
        <EmailDeliveryChannelField
          id="selected-schedule-email-channel"
          emailChannels={emailChannels}
          currentChannelId={schedule.emailChannelId}
          value={emailChannelId}
          onChange={(event) => setEmailChannelId(event.target.value)}
          disabled={busy}
        />
        <Button
          className="justify-self-start"
          type="submit"
          intent="secondary"
          disabled={busy || !emailChannelChanged}
        >
          Update email delivery
        </Button>
      </form>
      <div className="flex flex-wrap gap-2" role="group" aria-label="Schedule management">
        <Button intent="secondary" disabled={busy} onClick={() => void onToggle()}>
          {schedule.enabled ? (
            <PauseIcon aria-hidden="true" size={16} />
          ) : (
            <PlayIcon aria-hidden="true" size={16} />
          )}
          {schedule.enabled ? "Pause schedule" : "Resume schedule"}
        </Button>
        <Button
          intent="secondary"
          disabled={busy}
          aria-haspopup="dialog"
          aria-describedby={removalConsequenceId}
          id="remove-schedule-trigger"
          onClick={() => setRemoveDialogOpen(true)}
        >
          <TrashIcon aria-hidden="true" size={16} />
          Remove schedule
        </Button>
      </div>
      {removeDialogOpen ? (
        <AlertDialog
          busy={busy}
          critical
          describedBy="remove-schedule-dialog-consequence"
          labelledBy="remove-schedule-dialog-title"
          onClose={closeRemoveDialog}
          wrapFocus
        >
          <div className="p-4">
            <h3 className="text-md font-semibold text-ink" id="remove-schedule-dialog-title">
              Remove scheduled export?
            </h3>
            <p className="mt-2 text-sm text-ink-soft" id="remove-schedule-dialog-consequence">
              Removing this schedule stops its future reports. Completed download files will no
              longer be available from this schedule.
            </p>
            <div className="mt-4 flex flex-wrap gap-2">
              <Button
                aria-disabled={busy}
                data-dialog-initial-focus
                intent="secondary"
                onClick={(event) => {
                  if (!busy) closeAlertDialog(event, closeRemoveDialog);
                }}
                type="button"
              >
                Cancel
              </Button>
              <Button
                disabled={busy}
                intent="destructive"
                onClick={(event) => {
                  closeAlertDialog(event, closeRemoveDialog);
                  void onRemove();
                }}
                type="button"
              >
                Remove schedule
              </Button>
            </div>
          </div>
        </AlertDialog>
      ) : null}
    </Surface>
  );
}

function invalidScheduleField(field, message) {
  return new FormValidationError(message, { [field]: message });
}

export function buildScheduledExportInput(draft) {
  const interval = Number(draft.interval);
  if (!Number.isSafeInteger(interval) || interval < 1) {
    throw invalidScheduleField("interval", "Interval must be a whole number of at least 1.");
  }
  const maximum = draft.unit === "day" ? 31 : 12;
  if (interval > maximum)
    throw invalidScheduleField("interval", `Interval must not exceed ${maximum}.`);
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(draft.atUtc)) {
    throw invalidScheduleField("atUtc", "Choose a valid UTC time.");
  }
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(draft.anchorDate)) {
    throw invalidScheduleField("anchorAt", "Choose a valid first reporting date.");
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
    throw invalidScheduleField("anchorAt", "Choose a valid first reporting date.");
  }
  const scope =
    draft.scopeKind === "all-domains"
      ? { kind: "all-domains" }
      : {
          kind: "policy-domain",
          policyDomain: draft.policyDomain.trim().toLowerCase(),
        };
  if (scope.kind === "policy-domain" && !isPolicyDomain(scope.policyDomain)) {
    throw invalidScheduleField("scope", "Enter a valid monitored domain.");
  }
  const cadence = { unit: draft.unit, interval, atUtc: draft.atUtc };
  if (draft.unit === "week") cadence.weekday = Number(draft.weekday);
  if (draft.unit === "month") cadence.dayOfMonth = Number(draft.dayOfMonth);
  if (!isCadence(cadence))
    throw invalidScheduleField("cadence", "Choose a valid reporting cadence.");
  if (cadence.unit === "week" && parsedAnchor.getUTCDay() !== cadence.weekday) {
    throw invalidScheduleField(
      "anchorAt",
      `Choose a ${weekdayNames[cadence.weekday]} for the first reporting date.`,
    );
  }
  if (cadence.unit === "month" && parsedAnchor.getUTCDate() !== cadence.dayOfMonth) {
    throw invalidScheduleField("anchorAt", `Choose the ${ordinal(cadence.dayOfMonth)} of a month.`);
  }
  const outputFormat = draft.outputFormat ?? "all";
  if (outputFormat !== "all" && !exportFormats.includes(outputFormat)) {
    throw invalidScheduleField("outputFormat", "Choose an available format.");
  }
  return {
    scope,
    cadence,
    anchorAt,
    enabled: true,
    emailChannelId: draft.emailChannelId || null,
    ...(outputFormat === "all" ? {} : { outputFormat }),
  };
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
    throw formApiError(response.status, body, `The request failed with ${response.status}.`);
  }
  return body.data;
}

export function ScheduleCreationForm({ disabled = false, emailChannels = undefined, onCreate }) {
  const [expanded, setExpanded] = useState(false);
  const [scopeKind, setScopeKind] = useState("all-domains");
  const [unit, setUnit] = useState("week");
  const [anchorDate, setAnchorDate] = useState("");
  const validation = useFormValidation();

  function showError(error) {
    validation.showError(
      error,
      ["scope", "cadence", "interval", "atUtc", "anchorAt", "outputFormat"],
      "The schedule could not be created.",
    );
  }

  function submit(event) {
    event.preventDefault();
    if (disabled) return;
    validation.clear();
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
        outputFormat: String(values.get("outputFormat") ?? ""),
        emailChannelId: String(values.get("emailChannelId") ?? ""),
      });
      void Promise.resolve(onCreate(input, showError)).then((created) => {
        if (created) setExpanded(false);
      }, showError);
    } catch (cause) {
      showError(cause);
    }
  }

  if (!expanded) {
    return (
      <Button
        disabled={disabled}
        onClick={() => {
          setAnchorDate(defaultAnchorDate(unit));
          setExpanded(true);
        }}
      >
        <PlusIcon aria-hidden="true" size={16} />
        Create schedule
      </Button>
    );
  }

  return (
    <Surface
      as="form"
      ref={validation.formRef}
      onSubmit={submit}
      aria-labelledby="create-schedule-title"
    >
      <h2 id="create-schedule-title">Create schedule</h2>
      <fieldset className="my-4 grid min-w-0 gap-3 md:grid-cols-2" disabled={disabled}>
        <div className={scheduleFieldClass}>
          <label htmlFor="schedule-scope">Domain scope</label>
          <select
            id="schedule-scope"
            className={scheduleControlClass}
            value={scopeKind}
            {...(scopeKind === "all-domains" ? validation.fieldAttributes("scope") : {})}
            onChange={(event) => {
              validation.clearField("scope");
              setScopeKind(event.target.value);
            }}
          >
            <option value="all-domains">All monitored domains</option>
            <option value="policy-domain">One monitored domain</option>
          </select>
          {scopeKind === "all-domains" ? <FieldError {...validation.fieldError("scope")} /> : null}
        </div>
        {scopeKind === "policy-domain" ? (
          <div className={scheduleFieldClass}>
            <label htmlFor="schedule-domain">Monitored domain</label>
            <input
              {...validation.fieldAttributes("scope")}
              className={scheduleControlClass}
              id="schedule-domain"
              name="policyDomain"
              type="text"
              required
              autoComplete="off"
              placeholder="example.invalid"
              onChange={() => validation.clearField("scope")}
            />
            <FieldError {...validation.fieldError("scope")} />
          </div>
        ) : null}
        <div className={scheduleFieldClass}>
          <label htmlFor="schedule-format">Format</label>
          <select
            {...validation.fieldAttributes("outputFormat")}
            className={scheduleControlClass}
            id="schedule-format"
            name="outputFormat"
            defaultValue="all"
            onChange={() => validation.clearField("outputFormat")}
          >
            <option value="all">All formats</option>
            {exportFormats.map((kind) => (
              <option key={kind} value={kind}>
                {artifactFormatLabel(kind)}
              </option>
            ))}
          </select>
          <FieldError {...validation.fieldError("outputFormat")} />
        </div>
        <EmailDeliveryChannelField
          id="create-schedule-email-channel"
          emailChannels={emailChannels}
        />
        <div className={scheduleFieldClass}>
          <label htmlFor="schedule-cadence">Cadence</label>
          <select
            {...validation.fieldAttributes("cadence")}
            className={scheduleControlClass}
            id="schedule-cadence"
            value={unit}
            onChange={(event) => {
              validation.clearField("cadence");
              validation.clearField("anchorAt");
              validation.clearField("interval");
              setUnit(event.target.value);
            }}
          >
            <option value="day">Daily</option>
            <option value="week">Weekly</option>
            <option value="month">Monthly</option>
          </select>
          <FieldError {...validation.fieldError("cadence")} />
        </div>
        <div className={scheduleFieldClass}>
          <label htmlFor="schedule-interval">Every</label>
          <input
            {...validation.fieldAttributes("interval", "schedule-interval-unit")}
            className={scheduleControlClass}
            id="schedule-interval"
            name="interval"
            type="number"
            min="1"
            max={unit === "day" ? "31" : "12"}
            defaultValue="1"
            required
            onChange={() => validation.clearField("interval")}
          />
          <p id="schedule-interval-unit">{unit}s</p>
          <FieldError {...validation.fieldError("interval")} />
        </div>
        {unit === "week" ? (
          <label className={scheduleFieldClass}>
            Weekday
            <select
              className={scheduleControlClass}
              name="weekday"
              defaultValue="1"
              onChange={() => validation.clearField("anchorAt")}
            >
              {weekdayNames.map((name, index) => (
                <option key={name} value={index}>
                  {name}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        {unit === "month" ? (
          <label className={scheduleFieldClass}>
            Day of month
            <input
              className={scheduleControlClass}
              name="dayOfMonth"
              type="number"
              min="1"
              max="28"
              defaultValue="1"
              required
              onChange={() => validation.clearField("anchorAt")}
            />
          </label>
        ) : null}
        <div className={scheduleFieldClass}>
          <label htmlFor="schedule-time">UTC time</label>
          <input
            {...validation.fieldAttributes("atUtc")}
            className={scheduleControlClass}
            id="schedule-time"
            name="atUtc"
            type="time"
            defaultValue="07:00"
            required
            onChange={() => validation.clearField("atUtc")}
          />
          <FieldError {...validation.fieldError("atUtc")} />
        </div>
        <div className={scheduleFieldClass}>
          <label htmlFor="schedule-date">First reporting date</label>
          <input
            {...validation.fieldAttributes("anchorAt", "schedule-date-in-words")}
            className={scheduleControlClass}
            id="schedule-date"
            name="anchorDate"
            type="date"
            value={anchorDate}
            required
            onChange={(event) => {
              validation.clearField("anchorAt");
              setAnchorDate(event.target.value);
            }}
          />
          <p className="min-h-[1lh]" id="schedule-date-in-words">
            {dateInWords(anchorDate)}
          </p>
          <FieldError {...validation.fieldError("anchorAt")} />
        </div>
      </fieldset>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={disabled}>
          Create schedule
        </Button>
        <Button
          type="button"
          intent="secondary"
          disabled={disabled}
          onClick={() => {
            validation.clear();
            setExpanded(false);
          }}
        >
          Cancel
        </Button>
      </div>
      <FormError feedback={validation.feedback} announcement={validation.announcement} />
    </Surface>
  );
}

const scheduleFieldClass = "grid min-w-0 content-start gap-1 text-sm";
const scheduleControlClass = `min-w-0 w-full max-w-full rounded-sm border border-strong bg-raised px-3 py-2 text-ink focus-visible:outline-2 focus-visible:outline-ring ${validationControlClass}`;

function EmailDeliveryChannelField({
  id,
  emailChannels,
  currentChannelId = null,
  value = undefined,
  onChange = undefined,
  disabled = false,
}) {
  const channels = emailChannels?.data ?? [];
  const ready = emailChannels?.status === "ready";
  const currentNotListed = currentChannelId !== null && !channels.includes(currentChannelId);
  const help = !ready ? (
    emailChannels?.status === "error" ? (
      "Email delivery channels could not load. Use Refresh to try again."
    ) : (
      "Loading email delivery channels…"
    )
  ) : channels.length === 0 ? (
    <>
      No enabled email delivery channels. Add an email delivery channel in{" "}
      <a className="underline" href="/alerts?tab=channels">
        Delivery channels
      </a>
      .
    </>
  ) : null;

  return (
    <div className={scheduleFieldClass}>
      <label htmlFor={id}>Email delivery channel</label>
      <select
        aria-describedby={help === null ? undefined : `${id}-help`}
        className={scheduleControlClass}
        disabled={disabled}
        id={id}
        name="emailChannelId"
        onChange={onChange}
        value={value}
      >
        <option value="">No email delivery</option>
        {currentNotListed ? (
          <option disabled value={currentChannelId}>
            {currentChannelId}
            {ready ? " (unavailable)" : ""}
          </option>
        ) : null}
        {channels.map((channelId) => (
          <option key={channelId} value={channelId}>
            {channelId}
          </option>
        ))}
      </select>
      {help === null ? null : <p id={`${id}-help`}>{help}</p>}
    </div>
  );
}

async function loadEmailDeliveryChannels(request, signal) {
  const data = await requestData("/api/v1/alerts/channels", {
    request,
    signal,
    validate: (data) =>
      Array.isArray(data?.channels) &&
      data.channels.every(
        (channel) =>
          typeof channel?.channelId === "string" &&
          typeof channel.kind === "string" &&
          typeof channel.enabled === "boolean",
      ),
  });
  return data.channels
    .filter((channel) => channel.kind === "email" && channel.enabled)
    .map((channel) => channel.channelId);
}

// Expand the month in the date control's accessible description.
const scheduleDateFormat = new Intl.DateTimeFormat("en-GB", { dateStyle: "long", timeZone: "UTC" });

function dateInWords(value) {
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) ? `${scheduleDateFormat.format(date)} UTC` : "";
}

function defaultAnchorDate(unit) {
  const date = new Date(Date.now() + 86_400_000);
  if (unit === "week") date.setUTCDate(date.getUTCDate() + ((8 - date.getUTCDay()) % 7));
  if (unit === "month" && date.getUTCDate() !== 1) date.setUTCMonth(date.getUTCMonth() + 1, 1);
  return date.toISOString().slice(0, 10);
}

export async function loadScheduledExports(request = defaultFetch, signal = undefined) {
  const schedules = [];
  const seenCursors = new Set();
  let cursor = null;
  for (let page = 0; page < MAX_CLIENT_PAGES; page += 1) {
    const path = pagedPath("/api/v1/scheduled-exports", cursor);
    const body = await fetchJson(path, { request, signal });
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

export async function loadScheduledExport(scheduleId, request = defaultFetch, signal = undefined) {
  if (!isId(scheduleId)) throw new Error("A valid schedule is required.");
  const basePath = `/api/v1/scheduled-exports/${encodeURIComponent(scheduleId)}`;
  const seenCursors = new Set();
  const runs = [];
  const artifacts = [];
  let cursor = null;
  let schedule = null;
  for (let page = 0; page < MAX_CLIENT_PAGES; page += 1) {
    const body = await fetchJson(pagedPath(basePath, cursor), { request, signal });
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
    <ul className="m-0 grid list-none gap-2 p-0">
      {artifacts.map((artifact) => (
        <li className="min-w-0" key={artifact.artifactId} data-artifact-row="">
          <a
            href={`/api/v1/scheduled-exports/${encodeURIComponent(
              schedule.scheduleId,
            )}/artifacts/${encodeURIComponent(artifact.artifactId)}`}
            download={artifact.filename}
            className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-start gap-3 py-2"
            // Without this the accessible name is the concatenated run of every
            // field, because the fields are separated visually rather than by
            // any character a screen reader announces.
            aria-label={`Download ${artifact.filename}, ${artifactFormatLabel(artifact.kind)}, ${formatBytes(
              artifact.byteLength,
            )}, ${formatDate(artifact.createdAt)}`}
          >
            <DownloadSimpleIcon aria-hidden="true" size={15} />
            <span className="grid min-w-0 gap-2">
              <strong data-field="filename" className="min-w-0 wrap-anywhere">
                {artifact.filename}
              </strong>
              <small className="flex flex-wrap gap-x-4 gap-y-1">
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
    (value.emailChannelId === null || typeof value.emailChannelId === "string") &&
    (value.outputFormat === undefined || exportFormats.includes(value.outputFormat))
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
  const time = `at ${cadence.atUtc} UTC`;
  const weekday = weekdayNames[cadence.weekday];
  if (cadence.interval === 1) {
    if (cadence.unit === "day") return `Every day ${time}`;
    if (cadence.unit === "week") return `Every ${weekday} ${time}`;
    return `Every month on the ${ordinal(cadence.dayOfMonth)} ${time}`;
  }
  const when =
    cadence.unit === "week"
      ? ` on ${weekday}`
      : cadence.unit === "month"
        ? ` on the ${ordinal(cadence.dayOfMonth)}`
        : "";
  return `every ${cadence.interval} ${cadence.unit}s${when} ${time}`;
}

function ordinal(day) {
  if (day >= 11 && day <= 13) return `${day}th`;
  return `${day}${["th", "st", "nd", "rd"][day % 10] ?? "th"}`;
}

const exportFormats = ["stakeholder", "technical", "csv", "json"];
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
