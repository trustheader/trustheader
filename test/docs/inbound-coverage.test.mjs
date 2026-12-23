import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const read = (path) => readFileSync(path, "utf8").replace(/\s+/gu, " ");
const guides = [
  "docs/operators/inbound-analysis.md",
  "docs/data-sources/inbound-channel-setup.md",
].map((path) => ({ path, content: read(path) }));
const [analysis, setup] = guides.map(({ content }) => content);

// Each fact has one home (.github/docs-style.md, "One home per fact"): coverage is explained on the
// analysis page, the measurement procedure is in the setup guide, and each page links to the other.
describe("inbound coverage documentation", () => {
  it("records the mechanism distinction, upstream rejection, and policy-biased coverage boundary", () => {
    for (const text of [
      "new tenant-authenticated wrapper",
      "re-sent original",
      "before this Worker runs",
      "undeliverable",
      "not random",
      "observes only non-enforcing senders",
      "loss rate",
      "different populations",
      "14 wrapped copies and 27 surviving re-sent copies",
      "does not include relay-chain provenance",
      "does not reconstruct that missing provenance",
    ]) {
      expect(analysis).toContain(text);
    }
    expect(analysis).toMatch(
      /(?:ARC depth was 3 for 21 copies, 4 for 2, 5 for 1, and 6 for 3|21 at depth 3, 2 at depth 4, 1 at depth 5, and 3 at depth 6)/u,
    );
    expect(analysis).toMatch(
      /(?:no ARC chain in 10 cases and depth 2 in 4|10 had no ARC chain and 4 had depth 2)/u,
    );
    expect(setup).toContain("inbound-analysis.md#copy-mechanism-and-coverage");
  });

  it("records the bounded measurement procedure", () => {
    for (const text of [
      "emailRoutingAdaptive",
      "31 days",
      "unclassified",
      "no real-traffic",
      'status: "delivered"',
      'action: "worker"',
      "datetime_lt: $end",
    ]) {
      expect(setup).toContain(text);
    }
    expect(analysis).toContain("inbound-channel-setup.md#measure-the-pre-worker-loss-rate");
  });

  it("does not turn named provider setup paths into a comparative recommendation", () => {
    for (const { content } of guides) {
      expect(content).not.toMatch(
        /(?:Microsoft|Google).{0,80}\b(?:preferred|better|more reliable)\b|\b(?:preferred|better|more reliable)\b.{0,80}(?:Microsoft|Google)/iu,
      );
    }
  });
});
