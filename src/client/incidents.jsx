import { useEffect, useState } from "react";

import { defaultFetch } from "../shared/fetcher.ts";
import {
  Button,
  EmptyState,
  ErrorState,
  LoadingState,
  Panel,
  StatusPill,
} from "./design-system.jsx";
import { Timestamp } from "./presentation.jsx";

export async function loadIncidents(request = defaultFetch) {
  const body = await getJson("/api/v1/incidents", request);
  if (!Array.isArray(body?.data?.incidents) || !body.data.incidents.every(isSummary))
    throw new Error("Incident data is invalid.");
  return body.data.incidents;
}

export async function loadIncidentArtifacts(incidentId, request = defaultFetch) {
  const path = `/api/v1/incidents/${encodeURIComponent(incidentId)}`;
  const [detail, evidence, takedown] = await Promise.all([
    getJson(path, request),
    getJson(`${path}/evidence`, request),
    getJson(`${path}/takedown`, request),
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
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.status !== "ok" || !isIncident(body?.data?.incident))
    throw new Error(body?.error?.message ?? "The incident update could not be saved.");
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
    void loadIncidents(request).then(
      (incidents) => {
        if (active) setState({ status: "ready", incidents, selected: null, error: "", notice: "" });
      },
      (error) => {
        if (active)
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
    if (state.selected === null) return;
    try {
      await updateIncident(state.selected.incident.incidentId, update, request);
      const selected = await loadIncidentArtifacts(state.selected.incident.incidentId, request);
      setState((current) => ({
        ...current,
        selected,
        notice: "Incident update saved.",
        error: "",
      }));
    } catch (error) {
      setState((current) => ({ ...current, error: message(error), notice: "" }));
    }
  }
  if (state.status === "loading") {
    return (
      <section aria-labelledby="incidents-heading" data-screen="incidents">
        <h1 id="incidents-heading">Spoof incidents</h1>
        <LoadingState label="Loading spoof incidents" />
      </section>
    );
  }
  if (state.status === "error") {
    return (
      <section aria-labelledby="incidents-heading" data-screen="incidents">
        <h1 id="incidents-heading">Spoof incidents</h1>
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
        if (state.selected === null) return;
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
          setState((current) => ({ ...current, notice: "Artifact download started.", error: "" }));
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
    <section aria-labelledby="incidents-heading" data-screen="incidents">
      <h1 id="incidents-heading">Spoof incidents</h1>
      <p>
        Related aggregate observations are clustered by source address, network and a bounded time
        window.
      </p>
      {error !== "" ? <p role="alert">{error}</p> : null}
      {notice !== "" ? <p role="status">{notice}</p> : null}
      <Panel aria-label="Incident queue">
        <h2>Incident queue</h2>
        {incidents.length === 0 ? (
          <EmptyState title="No spoof incidents have been populated">
            Related aggregate observations will appear here when the incident queue has evidence to
            review.
          </EmptyState>
        ) : (
          <table aria-label="Populated spoof incidents">
            <thead>
              <tr>
                <th scope="col">Source</th>
                <th scope="col">Status</th>
                <th scope="col">Volume</th>
                <th scope="col">Last observed</th>
                <th scope="col">Review</th>
              </tr>
            </thead>
            <tbody>
              {incidents.map((incident) => (
                <tr key={incident.incidentId} data-incident-row>
                  <td>
                    <code>{incident.sourceIp}</code>
                    <br />
                    {incident.sourceNetwork}
                  </td>
                  <td>
                    <StatusPill tone={incident.status === "resolved" ? "success" : "warning"}>
                      {incident.status}
                    </StatusPill>
                  </td>
                  <td>{incident.totalVolume.toLocaleString()}</td>
                  <td>
                    <Timestamp value={incident.lastObservedAt} />
                  </td>
                  <td>
                    <Button onClick={() => void onSelect(incident.incidentId)}>
                      Review incident
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Panel>
      {status === "loading-detail" ? <p role="status">Loading incident evidence…</p> : null}
      {selected !== null ? (
        <IncidentDetail {...selected} onDownload={onDownload} onSave={onSave} />
      ) : null}
    </section>
  );
}

function IncidentDetail({ incident, pack, letter, onDownload, onSave }) {
  const [status, setStatus] = useState(incident.status);
  return (
    <section aria-label="Incident detail" data-incident-detail>
      <h2>Incident {incident.incidentId}</h2>
      <p>
        Status: <strong>{incident.status}</strong>. Opened <Timestamp value={incident.openedAt} />
        {"; last observed "}
        <Timestamp value={incident.lastObservedAt} />.
      </p>
      <h3>Timeline</h3>
      <ol>
        {incident.timeline.map((entry) => (
          <li key={entry.eventId}>
            <Timestamp value={entry.occurredAt} />: {entry.detail}
          </li>
        ))}
      </ol>
      <Panel
        as="form"
        aria-label="Update incident"
        onSubmit={(event) => {
          event.preventDefault();
          const data = new FormData(event.currentTarget);
          const note = String(data.get("note") ?? "").trim();
          const resolution = String(data.get("resolution") ?? "").trim();
          void onSave({
            status,
            ...(note === "" ? {} : { note }),
            ...(resolution === "" ? {} : { resolution }),
          });
        }}
      >
        <h3>Operator update</h3>
        <label>
          Status
          <select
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
        <label>
          Note
          <textarea name="note" maxLength={4000} />
        </label>
        <label>
          Resolution
          <textarea name="resolution" maxLength={4000} />
        </label>
        <Button type="submit">Save incident update</Button>
      </Panel>
      <section aria-label="Abuse evidence pack">
        <h3>Abuse evidence pack</h3>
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
        <Button onClick={() => onDownload("evidence")}>Download evidence pack</Button>
      </section>
      <section aria-label="Takedown letter">
        <h3>Takedown letter</h3>
        <p>
          {letter.abuseContact === null
            ? "RDAP abuse contact unavailable."
            : `RDAP abuse contact resolved with the ${letter.abuseContact.role} entity role.`}
        </p>
        <p>
          <strong>Review only.</strong> This platform has not sent or submitted this letter.
        </p>
        <Button onClick={() => onDownload("takedown")}>Download takedown letter</Button>
      </section>
    </section>
  );
}

async function getJson(path, request) {
  const response = await request(path, { headers: { accept: "application/json" } });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.status !== "ok")
    throw new Error(body?.error?.message ?? "Incident data is unavailable.");
  return body;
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
