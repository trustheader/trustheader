import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import ReportCharts, {
  buildAlignmentOutcomeOption,
  buildSourceVolumeOption,
  OUTCOME_ORDER,
} from "../../src/client/report-charts.jsx";
import ReportsPage from "../../src/client/reports.jsx";

describe("report charts", () => {
  it("keeps authentication outcomes ordered and unknown separate from known outcomes", () => {
    const option = buildAlignmentOutcomeOption([
      { key: "neither", messageCount: 4 },
      { key: "unknown", messageCount: 2 },
      { key: "both", messageCount: 8 },
      { key: "spf-only", messageCount: 3 },
    ]);

    expect(OUTCOME_ORDER).toEqual(["both", "dkim-only", "spf-only", "neither", "unknown"]);
    expect(option.series.map((series) => series.name)).toEqual([
      "Both aligned",
      "DKIM aligned only",
      "SPF aligned only",
      "Neither aligned",
      "Unknown outcome",
    ]);
    expect(option.series.map((series) => series.data)).toEqual([[8], [null], [3], [4], [2]]);
  });

  it("configures a 2px surface separator border and distinct decals on stacked outcome series", () => {
    const option = buildAlignmentOutcomeOption([
      { key: "both", messageCount: 10 },
      { key: "dkim-only", messageCount: 5 },
      { key: "spf-only", messageCount: 4 },
      { key: "neither", messageCount: 3 },
      { key: "unknown", messageCount: 2 },
    ]);

    expect(option.series).toHaveLength(5);
    const serializedDecals = new Set();
    for (const series of option.series) {
      expect(series.itemStyle?.borderWidth).toBe(2);
      expect(series.itemStyle?.borderColor).toBe("var(--color-bg-surface)");
      expect(series.itemStyle?.decal).toBeTruthy();
      serializedDecals.add(JSON.stringify(series.itemStyle?.decal));
    }
    expect(serializedDecals.size).toBe(5);
  });

  it("caps chart identities while giving every visible source its own categorical series", () => {
    const rows = Array.from({ length: 7 }, (_, index) => ({
      sourceIp: `192.0.2.${String(index + 1)}`,
      totalMessages: index + 1,
    }));
    const option = buildSourceVolumeOption(rows);

    expect(option.xAxis.data).toEqual(["Messages"]);
    expect(option.series).toHaveLength(6);
    expect(option.series.map((series) => series.name)).toEqual(
      rows.slice(0, 6).map((row) => row.sourceIp),
    );
    expect(option.series.map((series) => series.data)).toEqual([[1], [2], [3], [4], [5], [6]]);
    expect(option.series.slice(0, 2).map((series) => series.label.show)).toEqual([true, true]);
    expect(option.series.slice(2).map((series) => series.label.show)).toEqual([
      false,
      false,
      false,
      false,
    ]);
    expect(option.aria).toEqual({ enabled: true, decal: { show: true } });
  });

  it("marks the chart region and keeps the full accessible tables below it", () => {
    const markup = renderToStaticMarkup(
      createElement(ReportCharts, {
        alignment: { buckets: [{ key: "both", messageCount: 1 }] },
        sourceVolume: { rows: [{ sourceIp: "192.0.2.1", totalMessages: 1 }] },
      }),
    );

    expect(markup).toContain('data-v2-report-charts="alignment-and-source"');
    expect(markup).toContain('aria-label="Report charts"');
    expect(markup).toContain('aria-label="Authentication outcome chart"');
    expect(markup).toContain('aria-label="Top sending sources chart"');
    expect(markup).toContain("table below lists all sources in these results");

    const pageMarkup = renderToStaticMarkup(
      createElement(ReportsPage, {
        policyDomain: "example.invalid",
        filters: {},
        reports: [],
        failureReports: [],
        failureReportPrivacy: { retained: "Retained.", discarded: "Discarded.", rawArchive: "" },
        triageItems: [],
        sourceVolume: {
          rows: [
            {
              sourceIp: "192.0.2.1",
              providerName: null,
              totalMessages: 1,
              passMessages: 1,
              failMessages: 0,
              unknownMessages: 0,
              alignedPassRate: 100,
              sourceHref: null,
            },
          ],
          longTail: null,
        },
        alignment: {
          totalMessages: 1,
          compliantMessages: 1,
          failedMessages: 0,
          unknownMessages: 0,
          alignedPassRate: 100,
          buckets: [
            {
              key: "both",
              label: "Both aligned",
              messageCount: 1,
              percentage: 100,
              compliant: true,
            },
          ],
          details: [],
        },
        importOutcomes: [],
        importBusy: false,
        onImportFiles: () => {},
        onReprocess: () => {},
      }),
    );

    expect(pageMarkup).toContain("Count-weighted alignment combinations");
    expect(pageMarkup).toContain("Count-weighted source volume");
  });
});
