import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const guides = [
  "docs/operators/inbound-analysis.md",
  "docs/data-sources/inbound-channel-setup.md",
].map((path) => ({ path, content: readFileSync(path, "utf8").replace(/\s+/gu, " ") }));

describe("inbound coverage documentation", () => {
  it("records the mechanism distinction, upstream rejection, and policy-biased coverage boundary", () => {
    for (const { content } of guides) {
      expect(content).toContain("new tenant-authenticated wrapper");
      expect(content).toContain("re-sent original");
      expect(content).toContain("before this Worker runs");
      expect(content).toContain("undeliverable");
      expect(content).toContain("not random");
      expect(content).toContain("loss rate");
      expect(content).toContain("different populations");
      expect(content).toContain("14 wrapped copies and 27 surviving re-sent copies");
    }
  });

  it("does not turn named provider setup paths into a comparative recommendation", () => {
    for (const { content } of guides) {
      expect(content).not.toMatch(
        /(?:Microsoft|Google).{0,80}\b(?:preferred|better|more reliable)\b|\b(?:preferred|better|more reliable)\b.{0,80}(?:Microsoft|Google)/iu,
      );
    }
  });
});
