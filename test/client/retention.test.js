import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { loadRetention, RetentionView } from "../../src/client/retention.jsx";

describe("retention client surface", () => {
  it("renders keep-forever and an honest per-store reclaim preview without the stub", () => {
    const markup = renderToStaticMarkup(
      createElement(RetentionView, {
        retention: {
          measuredAt: "2026-08-24T00:00:00.000Z",
          mode: "keep-forever",
          retentionDays: null,
          stores: [
            {
              store: "dmarc-aggregate",
              label: "DMARC aggregate raw archive",
              effectiveRetentionDays: null,
              reclaimableObjects: 0,
              measuredReclaimableBytes: 0,
              unmeasuredObjects: 0,
              oldestReclaimableAt: null,
            },
          ],
        },
      }),
    );

    expect(markup).toContain('data-screen="retention"');
    expect(markup).toContain('data-v2-list="retention"');
    expect(markup).toContain('role="region"');
    expect(markup).toContain('aria-label="Scrollable raw archive reclaim preview"');
    expect(markup).toContain('tabindex="0"');
    expect(markup).toContain('<caption class="sr-only">Raw archive reclaim preview</caption>');
    expect(markup).toContain("This page is read-only.");
    expect(markup).not.toContain("<button");
    expect(markup).toContain("Keep forever");
    expect(markup).toContain("DMARC aggregate raw archive");
    expect(markup).toContain("0 objects");
    expect(markup).not.toContain("data-wave24-stub");
  });

  it("states when byte accounting is incomplete", () => {
    const markup = renderToStaticMarkup(
      createElement(RetentionView, {
        retention: {
          measuredAt: "2026-08-24T00:00:00.000Z",
          mode: "window",
          retentionDays: 30,
          stores: [
            {
              store: "tlsrpt",
              label: "SMTP TLS raw archive",
              effectiveRetentionDays: 30,
              reclaimableObjects: 2,
              measuredReclaimableBytes: 80,
              unmeasuredObjects: 1,
              oldestReclaimableAt: "2026-01-01T00:00:00.000Z",
            },
          ],
        },
      }),
    );

    expect(markup).toContain("30 days");
    expect(markup).toContain("At least 80 B");
    expect(markup).toContain("1 object has no stored size measurement");
  });

  it("rejects a response outside the standard envelope", async () => {
    await expect(
      loadRetention(async () => new Response(JSON.stringify({ mode: "keep-forever" }))),
    ).rejects.toThrow("Retention data is invalid.");
  });
});
