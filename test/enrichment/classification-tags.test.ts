import { expect, it } from "vitest";

import { replaceClassificationOverrideTag } from "../../src/enrichment/classification-tags";

it.each(["authorised-sender", "forwarder", "misconfigured", "unknown"] as const)(
  "encodes any classification without discarding operator tags: %s",
  (value) => {
    expect(replaceClassificationOverrideTag(["reviewed", "mail-flow"], value)).toEqual([
      "mail-flow",
      "reviewed",
      `source-classification:${value}`,
    ]);
  },
);
