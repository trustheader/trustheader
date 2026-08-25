import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { ForwardedMailReportTriage } from "../../src/client/report-surface.jsx";
import {
  ForwardedMailExplanation,
  forwardedMailPresentation,
} from "../../src/client/source-surface.jsx";

describe("forwarded-mail operator guidance", () => {
  it("explains benign forwarding when aligned DKIM survives the SPF-breaking hop", () => {
    const presentation = forwardedMailPresentation(
      forwarding({
        label: "likely-forwarded",
        likelyForwardedMessages: 84,
        likelyUnauthorisedMessages: 0,
      }),
      entity({ decision: "forwarder", proposedDecision: "forwarder" }),
      true,
    );

    expect(presentation.kind).toBe("benign-forwarding");
    expect(presentation.heading).toBe("Benign forwarding is likely");
    expect(presentation.summary).toContain("SPF checks the forwarding server");
    expect(presentation.summary).toContain("aligned DKIM signature still passed");
    expect(presentation.evidence.join(" ")).toContain("84 messages");
    expect(presentation.action).toContain("Do not add the forwarder to the original sender's SPF");
  });

  it("separates a signature-breaking intermediary from benign forwarding", () => {
    const presentation = forwardedMailPresentation(
      forwarding({
        label: "likely-unauthorised",
        likelyForwardedMessages: 3,
        likelyUnauthorisedMessages: 55,
      }),
      entity({ decision: "forwarder", proposedDecision: "forwarder" }),
      true,
    );

    expect(presentation.kind).toBe("signature-breaking-intermediary");
    expect(presentation.heading).toBe("A forwarding intermediary may be breaking DKIM");
    expect(presentation.evidence.join(" ")).toContain("both aligned DKIM and aligned SPF failed");
    expect(presentation.action).toContain("preserve the original signature");
  });

  it("keeps spoofing evidence distinct from a forwarding explanation", () => {
    const presentation = forwardedMailPresentation(
      forwarding({
        label: "likely-unauthorised",
        likelyForwardedMessages: 0,
        likelyUnauthorisedMessages: 61,
      }),
      entity({ decision: "unauthorized", proposedDecision: null }),
      true,
    );

    expect(presentation.kind).toBe("spoofing-evidence");
    expect(presentation.heading).toBe("Treat this as spoofing evidence, not benign forwarding");
    expect(presentation.evidence.join(" ")).toContain("operator classified this source entity");
    expect(presentation.action).toContain("Do not whitelist it as a forwarder");
  });

  it("states when entity attribution is unavailable instead of inventing a classification", () => {
    const presentation = forwardedMailPresentation(
      forwarding({ label: "inconclusive" }),
      null,
      false,
    );

    expect(presentation.kind).toBe("unresolved");
    expect(presentation.evidence.join(" ")).toContain("Source-entity evidence is unavailable");
    expect(presentation.action).toContain("Do not classify this as forwarding or spoofing yet");
  });

  it("does not let a minority mixed pattern override an inconclusive assessment", () => {
    const presentation = forwardedMailPresentation(
      forwarding({
        label: "inconclusive",
        likelyForwardedMessages: 4,
        likelyUnauthorisedMessages: 5,
      }),
      entity({ decision: "forwarder", proposedDecision: "forwarder" }),
      true,
    );

    expect(presentation.kind).toBe("unresolved");
  });

  it("renders the same evidence vocabulary in source drilldown and report triage", () => {
    const sourceMarkup = renderToStaticMarkup(
      createElement(ForwardedMailExplanation, {
        forwarding: forwarding({
          label: "likely-forwarded",
          likelyForwardedMessages: 84,
        }),
        entity: entity({ decision: "forwarder", proposedDecision: "forwarder" }),
        entityEvidenceAvailable: true,
      }),
    );
    expect(sourceMarkup).toContain('data-forwarded-mail-kind="benign-forwarding"');
    expect(sourceMarkup).toContain("Why SPF fails after forwarding");
    expect(sourceMarkup).toContain("Evidence behind this classification");

    const reportMarkup = renderToStaticMarkup(
      createElement(ForwardedMailReportTriage, {
        alignment: {
          details: [
            {
              sourceIp: "192.0.2.10",
              count: 84,
              bucket: "dkim-only",
            },
            {
              sourceIp: "192.0.2.20",
              count: 55,
              bucket: "neither",
            },
          ],
        },
        entities: [
          entity({
            key: "forwarder-a",
            decision: "forwarder",
            proposedDecision: "forwarder",
            addresses: [{ ip: "192.0.2.10" }],
          }),
          entity({
            key: "forwarder-b",
            decision: "forwarder",
            proposedDecision: "forwarder",
            addresses: [{ ip: "192.0.2.20" }],
          }),
        ],
        entityEvidenceAvailable: true,
      }),
    );
    expect(reportMarkup).toContain('data-forwarded-mail-triage=""');
    expect(reportMarkup).toContain('data-forwarded-mail-kind="benign-forwarding"');
    expect(reportMarkup).toContain('data-forwarded-mail-kind="signature-breaking-intermediary"');
    expect(reportMarkup).toContain("/sources/192.0.2.10");
  });
});

function forwarding(overrides = {}) {
  return {
    label: "inconclusive",
    confidence: "low",
    signals: ["Aggregate-report evidence is incomplete."],
    likelyForwardedMessages: 0,
    likelyUnauthorisedMessages: 0,
    evaluatedFailureMessages: 0,
    periodsObserved: 0,
    ...overrides,
  };
}

function entity(overrides = {}) {
  return {
    key: "entity-a",
    name: "Example forwarding network",
    attribution: "catalogue",
    weak: false,
    decision: "uncategorized",
    proposedDecision: null,
    decisionConflict: null,
    addresses: [{ ip: "192.0.2.10" }],
    ...overrides,
  };
}
