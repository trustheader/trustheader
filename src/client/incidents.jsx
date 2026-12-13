import { Button, StatusWord } from "@m7kni/ui";
import { useEffect, useRef, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import { Timestamp } from "./presentation.jsx";
import { ErrorState, RouteLoadingState } from "./shell-primitives.jsx";
import { readJsonResponse } from "./surface-shared.jsx";

export async function loadIncidents(request = defaultFetch, signal = undefined) {
  const body = await getJson("/api/v1/incidents", request, signal);
  if (!Array.isArray(body?.data?.incidents) || !body.data.incidents.every(isSummary))
    throw new Error("Incident data is invalid.");
  return body.data.incidents;
}

export async function loadIncidentArtifacts(
  incidentId,
  request = defaultFetch,
  signal = undefined,
) {
  const path = `/api/v1/incidents/${encodeURIComponent(incidentId)}`;
  const [detail, evidence, takedown] = await Promise.all([
    getJson(path, request, signal),
    getJson(`${path}/evidence`, request, signal),
    getJson(`${path}/takedown`, request, signal),
  ]);
  if (
    !isIncident(detail?.data?.incident) ||
    !isPack(evidence?.data?.pack) ||
    !isLetter(takedown?.data?.letter)
  )
    throw new Error("Incident artifacts are invalid.");
  return { incident: detail.data.incident, pack: evidence.data.pack, letter: takedown.data.letter };
}

export async function updateIncident(incidentId, update, request = defaultFetch) {
  const response = await request(`/api/v1/incidents/${encodeURIComponent(incidentId)}`, {
    method: "PATCH",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify(update),
  });
  const body = await readJsonResponse(response, {
    fallbackError: "The incident update could not be saved.",
  });
  if (!isIncident(body?.data?.incident)) throw new Error("The incident update could not be saved.");
  return body.data.incident;
}

export async function actOnIncident(incidentId, action, request = defaultFetch) {
  if (!["acknowledge", "resolve"].includes(action)) throw new Error("Invalid incident action.");
  const path =
    action === "acknowledge"
      ? `/api/v1/incidents/${encodeURIComponent(incidentId)}/acknowledge`
      : `/api/v1/incidents/${encodeURIComponent(incidentId)}/resolve`;
  const response = await request(path, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  const body = await readJsonResponse(response, {
    fallbackError: "The incident action could not be saved.",
  });
  if (!isIncident(body?.data?.incident)) throw new Error("The incident action could not be saved.");
  return body.data.incident;
}

export function downloadIncidentArtifact(value, filename, environment = globalThis) {
  if (
    typeof environment.Blob !== "function" ||
    environment.URL?.createObjectURL === undefined ||
    environment.document?.createElement === undefined
  )
    throw new Error("The incident artifact download is unavailable in this browser.");
  const url = environment.URL.createObjectURL(
    new environment.Blob([typeof value === "string" ? value : JSON.stringify(value, null, 2)], {
      type: typeof value === "string" ? "text/plain;charset=utf-8" : "application/json",
    }),
  );
  try {
    const link = environment.document.createElement("a");
    link.href = url;
    link.download = filename;
    link.click();
  } finally {
    environment.URL.revokeObjectURL(url);
  }
}

export default function IncidentsPage({ request = defaultFetch }) {
  const [reloadToken, setReloadToken] = useState(0);
  const [state, setState] = useState({
    status: "loading",
    incidents: [],
    selected: null,
    error: "",
    notice: "",
  });
  useEffect(() => {
    let active = true;
    const controller = new globalThis.AbortController();
    void loadIncidents(request, controller.signal).then(
      (incidents) => {
        if (active) setState({ status: "ready", incidents, selected: null, error: "", notice: "" });
      },
      (error) => {
        if (active && error?.name !== "AbortError")
          setState({
            status: "error",
            incidents: [],
            selected: null,
            error: message(error),
            notice: "",
          });
      },
    );
    return () => {
      active = false;
      controller.abort();
    };
  }, [request, reloadToken]);
  async function select(incidentId) {
    setState((current) => ({
      ...current,
      status: "loading-detail",
      selected: null,
      error: "",
      notice: "",
    }));
    try {
      const selected = await loadIncidentArtifacts(incidentId, request);
      setState((current) => ({ ...current, status: "ready", selected }));
    } catch (error) {
      setState((current) => ({ ...current, status: "ready", error: message(error) }));
    }
  }
  async function save(update) {
    if (state.selected === null || state.status === "saving") return;
    setState((current) => ({ ...current, status: "saving", error: "", notice: "" }));
    try {
      const incidentId = state.selected.incident.incidentId;
      const savedIncident =
        typeof update === "string"
          ? await actOnIncident(incidentId, update, request)
          : await updateIncident(incidentId, update, request);
      // A refresh failure must not turn a committed action into a failed save.
      setState((current) => ({
        ...current,
        // Artifacts fetched before this commit are no longer safe to export.
        selected: { incident: savedIncident, pack: null, letter: null },
        incidents: current.incidents.map((incident) =>
          incident.incidentId === incidentId ? savedIncident : incident,
        ),
        notice: "Incident update saved.",
      }));
      try {
        const selected = await loadIncidentArtifacts(incidentId, request);
        const incidents = await loadIncidents(request);
        setState((current) => ({ ...current, status: "ready", selected, incidents, error: "" }));
        return true;
      } catch (error) {
        setState((current) => ({
          ...current,
          status: "ready",
          error: `Saved, but refreshed evidence could not load: ${message(error)}`,
        }));
        return true;
      }
    } catch (error) {
      setState((current) => ({ ...current, status: "ready", error: message(error), notice: "" }));
      return false;
    }
  }
  if (state.status === "loading") {
    return (
      <section
        aria-labelledby="incidents-heading"
        data-screen="incidents"
        data-v2-list="incidents"
        className="grid min-w-0 gap-6 text-sm text-ink"
      >
        <h1 id="incidents-heading" className="text-base font-semibold">
          Spoof incidents
        </h1>
        <RouteLoadingState label="Loading spoof incidents" />
      </section>
    );
  }
  if (state.status === "error") {
    return (
      <section
        aria-labelledby="incidents-heading"
        data-screen="incidents"
        data-v2-list="incidents"
        className="grid min-w-0 gap-6 text-sm text-ink"
      >
        <h1 id="incidents-heading" className="text-base font-semibold">
          Spoof incidents
        </h1>
        <ErrorState
          title="Spoof incidents could not load"
          action={
            <Button
              onClick={() => {
                setState((current) => ({ ...current, status: "loading", error: "" }));
                setReloadToken((current) => current + 1);
              }}
            >
              Try again
            </Button>
          }
        >
          {state.error}
        </ErrorState>
      </section>
    );
  }
  return (
    <IncidentsView
      {...state}
      onSelect={select}
      onSave={save}
      onDownload={(kind) => {
        if (
          state.status === "saving" ||
          state.selected?.pack == null ||
          state.selected?.letter == null
        )
          return;
        try {
          if (kind === "evidence")
            downloadIncidentArtifact(
              state.selected.pack,
              `spoof-incident-${state.selected.incident.incidentId}-evidence.json`,
            );
          else
            downloadIncidentArtifact(
              state.selected.letter.body,
              `spoof-incident-${state.selected.incident.incidentId}-takedown.txt`,
            );
          setState((current) => ({
            ...current,
            notice: "Artifact download started. Nothing was sent.",
          }));
        } catch (error) {
          setState((current) => ({ ...current, error: message(error), notice: "" }));
        }
      }}
    />
  );
}

export function IncidentsView({
  incidents,
  selected = null,
  status = "ready",
  error = "",
  notice = "",
  onSelect = () => undefined,
  onSave = () => undefined,
  onDownload = () => undefined,
}) {
  return (
    <section
      aria-labelledby="incidents-heading"
      data-screen="incidents"
      data-v2-list="incidents"
      className="grid min-w-0 gap-6 text-sm text-ink"
    >
      <h1 id="incidents-heading" className="text-base font-semibold">
        Spoof incidents
      </h1>
      <p>
        Related aggregate observations are clustered by source address, network and a bounded time
        window.
      </p>
      {error !== "" ? <p role="alert">{error}</p> : null}
      {notice !== "" ? <p role="status">{notice}</p> : null}
      <section
        aria-label="Incident queue"
        className="grid min-w-0 gap-3 border-y border-border py-4"
      >
        <h2 className="text-sm font-semibold">Incident queue</h2>
        {incidents.length === 0 ? (
          <section data-incident-empty="true" className="grid gap-2 py-4">
            <h3 className="text-sm font-semibold">No spoof incidents have been populated</h3>
            <p className="text-ink-soft">
              Related aggregate observations will appear here when the incident queue has evidence
              to review.
            </p>
          </section>
        ) : (
          <div
            role="region"
            aria-label="Scrollable incident queue"
            tabIndex={0}
            className="w-full max-w-full min-w-0 overflow-x-auto bg-surface focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
          >
            <table
              aria-label="Populated spoof incidents"
              className="w-full min-w-[36rem] border-collapse text-xs text-ink"
            >
              <caption className="sr-only">
                Spoof incident source, status, volume and last observation
              </caption>
              <thead>
                <tr>
                  {["Source", "Status", "Volume", "Last observed"].map((label) => (
                    <th
                      scope="col"
                      key={label}
                      className="px-3 py-2 text-left font-medium text-ink-muted"
                    >
                      {label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {incidents.map((incident) => (
                  <tr
                    key={incident.incidentId}
                    data-incident-row
                    className="relative border-t border-border hover:bg-hover focus-within:bg-hover"
                  >
                    <th scope="row" className="px-3 py-3 text-left font-medium text-ink">
                      <button
                        type="button"
                        disabled={status === "saving" || status === "loading-detail"}
                        aria-label={`Open incident for ${incident.sourceIp}`}
                        aria-expanded={selected?.incident.incidentId === incident.incidentId}
                        aria-controls={
                          selected?.incident.incidentId === incident.incidentId
                            ? "incident-detail"
                            : undefined
                        }
                        className="cursor-pointer border-0 bg-transparent p-0 text-left font-mono text-ink underline decoration-transparent underline-offset-4 after:absolute after:inset-0 after:content-[''] hover:decoration-current focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
                        onClick={() => void onSelect(incident.incidentId)}
                      >
                        {incident.sourceIp}
                      </button>
                      <p className="mt-1 font-mono text-xs text-ink-muted">
                        {incident.sourceNetwork}
                      </p>
                      <SourceEntityAnnotation incident={incident} />
                    </th>
                    <td className="px-3 py-3">
                      {incident.status === "resolved" ||
                      ["open", "investigating", "mitigated"].includes(incident.status) ? (
                        <StatusWord
                          status={incident.status === "resolved" ? "ok" : "warn"}
                          note={incident.status}
                        />
                      ) : (
                        <span className="text-ink-muted">{incident.status}</span>
                      )}
                    </td>
                    <td className="px-3 py-3 font-mono tabular-nums">
                      {incident.totalVolume.toLocaleString()}
                    </td>
                    <td className="px-3 py-3">
                      <Timestamp
                        value={incident.lastObservedAt}
                        className="font-mono text-xs text-ink-muted"
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      {status === "loading-detail" ? <p role="status">Loading incident evidence…</p> : null}
      {selected !== null ? (
        <IncidentDetail
          key={selected.incident.incidentId}
          {...selected}
          onDownload={onDownload}
          onSave={onSave}
          saving={status === "saving"}
        />
      ) : null}
    </section>
  );
}

function SourceEntityAnnotation({ incident }) {
  const entity = incident.sourceEntity;
  if (entity == null) return null;
  return (
    <p className="mt-1 text-xs text-ink-muted" data-incident-attribution>
      {entity.name}: {entity.decision}.
      {["authorized", "forwarder"].includes(entity.decision)
        ? " Known source — review authentication failures, not evidence of spoofing by themselves."
        : " Attribution alone does not authorize this source."}
    </p>
  );
}

function IncidentDetail({ incident, pack, letter, onDownload, onSave, saving }) {
  const [status, setStatus] = useState(incident.status);
  const [note, setNote] = useState("");
  const [resolution, setResolution] = useState("");
  const detailRef = useRef(null);
  useEffect(() => {
    setStatus(incident.status);
  }, [incident.status]);
  useEffect(() => {
    detailRef.current?.focus();
  }, []);
  return (
    <section
      id="incident-detail"
      aria-labelledby="incident-detail-heading"
      data-incident-detail
      tabIndex={-1}
      ref={detailRef}
      className="grid min-w-0 gap-5 border-t border-border pt-5 focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
    >
      <h2 id="incident-detail-heading" className="font-mono text-sm font-semibold wrap-anywhere">
        Incident {incident.incidentId}
      </h2>
      <p>
        Status: <strong>{incident.status}</strong>. Opened <Timestamp value={incident.openedAt} />
        {"; last observed "}
        <Timestamp value={incident.lastObservedAt} />.
      </p>
      <SourceEntityAnnotation incident={incident} />
      <div className="flex flex-wrap gap-3" role="group" aria-label="Incident actions">
        <Button
          size="sm"
          disabled={saving || incident.status !== "open"}
          onClick={() => void onSave("acknowledge")}
        >
          Acknowledge incident
        </Button>
        <Button
          size="sm"
          disabled={saving || incident.status === "resolved"}
          onClick={() => void onSave("resolve")}
        >
          Resolve incident
        </Button>
      </div>
      <h3 className="text-sm font-semibold">Timeline</h3>
      <ol className="grid gap-4 border-l border-border pl-4">
        {incident.timeline.map((entry) => (
          <li key={entry.eventId} className="grid gap-1">
            <Timestamp value={entry.occurredAt} className="font-mono text-xs text-ink-muted" />
            <span>{entry.detail}</span>
          </li>
        ))}
      </ol>
      <form
        className="grid gap-4 border-y border-border bg-surface p-4 sm:p-6"
        aria-label="Update incident"
        onSubmit={async (event) => {
          event.preventDefault();
          const trimmedNote = note.trim();
          const trimmedResolution = resolution.trim();
          const saved = await onSave({
            status,
            ...(trimmedNote === "" ? {} : { note: trimmedNote }),
            ...(trimmedResolution === "" ? {} : { resolution: trimmedResolution }),
          });
          if (saved !== false) {
            setNote("");
            setResolution("");
          }
        }}
      >
        <h3 className="text-sm font-semibold">Operator update</h3>
        <label className="grid gap-1 text-xs text-ink-muted">
          Status
          <select
            className="h-7 min-h-0 w-full rounded-md border border-border bg-canvas px-2 py-0 text-xs text-ink focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
            disabled={saving}
            name="status"
            value={status}
            onChange={(event) => setStatus(event.currentTarget.value)}
          >
            <option value="open">Open</option>
            <option value="investigating">Investigating</option>
            <option value="mitigated">Mitigated</option>
            <option value="resolved">Resolved</option>
          </select>
        </label>
        <label className="grid gap-1 text-xs text-ink-muted">
          Note
          <textarea
            className={incidentTextarea}
            disabled={saving}
            maxLength={4000}
            name="note"
            onChange={(event) => setNote(event.currentTarget.value)}
            value={note}
          />
        </label>
        <label className="grid gap-1 text-xs text-ink-muted">
          Resolution
          <textarea
            className={incidentTextarea}
            disabled={saving}
            maxLength={4000}
            name="resolution"
            onChange={(event) => setResolution(event.currentTarget.value)}
            value={resolution}
          />
        </label>
        <Button size="sm" type="submit" disabled={saving}>
          {saving ? "Saving incident update…" : "Save incident update"}
        </Button>
      </form>
      <section aria-label="Abuse evidence pack" className="grid gap-3 border-t border-border pt-4">
        <h3 className="text-sm font-semibold">Abuse evidence pack</h3>
        {pack == null ? (
          <p>
            Fresh evidence unavailable. Reopen the incident to reload artifacts before exporting.
          </p>
        ) : (
          <>
            <p>
              {pack.totalVolume.toLocaleString()} messages across{" "}
              {pack.observedSources.length.toLocaleString()} observed sources.
            </p>
            <p>
              Verdict quality:{" "}
              {pack.verdicts.map((item) => `${item.verdict} (${item.quality})`).join(", ")}.
            </p>
            <p>
              Report provenance: {pack.provenance.length.toLocaleString()} aggregate report
              observations.
            </p>
            <p>{pack.privacy}</p>
          </>
        )}
        <Button
          size="sm"
          disabled={saving || pack == null || letter == null}
          onClick={() => onDownload("evidence")}
        >
          Download evidence pack
        </Button>
      </section>
      <section aria-label="Takedown letter" className="grid gap-3 border-t border-border pt-4">
        <h3 className="text-sm font-semibold">Takedown letter</h3>
        <p>
          {letter == null
            ? "Fresh letter unavailable. Reopen the incident to reload artifacts before exporting."
            : letter.abuseContact === null
              ? "RDAP abuse contact unavailable."
              : `RDAP abuse contact resolved with the ${letter.abuseContact.role} entity role.`}
        </p>
        <p>
          <strong>Review only.</strong> This platform has not sent or submitted this letter.
        </p>
        <Button
          size="sm"
          disabled={saving || pack == null || letter == null}
          onClick={() => onDownload("takedown")}
        >
          Download takedown letter
        </Button>
      </section>
    </section>
  );
}

const incidentTextarea =
  "min-h-24 w-full min-w-0 rounded-md border border-border bg-canvas px-2 py-2 text-sm text-ink focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2";

async function getJson(path, request, signal = undefined) {
  const response = await request(path, {
    headers: { accept: "application/json" },
    ...(signal === undefined ? {} : { signal }),
  });
  return readJsonResponse(response, { fallbackError: "Incident data is unavailable." });
}
function isSummary(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof value.incidentId === "string" &&
    typeof value.sourceIp === "string" &&
    typeof value.sourceNetwork === "string" &&
    typeof value.status === "string" &&
    typeof value.openedAt === "string" &&
    typeof value.lastObservedAt === "string" &&
    Number.isSafeInteger(value.totalVolume) &&
    Number.isSafeInteger(value.observationCount)
  );
}
function isIncident(value) {
  return isSummary(value) && Array.isArray(value.evidence) && Array.isArray(value.timeline);
}
function isPack(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    value.kind === "spoof-abuse-evidence-pack" &&
    Number.isSafeInteger(value.totalVolume) &&
    Array.isArray(value.observedSources) &&
    Array.isArray(value.verdicts) &&
    Array.isArray(value.provenance) &&
    typeof value.privacy === "string"
  );
}
function isLetter(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    value.kind === "spoof-takedown-letter" &&
    value.reviewOnly === true &&
    value.sent === false &&
    typeof value.body === "string"
  );
}
function message(error) {
  return error instanceof Error ? error.message : "Incident data is unavailable.";
}
