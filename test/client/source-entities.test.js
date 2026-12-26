import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { NamedSourceInventory } from "../../src/features/sources/source-inventory.jsx";

describe("named source inventory", () => {
  it("uses a named-entity table with one rolled-up status and conditional address evidence", () => {
    const markup = renderToStaticMarkup(
      createElement(NamedSourceInventory, {
        entities: [
          entity({}),
          entity({ key: "unknown", attribution: "unresolved", showAddressesByDefault: true }),
        ],
      }),
    );
    expect(markup).toContain("Sending sources");
    expect(markup).toContain("100%");
    expect(markup).toContain("1 message");
    expect(markup).toContain("Uncategorized - review queue");
    expect(markup).toContain('data-v2-list="sources"');
    expect(markup).toContain('aria-label="Named sending sources"');
    expect(markup.match(/data-v2-status-word="source"/gu)).toHaveLength(2);
    expect(markup.match(/data-slot="meter"/gu)).toHaveLength(2);
    expect(markup).toMatch(/<th[^>]*scope="col"/u);
    expect(markup).toContain('aria-label="Scrollable sending sources"');
    expect(markup).toContain("focus-visible:outline-2");
    expect(markup).toContain("You can still review each address and record its own decision.");
    expect(markup).not.toContain("Sources by network");
  });

  it("uses the source name as the responsive row header (console accessibility)", () => {
    const markup = renderToStaticMarkup(
      createElement(NamedSourceInventory, { entities: [entity({})] }),
    );
    expect(markup).toMatch(
      /<th(?=[^>]*scope="row")(?=[^>]*role="rowheader")[^>]*>(?:(?!<\/th>).)*Example sender/u,
    );
  });

  it("says that a source named only by its network does not authorise its addresses", () => {
    const note =
      "Authorizing this source does not authorize its addresses, so new-sender alerts continue until you authorize each address.";
    const render = (entities) =>
      renderToStaticMarkup(createElement(NamedSourceInventory, { entities }));

    const weak = entity({ key: "asn:64500", attribution: "asn-weak", weak: true });
    expect(render([entity({}), weak]).split(note)).toHaveLength(2);
    expect(render([entity({})])).not.toContain(note);
  });
});

function entity(overrides) {
  return {
    key: "catalogue:sender",
    name: "Example sender",
    attribution: "catalogue",
    weak: false,
    decision: "uncategorized",
    proposedDecision: null,
    decisionConflict: null,
    messageCount: 1,
    compliancePercent: 100,
    authenticityOrigins: {
      authenticallyIncluded: 1,
      operatorIncluded: 0,
      unassessed: 0,
    },
    showAddressesByDefault: false,
    addresses: [
      {
        ip: "192.0.2.1",
        ptr: null,
        asn: null,
        networkOperator: null,
        firstSeen: "2026-08-24T00:00:00.000Z",
        lastSeen: "2026-08-24T00:00:00.000Z",
        messageCount: 1,
        passingMessages: 1,
      },
    ],
    ...overrides,
  };
}
