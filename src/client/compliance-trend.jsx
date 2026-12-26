import { utcDate } from "./utc-date.ts";
import { lazy, Suspense, useMemo } from "react";

const Chart = lazy(() => import("./chart.jsx").then((module) => ({ default: module.Chart })));

const RANGE_OPTIONS = [7, 30, 90];

export default function ComplianceTrend({ points, rangeDays, onRangeChange }) {
  const trendOption = useMemo(() => buildComplianceTrendOption(points), [points]);
  return (
    <section
      className="w-full max-w-full min-w-0 border-b border-border bg-surface"
      aria-labelledby="compliance-trend-heading"
    >
      <div className="flex flex-wrap items-baseline gap-3 border-b border-border px-6 py-3">
        <h2 className="m-0 text-md font-semibold text-ink" id="compliance-trend-heading">
          Compliance trend
        </h2>
        <span className="text-sm text-ink-muted">
          Count-weighted aligned pass rate for the selected domain.
        </span>
        <label className="ml-auto inline-flex items-baseline gap-2 text-xs text-ink-muted">
          <span>Reporting range</span>
          <select
            aria-label="Compliance trend reporting range"
            className="h-7 min-h-0 min-w-32 rounded-md border border-border bg-canvas px-2 py-0 font-mono text-xs text-ink focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-1 focus-visible:outline-ring"
            value={rangeDays}
            onChange={(event) => onRangeChange(Number(event.target.value))}
          >
            {RANGE_OPTIONS.map((days) => (
              <option key={days} value={days}>
                {days} days
              </option>
            ))}
          </select>
        </label>
      </div>

      <Suspense
        fallback={
          <div
            className="compliance-trend-chart mx-3 mt-1 mb-3 grid min-h-[15rem] w-auto min-w-0 place-items-center rounded-md bg-canvas text-xs text-ink-muted"
            role="img"
            aria-label="Compliance trend chart"
            aria-busy="true"
          >
            Loading compliance trend chart…
          </div>
        }
      >
        <Chart
          className="compliance-trend-chart mx-3 mt-1 mb-3 min-h-[15rem] w-auto min-w-0"
          label="Compliance trend chart"
          palette="accent"
          option={trendOption}
        />
      </Suspense>

      <div
        className="w-full max-w-full min-w-0 overflow-x-auto focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
        role="region"
        tabIndex={0}
        aria-label="Scrollable daily results table"
      >
        <table className="w-full min-w-[38rem] border-collapse text-sm text-ink-soft">
          <caption className="sr-only">Daily aligned authentication results</caption>
          <thead className="text-left text-xs font-medium text-ink-muted">
            <tr>
              <th className="h-8 border-b border-border px-2 text-left" scope="col">
                Date
              </th>
              <th className="h-8 border-b border-border px-2 text-left" scope="col">
                Aligned pass rate
              </th>
              <th className="h-8 border-b border-border px-2 text-left" scope="col">
                Aligned messages
              </th>
              <th className="h-8 border-b border-border px-2 text-left" scope="col">
                Total messages
              </th>
            </tr>
          </thead>
          <tbody>
            {points.map((point) => (
              <tr
                className="border-b border-border last:border-0"
                key={point.date}
                data-state={point.gap ? "gap" : "reported"}
              >
                <th
                  className="h-9 px-2 text-left align-top font-mono text-sm font-medium tabular-nums text-ink"
                  scope="row"
                >
                  <time dateTime={point.date}>{utcDate(point.date)} UTC</time>
                </th>
                {point.gap ? (
                  <td className="h-9 px-2 text-left align-top text-sm text-ink-soft" colSpan={3}>
                    No reports
                  </td>
                ) : (
                  <>
                    <td className="h-9 px-2 text-left align-top font-mono text-sm tabular-nums text-ink">
                      {formatRate(point.alignedPassRate)}
                    </td>
                    <td className="h-9 px-2 text-left align-top font-mono text-sm tabular-nums text-ink">
                      {point.alignedPassMessages}
                    </td>
                    <td className="h-9 px-2 text-left align-top font-mono text-sm tabular-nums text-ink">
                      {point.totalMessages}
                    </td>
                  </>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

export function buildComplianceTrendOption(points) {
  return {
    animationDuration: 200,
    grid: { top: 12, right: 12, bottom: 28, left: 48 },
    tooltip: { trigger: "axis", valueFormatter: (value) => `${value}%` },
    xAxis: {
      type: "category",
      boundaryGap: false,
      data: points.map(({ date }) => date),
    },
    yAxis: {
      type: "value",
      min: 0,
      max: 100,
      axisLabel: { formatter: "{value}%" },
    },
    series: [
      {
        name: "Aligned pass rate",
        type: "line",
        connectNulls: false,
        showSymbol: true,
        areaStyle: { opacity: 0.08 },
        data: points.map((point) => (point.gap ? null : point.alignedPassRate)),
      },
    ],
  };
}

function formatRate(rate) {
  return rate === null ? "Not available" : `${rate.toFixed(1)}%`;
}
