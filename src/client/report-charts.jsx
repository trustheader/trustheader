import { lazy, Suspense, useMemo, useState } from "react";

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

const outcomeSwatches = {
  both: "var(--color-status-ok)",
  "dkim-only": "var(--color-status-warn)",
  "spf-only": "var(--color-bg-accent)",
  neither: "var(--color-status-fail)",
  unknown: "var(--color-fg-muted)",
};

const outcomeDecals = {
  both: {
    symbol: "rect",
    dashArrayX: [1, 0],
    dashArrayY: [2, 5],
    rotation: Math.PI / 4,
    color: "var(--color-bg-surface)",
  },
  "dkim-only": {
    symbol: "circle",
    dashArrayX: [
      [6, 6],
      [0, 6, 6, 0],
    ],
    dashArrayY: [6, 0],
    symbolSize: 0.75,
    color: "var(--color-bg-surface)",
  },
  "spf-only": {
    symbol: "rect",
    dashArrayX: [1, 0],
    dashArrayY: [2, 5],
    rotation: -Math.PI / 4,
    color: "var(--color-bg-surface)",
  },
  neither: {
    symbol: "rect",
    dashArrayX: [
      [5, 5],
      [0, 5, 5, 0],
    ],
    dashArrayY: [5, 0],
    color: "var(--color-bg-surface)",
  },
  unknown: {
    symbol: "triangle",
    dashArrayX: [
      [8, 8],
      [0, 8, 8, 0],
    ],
    dashArrayY: [7, 2],
    symbolSize: 0.7,
    color: "var(--color-bg-surface)",
  },
};

const sourceSwatches = [
  "var(--color-chart-series-1)",
  "var(--color-chart-series-2)",
  "var(--color-chart-series-3)",
  "var(--color-chart-series-4)",
  "var(--color-chart-series-5)",
  "var(--color-chart-series-6)",
];

const sourceDecals = [
  {
    symbol: "rect",
    dashArrayX: [1, 0],
    dashArrayY: [2, 5],
    rotation: -Math.PI / 4,
    symbolSize: 1,
    color: "var(--color-bg-surface)",
  },
  {
    symbol: "circle",
    dashArrayX: [
      [6, 6],
      [0, 6, 6, 0],
    ],
    dashArrayY: [6, 0],
    rotation: 0,
    symbolSize: 0.75,
    color: "var(--color-bg-surface)",
  },
  {
    symbol: "rect",
    dashArrayX: [1, 0],
    dashArrayY: [2, 5],
    rotation: Math.PI / 4,
    symbolSize: 1,
    color: "var(--color-bg-surface)",
  },
  {
    symbol: "rect",
    dashArrayX: [
      [5, 5],
      [0, 5, 5, 0],
    ],
    dashArrayY: [5, 0],
    rotation: 0,
    symbolSize: 1,
    color: "var(--color-bg-surface)",
  },
  {
    symbol: "rect",
    dashArrayX: [1, 0],
    dashArrayY: [2, 5],
    rotation: Math.PI / 2,
    symbolSize: 1,
    color: "var(--color-bg-surface)",
  },
  {
    symbol: "rect",
    dashArrayX: [1, 0],
    dashArrayY: [2, 5],
    rotation: 0,
    symbolSize: 1,
    color: "var(--color-bg-surface)",
  },
];

const sourceSwatchPatterns = [
  {
    backgroundImage:
      "repeating-linear-gradient(-45deg, var(--color-bg-surface) 0 1.5px, transparent 1.5px 5px)",
  },
  {
    backgroundImage:
      "radial-gradient(circle, var(--color-bg-surface) 1.5px, transparent 1.75px), radial-gradient(circle, var(--color-bg-surface) 1.5px, transparent 1.75px)",
    backgroundSize: "6px 6px",
    backgroundPosition: "0 0, 3px 3px",
  },
  {
    backgroundImage:
      "repeating-linear-gradient(45deg, var(--color-bg-surface) 0 1.5px, transparent 1.5px 5px)",
  },
  {
    backgroundImage: "repeating-conic-gradient(var(--color-bg-surface) 0 25%, transparent 0 50%)",
    backgroundSize: "6px 6px",
  },
  {
    backgroundImage:
      "repeating-linear-gradient(90deg, var(--color-bg-surface) 0 1.5px, transparent 1.5px 5px)",
  },
  {
    backgroundImage:
      "repeating-linear-gradient(0deg, var(--color-bg-surface) 0 1.5px, transparent 1.5px 5px)",
  },
];

export function buildAlignmentOutcomeOption(buckets, selected) {
  const bucketByKey = new Map(
    (Array.isArray(buckets) ? buckets : [])
      .filter((bucket) => bucket !== null && typeof bucket === "object")
      .map((bucket) => [bucket.key, bucket]),
  );
  return {
    animationDuration: 200,
    grid: { top: 12, right: 12, bottom: 28, left: 48 },
    tooltip: { trigger: "axis" },
    legend: selected ? { show: false, selected } : { show: false },
    xAxis: { type: "value", min: 0 },
    yAxis: { type: "category", data: ["Messages"] },
    series: OUTCOME_ORDER.map((key) => ({
      name: outcomeNames[key],
      type: "bar",
      stack: "authentication-outcome",
      barWidth: 20,
      itemStyle: {
        borderColor: "var(--color-bg-surface)",
        borderWidth: 2,
        decal: outcomeDecals[key],
      },
      data: [messageCount(bucketByKey.get(key)?.messageCount)],
    })),
  };
}

export function buildSourceVolumeOption(rows, selected) {
  const visibleRows = (Array.isArray(rows) ? rows : []).slice(0, SOURCE_CHART_LIMIT);
  const showDecal = visibleRows.length > 3;
  return {
    animationDuration: 200,
    aria: { enabled: true, decal: { show: showDecal } },
    grid: { top: 28, right: 12, bottom: 44, left: 48 },
    tooltip: { trigger: "axis" },
    legend: selected ? { show: false, selected } : { show: false },
    xAxis: { type: "category", data: ["Messages"] },
    yAxis: { type: "value", min: 0 },
    series: visibleRows.map((row, index) => ({
      name: row.sourceIp,
      type: "bar",
      barWidth: 18,
      ...(showDecal ? { itemStyle: { decal: sourceDecals[index] } } : {}),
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
  const [hiddenOutcomes, setHiddenOutcomes] = useState(() => new Set());
  const [hiddenSources, setHiddenSources] = useState(() => new Set());

  const visibleSourceRows = useMemo(
    () => (Array.isArray(sourceVolume.rows) ? sourceVolume.rows : []).slice(0, SOURCE_CHART_LIMIT),
    [sourceVolume.rows],
  );
  const outcomeSelected = useMemo(
    () =>
      Object.fromEntries(
        OUTCOME_ORDER.map((key) => [outcomeNames[key], !hiddenOutcomes.has(outcomeNames[key])]),
      ),
    [hiddenOutcomes],
  );
  const sourceSelected = useMemo(
    () =>
      Object.fromEntries(
        visibleSourceRows.map((row) => [row.sourceIp, !hiddenSources.has(row.sourceIp)]),
      ),
    [hiddenSources, visibleSourceRows],
  );

  const outcomeOption = useMemo(
    () => buildAlignmentOutcomeOption(alignment.buckets, outcomeSelected),
    [alignment.buckets, outcomeSelected],
  );
  const sourceOption = useMemo(
    () => buildSourceVolumeOption(visibleSourceRows, sourceSelected),
    [sourceSelected, visibleSourceRows],
  );

  const showSourceDecals = visibleSourceRows.length > 3;

  return (
    <section
      className="grid gap-6"
      data-v2-report-charts="alignment-and-source"
      aria-label="Report charts"
    >
      <div className="grid gap-2">
        <div
          className="flex flex-wrap gap-2"
          role="group"
          aria-label="Authentication outcome legend"
        >
          {OUTCOME_ORDER.map((key) => {
            const name = outcomeNames[key];
            const pressed = !hiddenOutcomes.has(name);
            return (
              <button
                key={key}
                type="button"
                aria-pressed={pressed}
                onClick={() => toggleSelection(setHiddenOutcomes, name)}
                className={legendButtonClass(pressed)}
              >
                <span
                  aria-hidden="true"
                  className="inline-block size-2.5 shrink-0 rounded-xs border border-border"
                  style={{ backgroundColor: outcomeSwatches[key] }}
                />
                <span>{name}</span>
              </button>
            );
          })}
        </div>
        <Suspense fallback={<ChartFallback label="Authentication outcome chart" />}>
          <Chart
            className="min-h-[15rem] w-full min-w-0"
            label="Authentication outcome chart"
            palette="outcome"
            option={outcomeOption}
          />
        </Suspense>
      </div>
      {sourceOption.series.length === 0 ? null : (
        <div className="grid gap-2">
          <p className="text-sm text-ink-soft">
            The source chart shows up to six sources. The table below lists all sources in these
            results.
          </p>
          <div
            className="flex flex-wrap gap-2"
            role="group"
            aria-label="Top sending sources legend"
          >
            {visibleSourceRows.map((row, index) => {
              const pressed = !hiddenSources.has(row.sourceIp);
              return (
                <button
                  key={row.sourceIp}
                  type="button"
                  aria-pressed={pressed}
                  onClick={() => toggleSelection(setHiddenSources, row.sourceIp)}
                  className={legendButtonClass(pressed)}
                >
                  <span
                    aria-hidden="true"
                    data-source-swatch={index}
                    className="inline-block size-3 shrink-0 rounded-xs border border-border"
                    style={{
                      backgroundColor: sourceSwatches[index],
                      ...(showSourceDecals ? sourceSwatchPatterns[index] : {}),
                    }}
                  />
                  <span className="font-mono">{row.sourceIp}</span>
                </button>
              );
            })}
          </div>
          <Suspense fallback={<ChartFallback label="Top sending sources chart" />}>
            <Chart
              className="min-h-[15rem] w-full min-w-0"
              label="Top sending sources chart"
              palette="identity"
              option={sourceOption}
            />
          </Suspense>
        </div>
      )}
    </section>
  );
}

function legendButtonClass(pressed) {
  const base =
    "inline-flex min-h-7 cursor-pointer items-center gap-1.5 rounded-sm border px-2.5 py-1 text-xs font-medium hover:bg-hover focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2";
  return pressed
    ? `${base} border-strong bg-surface text-ink`
    : `${base} border-border bg-canvas text-ink-soft line-through`;
}

function toggleSelection(setHidden, name) {
  setHidden((previous) => {
    const next = new Set(previous);
    if (next.has(name)) {
      next.delete(name);
    } else {
      next.add(name);
    }
    return next;
  });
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
