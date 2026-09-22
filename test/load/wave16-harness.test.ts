import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";
import { generateCorpus } from "../../scripts/load/wave16-harness.mjs";
import { decodeMessage } from "../../src/ingest/decode";

describe("Wave 16 generated corpus", () => {
  it("uses the deployed MIME/decompression path without crossing its hardening ceiling", async () => {
    const directory = await mkdtemp(join(tmpdir(), "wave16-harness-decode-"));
    try {
      const manifest = await generateCorpus({
        out: directory,
        runId: "wave16-decode-test",
        productionVolume: 1,
        multiplier: 1,
        maxDecompressedBytes: 1_000_000,
        largeTargetBytes: 750_000,
      });
      expect(manifest.entries.length).toBeGreaterThan(0);
      const raw = await readFile(join(directory, manifest.entries[0].filename));
      const decoded = await decodeMessage(raw, { maxDecompressedBytes: 1_000_000 });
      expect(decoded.reports).toHaveLength(1);
      expect(decoded.reports[0]?.reportType).toBe("dmarc-aggregate");
      expect(decoded.reports[0]?.error).toBeNull();
      expect(manifest.large.decompressedBytes).toBeLessThan(1_000_000);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
