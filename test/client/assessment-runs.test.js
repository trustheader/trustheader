import { ownedPolicyDomain } from "../../src/client/domain-scope.jsx";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import {
  ASSESSMENT_TRIGGER_BOUND,
  AssessmentRunControls,
  fetchAssessmentRun,
  fetchAssessmentRuns,
  mergeAssessmentRuns,
  pollForTerminalAssessment,
  recordTerminalAssessment,
  triggerAssessmentRun,
} from "../../src/client/assessment-surface.jsx";

const policyDomain = "example.invalid";

describe("assessment run controls", () => {
  it("does not arm the controls until the selected domain is tenant-visible", () => {
    expect(
      ownedPolicyDomain(policyDomain, {
        status: "ready",
        data: { domains: [{ domain: policyDomain }] },
      }),
    ).toBe(policyDomain);
    expect(
      ownedPolicyDomain(policyDomain, {
        status: "ready",
        data: { domains: [{ domain: "other.invalid" }] },
      }),
    ).toBeNull();
    expect(ownedPolicyDomain(policyDomain, { status: "loading" })).toBeNull();
  });

  it("states the one-run bound without rendering a second run-history surface", () => {
    const markup = renderToStaticMarkup(
      createElement(AssessmentRunControls, {
        policyDomain,
        selectedRun: "42",
        state: {
          status: "ready",
          runs: [assessment(42)],
          nextCursor: "older-runs",
          error: null,
          detailError: null,
          loadMoreError: null,
          loadingMore: false,
          busy: false,
          trigger: null,
          onTrigger: () => undefined,
          onLoadMore: () => undefined,
        },
      }),
    );

    expect(markup).toContain(ASSESSMENT_TRIGGER_BOUND);
    expect(markup).toContain('aria-describedby="assessment-trigger-bound"');
    expect(markup).toContain('data-v2-assessment-action=""');
    expect(markup).toContain('aria-live="polite"');
    expect(markup).not.toContain("Run history");
    expect(markup).not.toContain('aria-label="Assessment runs for example.invalid"');
    expect(markup).not.toContain("Load older runs");
  });

  it("gives freshly fetched status precedence while preserving already loaded runs", () => {
    const stale = assessment(42, { finishedAt: null, outcome: "unknown" });
    const fresh = assessment(42);
    const older = assessment(41);

    expect(mergeAssessmentRuns([stale, older], [fresh])).toEqual([fresh, older]);
  });

  it("renders pagination failure separately from manual trigger feedback", () => {
    const markup = renderToStaticMarkup(
      createElement(AssessmentRunControls, {
        policyDomain,
        state: {
          status: "ready",
          runs: [assessment(42)],
          nextCursor: "older-runs",
          error: null,
          detailError: null,
          loadMoreError: "Older assessment runs could not be loaded.",
          loadingMore: false,
          busy: false,
          trigger: { kind: "status", message: "Assessment queued.", runId: null },
          onTrigger: () => undefined,
          onLoadMore: () => undefined,
        },
      }),
    );

    expect(markup).toContain("Older assessment runs could not be loaded.");
    expect(markup).toContain("Assessment queued.");
  });

  it("opts the assessment feedback link into persistent underlining (console accessibility)", () => {
    const markup = renderToStaticMarkup(
      createElement(AssessmentRunControls, {
        policyDomain,
        state: {
          status: "ready",
          trigger: { kind: "success", message: "Run complete.", runId: 42 },
        },
      }),
    );
    expect(markup).toMatch(/<a[^>]*class="inline-link"[^>]*>Open run 42<\/a>/u);
  });

  it("offers separate retry actions for history and selected-run detail failures", () => {
    const retryHistory = vi.fn();
    const retryDetail = vi.fn();
    const markup = renderToStaticMarkup(
      createElement(AssessmentRunControls, {
        policyDomain,
        state: {
          status: "error",
          runs: [assessment(42)],
          nextCursor: null,
          error: "Assessment history unavailable.",
          detail: null,
          detailStatus: "error",
          detailError: "Selected run detail unavailable.",
          loadMoreError: null,
          loadingMore: false,
          busy: false,
          trigger: null,
          onTrigger: () => undefined,
          onLoadMore: () => undefined,
          onRetryHistory: retryHistory,
          onRetryDetail: retryDetail,
        },
      }),
    );

    expect(markup).toContain("Assessment history unavailable.");
    expect(markup).toContain("Selected run detail unavailable.");
    expect(markup).toContain('aria-label="Try again to load assessment history"');
    expect(markup).toContain('aria-label="Try again to load selected assessment run"');
    expect(markup).toContain('type="button"');
  });

  it("announces selected-run detail loading without dropping the loaded run set", () => {
    const markup = renderToStaticMarkup(
      createElement(AssessmentRunControls, {
        policyDomain,
        state: {
          status: "ready",
          runs: [assessment(42), assessment(41)],
          nextCursor: null,
          error: null,
          detail: null,
          detailStatus: "loading",
          detailError: null,
          loadMoreError: null,
          loadingMore: false,
          busy: false,
          trigger: null,
          onTrigger: () => undefined,
          onLoadMore: () => undefined,
          onRetryHistory: () => undefined,
          onRetryDetail: () => undefined,
        },
      }),
    );

    expect(markup).toContain("Loading the selected assessment run");
    expect(markup).not.toContain("could not be loaded");
  });

  it("posts only the selected policy domain and accepts the coordinator states", async () => {
    const request = vi.fn(async (_path, init) => {
      expect(init).toMatchObject({
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify({ policyDomain }),
      });
      return response(
        {
          apiVersion: "v1",
          status: "ok",
          data: { policyDomain, status: "already-queued" },
        },
        202,
      );
    });

    await expect(triggerAssessmentRun(policyDomain, request)).resolves.toEqual({
      policyDomain,
      status: "already-queued",
    });
    expect(request).toHaveBeenCalledWith("/api/v1/assessments", expect.any(Object));
  });

  it("lists through the domain-scoped collection and rejects a mismatched domain", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(
        response({
          apiVersion: "v1",
          status: "ok",
          data: { assessments: [assessment(42)], nextCursor: "next-page" },
        }),
      )
      .mockResolvedValueOnce(
        response({
          apiVersion: "v1",
          status: "ok",
          data: {
            assessments: [{ ...assessment(43), policyDomain: "other.invalid" }],
            nextCursor: null,
          },
        }),
      );

    await expect(fetchAssessmentRuns(policyDomain, { request })).resolves.toMatchObject({
      assessments: [{ id: 42, policyDomain }],
      nextCursor: "next-page",
    });
    expect(request).toHaveBeenNthCalledWith(
      1,
      "/api/v1/assessments?policyDomain=example.invalid&limit=100",
      expect.objectContaining({ headers: { accept: "application/json" } }),
    );
    await expect(fetchAssessmentRuns(policyDomain, { request })).rejects.toThrow(
      "The assessment history response was invalid.",
    );
  });

  it("opens a run through the detail route and fails closed on cross-domain data", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(
        response({
          apiVersion: "v1",
          status: "ok",
          data: { assessment: { ...assessment(42), findings: [] } },
        }),
      )
      .mockResolvedValueOnce(
        response({
          apiVersion: "v1",
          status: "ok",
          data: {
            assessment: {
              ...assessment(42),
              policyDomain: "other.invalid",
              findings: [],
            },
          },
        }),
      );

    await expect(fetchAssessmentRun(policyDomain, 42, { request })).resolves.toMatchObject({
      id: 42,
      policyDomain,
    });
    expect(request).toHaveBeenNthCalledWith(
      1,
      "/api/v1/assessments/42",
      expect.objectContaining({ headers: { accept: "application/json" } }),
    );
    await expect(fetchAssessmentRun(policyDomain, 42, { request })).rejects.toThrow(
      "The assessment detail response was invalid.",
    );
  });

  it("polls sequentially until a newly-terminal run is visible", async () => {
    const pages = [
      { assessments: [assessment(42, { finishedAt: null, outcome: "unknown" })], nextCursor: null },
      { assessments: [assessment(42)], nextCursor: null },
    ];
    const request = vi.fn(async () =>
      response({ apiVersion: "v1", status: "ok", data: pages.shift() }),
    );
    const wait = vi.fn(() => Promise.resolve());
    const onPage = vi.fn();

    await expect(
      pollForTerminalAssessment(policyDomain, new Map(), {
        request,
        wait,
        maxAttempts: 2,
        intervalMs: 1,
        onPage,
      }),
    ).resolves.toMatchObject({ id: 42, outcome: "complete" });
    expect(request).toHaveBeenCalledTimes(2);
    expect(wait).toHaveBeenCalledTimes(1);
    expect(onPage).toHaveBeenCalledTimes(2);
  });

  it("does not merge a page that resolved after the assessment request became inactive", async () => {
    let active = true;
    const onPage = vi.fn();
    const request = vi.fn(async () => {
      active = false;
      return response({
        apiVersion: "v1",
        status: "ok",
        data: { assessments: [assessment(42)], nextCursor: null },
      });
    });

    await expect(
      pollForTerminalAssessment(policyDomain, new Map(), {
        request,
        isActive: () => active,
        onPage,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(onPage).not.toHaveBeenCalled();
  });

  it("fails with a named result after the exact polling bound", async () => {
    const request = vi.fn(async () =>
      response({
        apiVersion: "v1",
        status: "ok",
        data: {
          assessments: [assessment(42, { finishedAt: null, outcome: "unknown" })],
          nextCursor: null,
        },
      }),
    );
    const wait = vi.fn(() => Promise.resolve());

    await expect(
      pollForTerminalAssessment(policyDomain, new Map(), {
        request,
        wait,
        maxAttempts: 3,
        intervalMs: 1,
      }),
    ).rejects.toThrow("did not reach a terminal state after 3 checks");
    expect(request).toHaveBeenCalledTimes(3);
    expect(wait).toHaveBeenCalledTimes(2);
  });

  it("records a terminal result before a secondary detail fetch failure", async () => {
    let state = { busy: true, trigger: null, detailError: null };
    const setState = (update) => {
      state = update(state);
    };
    const fetchDetail = vi.fn(() => {
      expect(state.trigger).toEqual({
        kind: "status",
        message: "Assessment reached terminal state complete.",
        runId: 42,
      });
      return Promise.reject(new Error("Detail unavailable."));
    });

    await recordTerminalAssessment(policyDomain, assessment(42), {
      fetchDetail,
      isActive: () => true,
      setState,
    });

    expect(state).toEqual({
      busy: false,
      trigger: {
        kind: "status",
        message: "Assessment reached terminal state complete.",
        runId: 42,
      },
      detailError: "Detail unavailable.",
    });
  });
});

function assessment(id, overrides = {}) {
  return {
    id,
    policyDomain,
    startedAt: "2026-08-24T09:00:00.000Z",
    finishedAt: "2026-08-24T09:00:05.000Z",
    score: 91,
    grade: "A",
    outcome: "complete",
    errorCode: null,
    ...overrides,
  };
}

function response(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}
