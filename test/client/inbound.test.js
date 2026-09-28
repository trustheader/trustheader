import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import InboundPage, {
  CorrespondentList,
  inboundCorrespondentsResponse,
  loadInboundCorrespondents,
} from "../../src/client/inbound.jsx";
import InboundCorrespondentPage, {
  CorrespondentEvidence,
  InboundCorrespondentState,
  retryInboundCorrespondent,
} from "../../src/client/inbound-correspondent.jsx";
import {
  InboundExtractionLossDisclosure,
  InboundVerdictQualityBanner,
  inboundExtractionLoss,
} from "../../src/client/inbound-coverage.jsx";
import InboundSetupPage, {
  inboundSetupResponse,
  loadInboundSetup,
} from "../../src/client/inbound-setup.jsx";
import InboundSignalsPage, {
  InboundSignalsState,
  retryInboundSignals,
  SignalList,
} from "../../src/client/inbound-signals.jsx";

describe("inbound read surfaces", () => {
  it("maps all four inbound routes to their v2 archetypes without legacy panels", () => {
    const markup = renderToStaticMarkup(
      createElement(
        "div",
        null,
        createElement(InboundSetupPage),
        createElement(InboundPage),
        createElement(InboundCorrespondentPage, { domain: "sender.invalid" }),
        createElement(InboundSignalsPage),
      ),
    );

    expect(markup).toContain('data-v2-list="inbound-setup"');
    expect(markup).toContain('data-v2-list="inbound"');
    expect(markup).toContain('data-v2-list="inbound-correspondent"');
    expect(markup).toContain('data-v2-list="inbound-signals"');
    expect(markup).not.toContain('class="panel');
  });

  it("discloses incomplete, policy-biased coverage on setup and every rendered evidence surface", () => {
    const markup = renderToStaticMarkup(
      createElement(
        "div",
        null,
        createElement(InboundSetupPage),
        createElement(InboundPage),
        createElement(InboundCorrespondentPage, { domain: "sender.invalid" }),
        createElement(InboundSignalsPage),
      ),
    );

    expect(markup.match(/data-inbound-coverage="carried-sealed-chain-survival"/g)).toHaveLength(4);
    expect(markup).toContain("It is not a complete record of inbound mail.");
    expect(markup).toContain(
      "The selection effect is on whether an intact sealed chain survives forwarding",
    );
    expect(markup).toContain("cannot calculate a full-flow denominator or loss rate");
  });

  it("teaches copy shapes and the re-send rejection and undeliverable boundary in setup", () => {
    const markup = renderToStaticMarkup(createElement(InboundSetupPage));

    expect(markup).toContain('data-inbound-copy-mechanisms="explained"');
    expect(markup).toContain("A new message authenticated by your tenant");
    expect(markup).toContain(
      "The original message re-sent with its original sender and envelope identity.",
    );
    expect(markup).toContain("rejected by the receiving service before this Worker runs");
    expect(markup).toContain("undeliverable notice to the operator");
  });

  it("accepts the complete shape-only correspondent response and rejects invalid counters", () => {
    const response = {
      status: "ok",
      data: {
        correspondents: [correspondent("sender.invalid")],
        quality: quality("not-assessable"),
        extractionLoss: extractionLoss("unavailable"),
      },
    };

    expect(inboundCorrespondentsResponse(response)).toEqual(response.data);
    const frozen = {
      ...response,
      data: {
        ...response.data,
        quality: {
          status: "assessable",
          channels: [],
          eligiblePass: 0,
          eligibleFail: 0,
          excludedCount: 0,
          eligibleObservationRate: null,
          tenantScore: null,
        },
      },
    };
    expect(inboundCorrespondentsResponse(frozen)).toBeNull();
    expect(
      inboundCorrespondentsResponse({
        ...response,
        data: { correspondents: [{ ...correspondent("sender.invalid"), volume: 1.5 }] },
      }),
    ).toBeNull();
  });

  it("keeps invalid inbound payloads as failed reads", async () => {
    await expect(
      loadInboundCorrespondents(
        async () => new Response(JSON.stringify({ status: "ok", data: {} })),
      ),
    ).rejects.toThrow("Inbound correspondents are unavailable.");
    await expect(
      loadInboundSetup(async () => new Response(JSON.stringify({ status: "ok", data: {} }))),
    ).rejects.toThrow("Inbound setup could not be loaded.");
  });

  it("accepts only channel-keyed setup data and rejects retired singleton fields", () => {
    const data = {
      enabled: false,
      privacy: "metadata-only-bodies-discarded-before-any-write",
      extractionLoss: extractionLoss("unavailable"),
      channels: [],
      receivingRoutes: [],
    };

    expect(inboundSetupResponse({ status: "ok", data })).toEqual(data);
    expect(inboundSetupResponse({ status: "ok", data: { ...data, channels: [null] } })).toBeNull();
    for (const field of ["legacyReceivingRoute", "channel", "receivingRoute"]) {
      expect(inboundSetupResponse({ status: "ok", data: { ...data, [field]: null } })).toBeNull();
    }
  });

  it.each([
    [
      "signals",
      InboundSignalsState,
      retryInboundSignals,
      "Retry loading inbound signals",
      "Loading inbound signals",
    ],
    [
      "correspondent evidence",
      InboundCorrespondentState,
      retryInboundCorrespondent,
      "Retry loading correspondent evidence",
      "Loading correspondent evidence",
    ],
  ])(
    "keeps %s failure recoverable with one scoped native retry",
    (name, State, retryHandler, retryLabel, loadingLabel) => {
      const retry = vi.fn();
      const setState = vi.fn();
      const setRetryToken = vi.fn();
      const stateElement = State({
        state: { status: "error", detail: `${name} failed` },
        onRetry: retry,
      });
      const failed = renderToStaticMarkup(stateElement);
      expect(failed).toContain(`aria-label="${retryLabel}"`);
      expect(failed).toContain(`${name} failed`);
      stateElement.props.action.props.onClick();
      expect(retry).toHaveBeenCalledTimes(1);
      retryHandler(setState, setRetryToken);
      expect(setState).toHaveBeenCalledWith({ status: "loading" });
      expect(setRetryToken).toHaveBeenCalledTimes(1);
      expect(
        renderToStaticMarkup(
          createElement(State, { state: { status: "loading" }, onRetry: retry }),
        ),
      ).toContain(loadingLabel);
      expect(
        renderToStaticMarkup(createElement(State, { state: { status: "ready" }, onRetry: retry })),
      ).toBe("");
    },
  );

  it("labels partial coverage, excluded observations and event-time channel identity", () => {
    const qualityView = {
      status: "partial",
      eligiblePass: 1,
      eligibleFail: 1,
      excludedCount: 6,
      eligibleObservationRate: 0.5,
      tenantScore: null,
      channels: [
        { channelId: "a".repeat(32), status: "assessable", exclusion: { fromScores: false } },
        { channelId: "b".repeat(32), status: "unavailable", exclusion: { fromScores: true } },
      ],
    };
    const banner = renderToStaticMarkup(
      createElement(InboundVerdictQualityBanner, { quality: qualityView }),
    );
    expect(banner).toContain('data-inbound-verdict-quality="partial"');
    expect(banner).toContain("not a whole-tenant pass rate");
    expect(banner).toContain("6 excluded observations");
    expect(banner).toContain("Tenant score: unavailable");
    const signals = renderToStaticMarkup(
      createElement(SignalList, {
        signals: [
          {
            id: "legacy",
            kind: "self-spoof",
            subjectCorrespondentDomain: "sender.invalid",
            receivingChannelId: null,
            qualityState: "unavailable",
          },
          {
            id: "current",
            kind: "self-spoof",
            subjectCorrespondentDomain: "sender.invalid",
            receivingChannelId: "b".repeat(32),
            qualityState: "not-assessable",
          },
        ],
      }),
    );
    expect(signals).toContain("Receiving channel: unattributed");
    expect(signals).toContain("Event-time quality: not-assessable");
  });

  it("does not claim full channel coverage for a fail-closed correspondent quality response", () => {
    const markup = renderToStaticMarkup(
      createElement(InboundVerdictQualityBanner, {
        quality: {
          status: "unavailable",
          channels: [],
          eligiblePass: 0,
          eligibleFail: 0,
          excludedCount: 0,
          eligibleObservationRate: null,
          tenantScore: null,
        },
      }),
    );
    expect(markup).toContain('data-inbound-verdict-quality="unavailable"');
    expect(markup).toContain("Tenant score: unavailable");
    expect(markup).toContain("No skipped or unavailable observation counts as a pass");
    expect(markup).not.toContain("All enabled receiving channels are assessable");
  });

  it("renders a tenant quality banner wherever a verdict count is shown", () => {
    const markup = renderToStaticMarkup(
      createElement(InboundVerdictQualityBanner, { quality: quality("not-assessable") }),
    );

    expect(markup).toContain('data-inbound-verdict-quality="not-assessable"');
    expect(markup).toContain("excluded from scores and rates");
    expect(markup).toContain("Assess the original receiving hop separately.");
  });

  it("renders a bounded extraction-loss count as a lower bound and never a share", () => {
    const markup = renderToStaticMarkup(
      createElement(InboundExtractionLossDisclosure, {
        extractionLoss: extractionLoss("partial"),
      }),
    );

    expect(markup).toContain('data-inbound-extraction-loss="partial"');
    expect(markup).toContain('data-inbound-extraction-recorded-count="3"');
    expect(markup).toContain("recorded at least 3 extraction-stage rejections");
    expect(markup).toContain("cannot calculate an extraction-rejection share");
    expect(markup).not.toContain("0 rejections");
  });

  it("keeps a missing extraction observation unavailable rather than converting it to zero", () => {
    const observation = extractionLoss("unavailable");
    const markup = renderToStaticMarkup(
      createElement(InboundExtractionLossDisclosure, { extractionLoss: observation }),
    );

    expect(inboundExtractionLoss(observation)).toEqual(observation);
    expect(markup).toContain('data-inbound-extraction-loss="unavailable"');
    expect(markup).toContain("does not show zero rejections");
    expect(inboundExtractionLoss({ ...observation, recordedRejections: 0 })).toBeNull();
  });

  it("accepts and labels the cardinality budget extraction reason", () => {
    const observation = {
      ...extractionLoss("partial"),
      recordedRejections: 5,
      byReason: [
        { reason: "cardinality-budget-exceeded", count: 2 },
        { reason: "inbound-non-message-part-too-large", count: 3 },
      ],
    };
    const markup = renderToStaticMarkup(
      createElement(InboundExtractionLossDisclosure, { extractionLoss: observation }),
    );

    expect(inboundExtractionLoss(observation)).toEqual(observation);
    expect(markup).toContain("cardinality-budget-exceeded: 2 recorded");
  });

  it("renders inventory counts, first contact and separated forwarding/list populations", () => {
    const markup = renderToStaticMarkup(
      createElement(CorrespondentList, {
        correspondents: [correspondent("sender.invalid")],
      }),
    );

    expect(markup).toContain('data-correspondent="sender.invalid"');
    expect(markup).toContain("Observed volume");
    expect(markup).toContain(">4<");
    expect(markup).toContain(">1<");
    expect(markup).toContain("First contact");
    expect(markup).toContain("1 pass, 0 fail, 0 none, and 1 not assessable");
    expect(markup).not.toContain("message body");
    expect(markup).not.toContain("subject");
  });

  it("renders ARC evidence and makes not-assessable verdicts explicit without message content", () => {
    const markup = renderToStaticMarkup(
      createElement(CorrespondentEvidence, {
        correspondent: correspondent("sender.invalid"),
      }),
    );

    expect(markup).toContain('aria-label="Correspondent verdict quality"');
    expect(markup).toContain("Includes not-assessable evidence");
    expect(markup).toContain("Authentication-result entries");
    expect(markup).toContain("ARC seals");
    expect(markup).toContain("Only allowlisted header-derived metadata is shown");
    expect(markup).toContain("No body, subject, or address local part is available");
  });

  it("does not describe assessable evidence as absent when no verdicts are excluded", () => {
    const record = correspondent("sender.invalid");
    record.verdictMix = { pass: 4, fail: 1, none: 0, notAssessable: 0 };
    const markup = renderToStaticMarkup(
      createElement(CorrespondentEvidence, { correspondent: record }),
    );
    expect(markup).toContain("No not-assessable evidence");
    expect(markup).toContain("4 pass, 1 fail, 0 none, and 0 not assessable");
    expect(markup).not.toContain("NO ASSESSABLE VERDICT RECORDED");
  });

  it("renders a forwarding-hop quality exclusion as a visible non-score signal", () => {
    const markup = renderToStaticMarkup(
      createElement(SignalList, {
        signals: [
          {
            id: "synthetic:not-assessable:sender.invalid",
            kind: "not-assessable",
            subjectCorrespondentDomain: "sender.invalid",
            evidence: {
              qualityState: "not-assessable",
              reason: "forwarded-re-evaluation",
              excludedFromScores: true,
              excludedFromRates: true,
            },
            observedAt: "2026-08-26T10:00:00.000Z",
          },
        ],
      }),
    );

    expect(markup).toContain('data-inbound-signal="not-assessable"');
    expect(markup).toContain("Not assessable");
    expect(markup).toContain("sender.invalid");
    expect(markup).toContain("This evidence is excluded from inbound scores and rates.");
    expect(markup).not.toContain("message body");
    expect(markup).not.toContain("subject");
  });

  it("labels a newly-registered domain as an RDAP observation rather than a platform verdict", () => {
    const markup = renderToStaticMarkup(
      createElement(SignalList, {
        signals: [
          {
            id: "synthetic:newly-registered:sender.invalid",
            kind: "newly-registered",
            subjectCorrespondentDomain: "sender.invalid",
            evidence: {
              registrationDate: "2026-08-01T00:00:00.000Z",
              registrationAgeDays: 25,
              source: "rdap",
            },
            observedAt: "2026-08-26T10:00:00.000Z",
          },
        ],
      }),
    );

    expect(markup).toContain("Newly registered sender domain");
    expect(markup).toContain("RDAP observation carried as data, not this service&#x27;s verdict.");
  });
});

function correspondent(domain) {
  return {
    domain,
    firstSeenAt: "2026-08-26T10:00:00.000Z",
    lastSeenAt: "2026-08-26T10:03:00.000Z",
    volume: 4,
    verdictMix: { pass: 1, fail: 0, none: 0, notAssessable: 1 },
    forwardedVolume: 1,
    listVolume: 1,
    firstContact: true,
    arcEvidence: [
      {
        receivedAt: "2026-08-26T10:02:00.000Z",
        authenticationResults: ["synthetic-arc-authentication-results"],
        seals: ["synthetic-arc-seal"],
        listIdDomains: [],
      },
    ],
  };
}

function quality(status) {
  return {
    status,
    qualityState: status,
    assessedAt: "2026-08-26T10:00:00.000Z",
    reason: "forwarded-re-evaluation",
    remediation: "Assess the original receiving hop separately.",
    exclusion: {
      fromScores: status !== "assessable",
      fromRates: status !== "assessable",
      visible: true,
    },
  };
}

function extractionLoss(state) {
  return state === "partial"
    ? {
        window: { start: "2026-08-01T00:00:00.000Z", end: "2026-08-31T00:00:00.000Z" },
        observationState: "partial",
        recordedRejections: 3,
        byReason: [{ reason: "inbound-non-message-part-too-large", count: 3 }],
        rejectionShare: null,
      }
    : {
        window: { start: "2026-08-01T00:00:00.000Z", end: "2026-08-31T00:00:00.000Z" },
        observationState: "unavailable",
        recordedRejections: null,
        byReason: [],
        rejectionShare: null,
      };
}
