import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  actOnIncident,
  downloadIncidentArtifact,
  IncidentsView,
  loadIncidentArtifacts,
  loadIncidents,
  updateIncident,
} from "../../src/client/incidents.jsx";

describe("incident client", () => {
  it("renders populated evidence provenance and the unsent review boundary", () => {
    const markup = renderToStaticMarkup(
      createElement(IncidentsView, { incidents: [summary], selected }),
    );
    expect(markup).toContain('data-screen="incidents"');
    expect(markup).toContain("Verdict quality");
    expect(markup).toContain("Report provenance");
    expect(markup).toContain("Review only");
    expect(markup).toContain("has not sent or submitted");
    expect(markup).toContain("Save incident update");
    expect(markup).toContain("Acknowledge incident");
    expect(markup).toContain("Resolve incident");
    expect(markup).toContain('aria-label="Open incident for 192.0.2.10"');
    expect(markup).toContain('aria-controls="incident-detail"');
    expect(markup).toContain('aria-labelledby="incident-detail-heading"');
    expect(markup).not.toContain("Review incident");
    expect(markup).toContain("<caption");
    expect(markup).not.toContain("data-wave24-stub");
  });
  it.each(["ready", "saving"])("blocks exports with unavailable artifacts while %s", (status) => {
    const markup = renderToStaticMarkup(
      createElement(IncidentsView, {
        incidents: [summary],
        selected: { ...selected, pack: null, letter: null },
        status,
      }),
    );
    expect(markup).toContain("Fresh evidence unavailable");
    expect(markup).toContain("Fresh letter unavailable");
    expect(markup).toMatch(/<button[^>]*disabled=""[^>]*>Download evidence pack<\/button>/);
    expect(markup).toMatch(/<button[^>]*disabled=""[^>]*>Download takedown letter<\/button>/);
  });
  it("blocks otherwise available exports during a save", () => {
    const markup = renderToStaticMarkup(
      createElement(IncidentsView, {
        incidents: [summary],
        selected,
        status: "saving",
      }),
    );
    expect(markup).toMatch(/<button[^>]*disabled=""[^>]*>Download evidence pack<\/button>/);
    expect(markup).toMatch(/<button[^>]*disabled=""[^>]*>Download takedown letter<\/button>/);
  });
  it("labels the incident surface and gives an empty queue a distinct state", () => {
    const markup = renderToStaticMarkup(
      createElement(IncidentsView, { incidents: [], selected: null }),
    );
    expect(markup).toContain('aria-labelledby="incidents-heading"');
    expect(markup).toContain('id="incidents-heading"');
    expect(markup).toContain('data-incident-empty="true"');
    expect(markup).toContain("No spoof incidents have been populated");
  });
  it("derives the mutation actor on the server instead of sending one", async () => {
    const request = vi.fn(async (_path, options) => {
      expect(JSON.parse(options.body)).toEqual({ status: "resolved", note: "Reviewed." });
      return new Response(JSON.stringify({ status: "ok", data: { incident: selected.incident } }));
    });
    await updateIncident("incident-a", { status: "resolved", note: "Reviewed." }, request);
    expect(request).toHaveBeenCalledWith(
      "/api/v1/incidents/incident-a",
      expect.objectContaining({ method: "PATCH" }),
    );
  });
  it.each(["acknowledge", "resolve"])(
    "posts a server-derived %s action and surfaces a denied role",
    async (action) => {
      const request = vi.fn(
        async () =>
          new Response(JSON.stringify({ status: "ok", data: { incident: selected.incident } })),
      );
      await expect(actOnIncident("incident/a ?#", action, request)).resolves.toEqual(
        selected.incident,
      );
      expect(request).toHaveBeenCalledExactlyOnceWith(
        `/api/v1/incidents/incident%2Fa%20%3F%23/${action}`,
        {
          method: "POST",
          headers: { accept: "application/json", "content-type": "application/json" },
          body: "{}",
        },
      );
      await expect(
        actOnIncident(
          "incident-a",
          action,
          async () =>
            new Response(JSON.stringify({ status: "error", error: { message: "Access denied" } }), {
              status: 403,
            }),
        ),
      ).rejects.toThrow("Access denied");
    },
  );
  it.each(["reopen", "", "ACKNOWLEDGE", "resolve/extra", null, undefined])(
    "rejects invalid action %s before requesting",
    async (action) => {
      const request = vi.fn();
      await expect(actOnIncident("incident-a", action, request)).rejects.toThrow(
        "Invalid incident action.",
      );
      expect(request).not.toHaveBeenCalled();
    },
  );
  it("annotates known source decisions without treating a name as authorization", () => {
    for (const decision of ["authorized", "forwarder", "uncategorized"]) {
      const markup = renderToStaticMarkup(
        createElement(IncidentsView, {
          incidents: [
            { ...summary, sourceEntity: { name: "Synthetic sending service", decision } },
          ],
        }),
      );
      expect(markup).toContain(`Synthetic sending service: ${decision}`);
      expect(markup).toContain(
        decision === "uncategorized" ? "Attribution alone does not authorize" : "Known source",
      );
    }
  });
  it("uses one collection GET and exactly three artifact GETs", async () => {
    const request = vi.fn(
      async (path) =>
        new Response(JSON.stringify(responseFor(path)), {
          headers: { "content-type": "application/json" },
        }),
    );
    await expect(loadIncidents(request)).resolves.toEqual({
      incidents: [summary],
      truncated: false,
    });
    await expect(loadIncidentArtifacts("incident-a", request)).resolves.toMatchObject({
      incident: summary,
    });
    expect(request.mock.calls.map(([path]) => path)).toEqual([
      "/api/v1/incidents",
      "/api/v1/incidents/incident-a",
      "/api/v1/incidents/incident-a/evidence",
      "/api/v1/incidents/incident-a/takedown",
    ]);
  });
  it("downloads locally without any send capability", () => {
    const click = vi.fn();
    const revokeObjectURL = vi.fn();
    downloadIncidentArtifact(selected.pack, "evidence.json", {
      Blob,
      URL: { createObjectURL: () => "blob:test", revokeObjectURL },
      document: { createElement: () => ({ href: "", download: "", click }) },
    });
    expect(click).toHaveBeenCalledOnce();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:test");
  });
});

const summary = {
  incidentId: "incident-a",
  sourceIp: "192.0.2.10",
  sourceNetwork: "192.0.2.0/24",
  status: "open",
  openedAt: "2026-08-24T00:00:00.000Z",
  lastObservedAt: "2026-08-24T01:00:00.000Z",
  resolution: null,
  totalVolume: 7,
  observationCount: 1,
};
const selected = {
  incident: {
    ...summary,
    evidence: [],
    timeline: [
      { eventId: "event-a", occurredAt: "2026-08-24T00:00:00.000Z", detail: "Incident opened." },
    ],
  },
  pack: {
    kind: "spoof-abuse-evidence-pack",
    totalVolume: 7,
    observedSources: [{ sourceIp: "192.0.2.10" }],
    verdicts: [{ verdict: "dkim-fail-spf-fail", quality: "observed" }],
    provenance: [{ reportId: 1 }],
    privacy: "Aggregate evidence only.",
  },
  letter: {
    kind: "spoof-takedown-letter",
    reviewOnly: true,
    sent: false,
    abuseContact: null,
    body: "Review only",
  },
};
function responseFor(path) {
  if (path === "/api/v1/incidents")
    return { status: "ok", data: { incidents: [summary], truncated: false } };
  if (path.endsWith("/evidence")) return { status: "ok", data: { pack: selected.pack } };
  if (path.endsWith("/takedown")) return { status: "ok", data: { letter: selected.letter } };
  return { status: "ok", data: { incident: selected.incident } };
}
