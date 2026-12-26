import { lazy, Suspense, useMemo } from "react";

const Chart = lazy(() => import("./chart.jsx").then((module) => ({ default: module.Chart })));

export const OUTCOME_ORDER = ["both", "dkim-only", "spf-only", "neither", "unknown"];
const SOURCE_CHART_LIMIT = 6;

const outcomeNames = {
  both: "Both aligned",
  "dkim-only": "DKIM aligned only",
  "spf-only": "SPF aligned only",
  neither: "Neither aligned",
  unknown: "Unknown outcome",
};

export function buildAlignmentOutcomeOption(buckets) {
  const bucketByKey = new Map(
    (Array.isArray(buckets) ? buckets : [])
      .filter((bucket) => bucket !== null && typeof bucket === "object")
      .map((bucket) => [bucket.key, bucket]),
  );
  return {
    animationDuration: 200,
    grid: { top: 36, right: 12, bottom: 28, left: 48 },
    tooltip: { trigger: "axis" },
    legend: { top: 0, type: "scroll" },
    xAxis: { type: "value", min: 0 },
    yAxis: { type: "category", data: ["Messages"] },
    series: OUTCOME_ORDER.map((key) => ({
      name: outcomeNames[key],
      type: "bar",
      stack: "authentication-outcome",
      barWidth: 10,
      data: [messageCount(bucketByKey.get(key)?.messageCount)],
    })),
  };
}

export function buildSourceVolumeOption(rows) {
  const visibleRows = (Array.isArray(rows) ? rows : []).slice(0, SOURCE_CHART_LIMIT);
  return {
    animationDuration: 200,
    aria: { enabled: true, decal: { show: visibleRows.length > 3 } },
    grid: { top: 36, right: 12, bottom: 44, left: 48 },
    tooltip: { trigger: "axis" },
    legend: { top: 0, type: "scroll" },
    xAxis: { type: "category", data: ["Messages"] },
    yAxis: { type: "value", min: 0 },
    series: visibleRows.map((row, index) => ({
      name: row.sourceIp,
      type: "bar",
      barWidth: 18,
      label: {
        show: index < 2,
        position: "top",
        formatter: "{a}: {c}",
      },
      data: [messageCount(row.totalMessages)],
    })),
  };
}

export default function ReportCharts({ alignment, sourceVolume }) {
  const outcomeOption = useMemo(
    () => buildAlignmentOutcomeOption(alignment.buckets),
    [alignment.buckets],
  );
  const sourceOption = useMemo(
    () => buildSourceVolumeOption(sourceVolume.rows),
    [sourceVolume.rows],
  );
  return (
    <section
      className="grid gap-6"
      data-v2-report-charts="alignment-and-source"
      aria-label="Report charts"
    >
      <Suspense fallback={<ChartFallback label="Authentication outcome chart" />}>
        <Chart
          className="min-h-[15rem] w-full min-w-0"
          label="Authentication outcome chart"
          palette="outcome"
          option={outcomeOption}
        />
      </Suspense>
      {sourceOption.series.length === 0 ? null : (
        <>
          <p className="text-sm text-ink-soft">
            The source chart shows up to six sources. The table below lists all sources in these
            results.
          </p>
          <Suspense fallback={<ChartFallback label="Top sending sources chart" />}>
            <Chart
              className="min-h-[15rem] w-full min-w-0"
              label="Top sending sources chart"
              palette="identity"
              option={sourceOption}
            />
          </Suspense>
        </>
      )}
    </section>
  );
}

function ChartFallback({ label }) {
  return (
    <div
      className="grid min-h-[15rem] place-items-center text-xs text-ink-muted"
      role="img"
      aria-busy="true"
      aria-label={label}
    >
      Loading chart…
    </div>
  );
}

function messageCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}
