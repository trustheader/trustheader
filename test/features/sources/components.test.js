import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { assessForwarding, presentOverrideReason } from "../../../src/features/sources/model";
import SourceDrilldown, {
  normalizeSourceContext,
  SourceContextEditor,
} from "../../../src/features/sources/source-drilldown.jsx";
import SourceInventory from "../../../src/features/sources/source-inventory.jsx";

describe("source inventory component", () => {
  it("provides a real ASN control and renders only the selected network", () => {
    const markup = renderToStaticMarkup(
      createElement(SourceInventory, {
        sources: [
          source("192.0.2.1", 64_500, "Example Network", 20),
          source("2001:db8::1", 64_501, "Second Network", 10),
        ],
        selectedAsn: 64_501,
        onAsnChange: vi.fn(),
      }),
    );

    expect(markup).toContain("Filter sources by ASN");
    expect(markup).toContain("AS64501 - Second Network");
    expect(markup).toContain("2001:db8::1");
    expect(markup).not.toContain('href="/sources/192.0.2.1"');
  });

  it("renders an explicit notice when the inventory is truncated", () => {
    const markup = renderToStaticMarkup(
      createElement(SourceInventory, {
        sources: [source("192.0.2.1", 64_500, "Example Network", 20)],
        truncated: true,
        selectedAsn: "all",
        onAsnChange: vi.fn(),
      }),
    );

    expect(markup).toContain("Showing the first 100 sources");
    expect(markup).toContain("inventory is truncated");
  });

  it("renders bounded bulk decision controls when selection is wired", () => {
    const markup = renderToStaticMarkup(
      createElement(SourceInventory, {
        sources: [source("192.0.2.1", 64_500, "Example Network", 20)],
        selectedSourceIps: ["192.0.2.1"],
        onSelectionChange: vi.fn(),
        onBulkDecision: vi.fn(),
        busy: true,
      }),
    );

    expect(markup).toContain("Select 192.0.2.1");
    expect(markup).toContain("1 source selected");
    expect(markup).toContain("Mark selected authorized");
    expect(markup).toContain("Mark selected forwarder");
    expect(markup).toContain('aria-label="Select 192.0.2.1"');
    expect(markup.match(/ disabled=""/gu)).toHaveLength(3);
    expect(markup).toMatch(/disabled=""[^>]*>Mark selected authorized<\/button>/);
  });

  it("renders accessible network tables with metadata and one honest status word per row", () => {
    const markup = renderToStaticMarkup(
      createElement(SourceInventory, {
        sources: [
          {
            ...source("192.0.2.1", 64_500, "Example Network", 120),
            ptr: "mail.example.invalid",
            automaticClassification: "authorised-sender",
          },
          source("192.0.2.2", 64_500, "Example Network", 4),
        ],
        selectedSourceIps: ["192.0.2.2"],
        onSelectionChange: vi.fn(),
      }),
    );

    expect(markup).toContain("<table");
    expect(markup).toMatch(/<th[^>]*scope="col"/u);
    expect(markup).toContain('aria-label="Scrollable sources in AS64500"');
    expect(markup).toContain("<code>192.0.2.1</code>");
    expect(markup).toContain("mail.example.invalid");
    expect(markup).toContain("120 messages - last seen 18 Aug 2026");
    expect(markup.match(/data-slot="status-word"/gu)).toHaveLength(2);
    expect(markup).toContain('data-status="ok"');
    expect(markup).toContain('data-status="warn"');
    expect(markup).toContain("No PTR record");
    expect(markup).toContain("Select 192.0.2.2");
  });
});

describe("source drilldown component", () => {
  it("normalizes inline context and preserves an explicit mute instant", () => {
    expect(
      normalizeSourceContext(
        " Transactional, expected, transactional ",
        " Expected sender ",
        "2026-08-20T13:30:00Z",
      ),
    ).toEqual({
      patch: {
        tags: ["transactional", "expected"],
        note: "Expected sender",
        mutedUntil: "2026-08-20T13:30:00.000Z",
      },
    });
    expect(normalizeSourceContext("", " ", "")).toEqual({
      patch: { tags: [], note: null, mutedUntil: null },
    });
  });

  it("rejects more than 16 tags and notes over 1,000 characters", () => {
    expect(
      normalizeSourceContext(
        Array.from({ length: 17 }, (_, index) => `tag-${index}`).join(","),
        "",
        "",
      ),
    ).toEqual({ error: "Use no more than 16 tags." });
    expect(normalizeSourceContext("", "x".repeat(1001), "")).toEqual({
      error: "Keep the note to 1,000 characters or fewer.",
    });
  });

  it("renders accessible inline controls for tags, notes, and nullable mute time", () => {
    const markup = renderToStaticMarkup(
      createElement(SourceContextEditor, {
        decision: {
          sourceIp: "192.0.2.1",
          tags: ["transactional"],
          note: "Expected sender",
          mutedUntil: null,
        },
        focusMute: false,
        onSave: vi.fn(),
        onCancel: vi.fn(),
      }),
    );

    expect(markup).toContain("Tag or annotate this source");
    expect(markup).toContain('name="source-tags"');
    expect(markup).toContain('name="source-note"');
    expect(markup).toContain('maxLength="1000"');
    expect(markup).toContain('name="source-muted-until"');
    expect(markup).toContain('type="datetime-local"');
    expect(markup).toContain("Clear mute");
    expect(markup).toContain("Save context");
  });

  it("renders selectors, raw auth, unknown overrides, heuristic limits, and operator actions", () => {
    const history = [
      {
        rowId: 11,
        reportId: 7,
        policyDomain: "example.invalid",
        periodStart: 1_787_011_200,
        periodEnd: 1_787_097_600,
        messageCount: 40,
        disposition: "none",
        dkimEvaluated: "pass",
        spfEvaluated: "fail",
        dkimAuthResults: [
          {
            domain: "example.invalid",
            selector: "selector-a",
            scope: null,
            result: "pass",
            humanResult: null,
          },
        ],
        spfAuthResults: [],
        overrideReasons: [presentOverrideReason("arc", "receiver-specific")],
      },
    ];
    const markup = renderToStaticMarkup(
      createElement(SourceDrilldown, {
        data: {
          source: source("192.0.2.1", 64_500, "Example Network", 40),
          history,
          selectors: [
            {
              domain: "example.invalid",
              selector: "selector-a",
              firstSeen: 1_787_011_200,
              lastSeen: 1_787_097_600,
              results: ["pass"],
            },
          ],
          labels: [
            {
              label: "transactional",
              note: "Expected sender",
              isApproved: true,
              createdAt: "2026-08-17T00:00:00.000Z",
              updatedAt: "2026-08-18T00:00:00.000Z",
            },
          ],
          historyScope: "retained-detail-window",
          detailTruncated: false,
        },
        forwarding: assessForwarding(history),
        onAuthorize: vi.fn(),
        onTag: vi.fn(),
        onMarkForwarder: vi.fn(),
        onForwardingDecision: vi.fn(),
        historyHasMore: true,
        historyError: "temporary failure",
        onLoadMoreHistory: vi.fn(),
        decision: {
          sourceIp: "192.0.2.1",
          decision: "uncategorized",
          tags: [],
          note: null,
          mutedUntil: null,
          forwardingVerdict: null,
          decidedAt: null,
          decidedBy: null,
        },
        decisionHistory: [],
      }),
    );

    expect(markup).toContain("Full retained detail history");
    expect(markup).toContain('data-v2-detail="sources"');
    expect(markup).toContain('aria-label="Source detail views"');
    expect(markup).toContain('id="source-evidence-tab"');
    expect(markup).toContain('id="source-authentication-tab"');
    expect(markup).toContain('id="source-operator-context-tab"');
    expect(markup).toMatch(/aria-selected="true"[^>]*id="source-evidence-tab"/u);
    expect(markup).toContain("DKIM selectors seen from this source");
    expect(markup).toContain("selector-a");
    expect(markup).toContain("DKIM selector-a.example.invalid: pass");
    expect(markup).toContain("Unrecognised override: arc");
    expect(markup).toContain("receiver-specific");
    expect(markup).toContain("Heuristic, not certainty");
    expect(markup).toContain("Most failure traffic is forwarding, not attack");
    expect(markup).toContain("Confirm classification");
    expect(markup).toContain("Reject classification");
    expect(markup).toContain("Mark authorized");
    expect(markup).toContain("Mute 30d");
    expect(markup).toContain('data-status="info"');
    expect(markup).toContain("</svg>Uncategorized</span>");
    expect(markup).toContain("Mark forwarder");
    expect(markup).toContain('aria-controls="source-context-editor"');
    expect(markup).toContain('id="source-context-editor"');
    expect(markup).toMatch(/<form[^>]*hidden=""[^>]*id="source-context-editor"/u);
    expect(markup).toContain("Load older observations");
    expect(markup).toContain("Use the button to retry");
    expect(markup).toContain("Never reviewed");
    expect(markup).toContain("No operator decision has been recorded");
    expect(markup).toContain('aria-label="Scrollable source authentication history"');
    expect(markup).toContain('tabindex="0"');
    expect(markup).toContain("focus-visible:outline-ring");
  });

  it("disables mutations until the current decision is available", () => {
    const markup = renderToStaticMarkup(
      createElement(SourceDrilldown, {
        data: {
          source: source("192.0.2.1", 64_500, "Example Network", 1),
          history: [],
          selectors: [],
          labels: [],
          historyScope: "retained-detail-window",
          detailTruncated: false,
        },
        forwarding: assessForwarding([]),
        decision: null,
      }),
    );

    for (const label of [
      "Mark authorized",
      "Mute 30d",
      "Add tag or note",
      "Mark forwarder",
      "Confirm classification",
      "Reject classification",
    ]) {
      expect(markup).toMatch(new RegExp(`<button[^>]*disabled=""[^>]*>${label}</button>`));
    }
  });
});

function source(ip, asn, networkOperator, messageCount) {
  return {
    ip,
    ptr: null,
    fcrdnsOk: null,
    asn,
    networkOperator,
    providerKey: null,
    automaticClassification: null,
    firstSeen: "2026-08-01T00:00:00.000Z",
    lastSeen: "2026-08-18T00:00:00.000Z",
    messageCount,
  };
}
