const RANGE_OPTIONS = [7, 30, 90];
const CHART_WIDTH = 720;
const CHART_HEIGHT = 240;
const PLOT_LEFT = 48;
const PLOT_RIGHT = 16;
const PLOT_TOP = 16;
const PLOT_BOTTOM = 32;

export default function ComplianceTrend({ points, rangeDays, onRangeChange }) {
  const plotWidth = CHART_WIDTH - PLOT_LEFT - PLOT_RIGHT;
  const plotHeight = CHART_HEIGHT - PLOT_TOP - PLOT_BOTTOM;
  const xStep = points.length > 1 ? plotWidth / (points.length - 1) : 0;
  const positionedPoints = points.map((point, index) => ({
    ...point,
    x:
      points.length === 1
        ? PLOT_LEFT + plotWidth / 2
        : PLOT_LEFT + index * xStep,
    y:
      point.alignedPassRate === null
        ? PLOT_TOP + plotHeight / 2
        : PLOT_TOP + plotHeight * (1 - point.alignedPassRate / 100),
  }));
  const lineSegments = buildLineSegments(positionedPoints);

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

      <svg
        aria-label="Compliance trend chart"
        role="img"
        viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}
        style={{ display: 'block', width: '100%', height: 'auto' }}
      >
        <line
          x1={PLOT_LEFT}
          x2={PLOT_LEFT}
          y1={PLOT_TOP}
          y2={PLOT_TOP + plotHeight}
          stroke="currentColor"
          opacity="0.45"
        />
        <line
          x1={PLOT_LEFT}
          x2={PLOT_LEFT + plotWidth}
          y1={PLOT_TOP + plotHeight}
          y2={PLOT_TOP + plotHeight}
          stroke="currentColor"
          opacity="0.45"
        />
        <text x="4" y={PLOT_TOP + 5} fill="currentColor" fontSize="12">
          100%
        </text>
        <text
          x="20"
          y={PLOT_TOP + plotHeight + 4}
          fill="currentColor"
          fontSize="12"
        >
          0%
        </text>

        {lineSegments.map((segment) => (
          <path
            key={segment.map(({ date }) => date).join(':')}
            d={segment
              .map(({ x, y }, index) => `${index === 0 ? 'M' : 'L'} ${x} ${y}`)
              .join(' ')}
            fill="none"
            stroke="currentColor"
            strokeWidth="3"
          />
        ))}

        {positionedPoints.map((point) =>
          point.gap ? (
            <g
              key={point.date}
              data-state="gap"
              aria-label={`${point.date}: No reports`}
            >
              <line
                x1={point.x - 4}
                x2={point.x + 4}
                y1={point.y - 4}
                y2={point.y + 4}
                stroke="currentColor"
                strokeWidth="2"
              />
              <line
                x1={point.x - 4}
                x2={point.x + 4}
                y1={point.y + 4}
                y2={point.y - 4}
                stroke="currentColor"
                strokeWidth="2"
              />
            </g>
          ) : (
            <circle
              key={point.date}
              cx={point.x}
              cy={point.y}
              r="4"
              fill="currentColor"
            >
              <title>
                {point.date}: {formatRate(point.alignedPassRate)} aligned
              </title>
            </circle>
          ),
        )}
      </svg>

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

function buildLineSegments(points) {
  const segments = [];
  let segment = [];

  for (const point of points) {
    if (point.gap || point.alignedPassRate === null) {
      if (segment.length > 0) segments.push(segment);
      segment = [];
      continue;
    }
    segment.push(point);
  }
  if (segment.length > 0) segments.push(segment);

  return segments;
}

function formatRate(rate) {
  return rate === null ? 'Not available' : `${rate.toFixed(1)}%`;
}
