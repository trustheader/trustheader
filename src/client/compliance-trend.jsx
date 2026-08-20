import { lazy, Suspense } from 'react';

const Chart = lazy(() =>
  import('./chart.jsx').then((module) => ({ default: module.Chart })),
);

const RANGE_OPTIONS = [7, 30, 90];

export default function ComplianceTrend({ points, rangeDays, onRangeChange }) {
  return (
    <section
      className="compliance-trend"
      aria-labelledby="compliance-trend-heading"
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'baseline',
          justifyContent: 'space-between',
          gap: '1rem',
          flexWrap: 'wrap',
        }}
      >
        <h2 id="compliance-trend-heading">Compliance trend</h2>
        <label>
          Reporting range{' '}
          <select
            aria-label="Compliance trend reporting range"
            value={rangeDays}
            onChange={(event) => onRangeChange(Number(event.target.value))}
            style={{
              color: 'currentColor',
              background: 'transparent',
              border: '1px solid currentColor',
              borderRadius: '0.25rem',
              padding: '0.25rem',
            }}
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
            className="chart compliance-trend-chart chart-loading"
            role="img"
            aria-label="Compliance trend chart"
            aria-busy="true"
          >
            Loading compliance trend chart…
          </div>
        }
      >
        <Chart
          className="compliance-trend-chart"
          label="Compliance trend chart"
          option={buildComplianceTrendOption(points)}
        />
      </Suspense>

      <div
        className="table-scroll"
        tabIndex="0"
        aria-label="Scrollable daily results table"
      >
        <table>
          <caption>Daily aligned authentication results</caption>
          <thead>
            <tr>
              <th scope="col">Date</th>
              <th scope="col">Aligned pass rate</th>
              <th scope="col">Aligned messages</th>
              <th scope="col">Total messages</th>
            </tr>
          </thead>
          <tbody>
            {points.map((point) => (
              <tr key={point.date} data-state={point.gap ? 'gap' : 'reported'}>
                <th scope="row">{point.date}</th>
                {point.gap ? (
                  <td colSpan="3">No reports</td>
                ) : (
                  <>
                    <td>{formatRate(point.alignedPassRate)}</td>
                    <td>{point.alignedPassMessages}</td>
                    <td>{point.totalMessages}</td>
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
    tooltip: { trigger: 'axis', valueFormatter: (value) => `${value}%` },
    xAxis: {
      type: 'category',
      boundaryGap: false,
      data: points.map(({ date }) => date),
    },
    yAxis: {
      type: 'value',
      min: 0,
      max: 100,
      axisLabel: { formatter: '{value}%' },
    },
    series: [
      {
        name: 'Aligned pass rate',
        type: 'line',
        connectNulls: false,
        showSymbol: true,
        data: points.map((point) => (point.gap ? null : point.alignedPassRate)),
      },
    ],
  };
}

function formatRate(rate) {
  return rate === null ? 'Not available' : `${rate.toFixed(1)}%`;
}
