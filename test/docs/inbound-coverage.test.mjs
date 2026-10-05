import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const guides = [
  "docs/operators/inbound-analysis.md",
  "docs/data-sources/inbound-channel-setup.md",
].map((path) => ({ path, content: readFileSync(path, "utf8").replace(/\s+/gu, " ") }));
const setup = readFileSync("docs/data-sources/inbound-channel-setup.md", "utf8");

describe("inbound coverage documentation", () => {
  it("records the mechanism distinction, upstream rejection, and policy-biased coverage boundary", () => {
    for (const { content } of guides) {
      expect(content).toContain("new tenant-authenticated wrapper");
      expect(content).toContain("re-sent original");
      expect(content).toContain("before this Worker runs");
      expect(content).toContain("undeliverable");
      expect(content).toContain("not random");
      expect(content).toContain("observes only non-enforcing senders");
      expect(content).toContain("loss rate");
      expect(content).toContain("different populations");
      expect(content).toContain("14 wrapped copies and 27 surviving re-sent copies");
      expect(content).toMatch(
        /(?:ARC depth was 3 for 21 copies, 4 for 2, 5 for 1, and 6 for 3|21 at depth 3, 2 at depth 4, 1 at depth 5, and 3 at depth 6)/u,
      );
      expect(content).toMatch(
        /(?:no ARC chain in 10 cases and depth 2 in 4|10 had no ARC chain and 4 had depth 2)/u,
      );
      expect(content).toContain("does not include relay-chain provenance");
      expect(content).toContain("does not reconstruct that missing provenance");
      expect(content).toContain("emailRoutingAdaptive");
      expect(content).toContain("31 days");
      expect(content).toContain("unclassified");
      expect(content).toContain("no real-traffic");
      expect(content).toContain('status: "delivered"');
      expect(content).toContain('action: "worker"');
    }
    expect(setup).toContain("datetime_lt: $end");
  });

  it("does not turn named provider setup paths into a comparative recommendation", () => {
    for (const { content } of guides) {
      expect(content).not.toMatch(
        /(?:Microsoft|Google).{0,80}\b(?:preferred|better|more reliable)\b|\b(?:preferred|better|more reliable)\b.{0,80}(?:Microsoft|Google)/iu,
      );
    }
  });
});
