import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { CorrespondentList, inboundCorrespondentsResponse } from "../../src/client/inbound.jsx";
import { CorrespondentEvidence } from "../../src/client/inbound-correspondent.jsx";
import { SignalList } from "../../src/client/inbound-signals.jsx";

describe("inbound read surfaces", () => {
  it("accepts the complete shape-only correspondent response and rejects invalid counters", () => {
    const response = {
      status: "ok",
      data: {
        correspondents: [correspondent("sender.invalid")],
      },
    };

    expect(inboundCorrespondentsResponse(response)).toEqual(response.data);
    expect(
      inboundCorrespondentsResponse({
        ...response,
        data: { correspondents: [{ ...correspondent("sender.invalid"), volume: 1.5 }] },
      }),
    ).toBeNull();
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
    expect(markup).toContain("This evidence is not counted as pass or fail.");
    expect(markup).not.toContain("message body");
    expect(markup).not.toContain("subject");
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
