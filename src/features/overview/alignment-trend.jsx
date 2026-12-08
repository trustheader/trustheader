const shortDay = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  timeZone: "UTC",
});
const number = new Intl.NumberFormat("en-GB");
const rate = new Intl.NumberFormat("en-GB", { maximumFractionDigits: 2 });

/** Daily evaluated alignment, with no interpolation across missing evidence. */
export default function AlignmentTrendPanel({ days = [], alignedPassRate }) {
  const points = days.flatMap((point, index) =>
    point.alignedPassRate === null
      ? []
      : [{ day: point.day, x: 5 + index * 10, y: 105 - point.alignedPassRate }],
  );
  return (
    <section
      className="min-w-0 border-y border-border bg-surface px-6 py-5"
      aria-labelledby="overview-trend-heading"
      data-overview-alignment-trend={days.length === 30 ? "daily" : undefined}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="font-mono text-2xs font-medium tracking-label text-ink-muted uppercase">
            Alignment trend
          </p>
          <h2 id="overview-trend-heading" className="text-md font-semibold text-ink">
            Aligned pass rate, all domains
          </h2>
          <p className="text-xs text-ink-muted">Last 30 UTC days · weighted by message count</p>
        </div>
        <div className="text-xs text-ink-muted">
          <span className="block font-mono text-xl font-semibold tabular-nums text-ink">
            {alignedPassRate === null ? "Unavailable" : `${rate.format(alignedPassRate)}%`}
          </span>
          Rolling 30-day aggregate
        </div>
      </div>

      {points.length === 0 ? (
        <p className="mt-5 border border-dashed border-border px-4 py-3 text-sm text-ink-muted">
          {days.length === 0
            ? "Daily alignment data is unavailable."
            : "No evaluated messages were stored for these report days."}
        </p>
      ) : (
        <figure className="mt-5">
          <div className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2">
            <div
              aria-hidden="true"
              className="flex h-28 flex-col justify-between font-mono text-2xs text-ink-muted"
            >
              <span>100%</span>
              <span>50%</span>
              <span>0%</span>
            </div>
            <svg
              role="img"
              aria-label={`Daily aligned pass rate. ${points.length} of 30 days have evaluated messages. Exact values follow in the data table.`}
              viewBox="0 0 300 110"
              preserveAspectRatio="none"
              className="h-28 w-full text-primary"
            >
              {[5, 55, 105].map((y) => (
                <line
                  key={y}
                  x1="0"
                  x2="300"
                  y1={y}
                  y2={y}
                  className="stroke-border-strong"
                  vectorEffect="non-scaling-stroke"
                />
              ))}
              {points.map(({ day, x, y }, index) => {
                const previous = points[index - 1];
                return (
                  <g key={day}>
                    {previous && previous.x + 10 === x ? (
                      <line
                        x1={previous.x}
                        y1={previous.y}
                        x2={x}
                        y2={y}
                        stroke="currentColor"
                        strokeWidth="2"
                        vectorEffect="non-scaling-stroke"
                      />
                    ) : null}
                    <circle
                      cx={x}
                      cy={y}
                      r="1.5"
                      fill="currentColor"
                      data-overview-alignment-day={day}
                    />
                  </g>
                );
              })}
            </svg>
            <div
              aria-hidden="true"
              className="col-start-2 flex justify-between font-mono text-2xs text-ink-muted"
            >
              <span>{shortDay.format(new Date(days[0].day))}</span>
              <span>{shortDay.format(new Date(days.at(-1).day))}</span>
            </div>
          </div>
          <figcaption className="mt-3 text-xs text-ink-muted">
            Each report counts towards the UTC day its period started. Gaps mean no evaluated
            messages, not 0% alignment.
          </figcaption>
        </figure>
      )}
      {points.length > 0 ? (
        <details className="mt-3 border-t border-border pt-3">
          <summary className="w-fit cursor-pointer text-sm font-semibold text-primary underline focus-visible:outline-3 focus-visible:outline-ring focus-visible:outline-offset-3">
            View daily alignment data
          </summary>
          <table
            aria-label="Daily alignment data"
            className="mt-2 w-full table-fixed text-left text-xs"
          >
            <thead>
              <tr className="border-b border-border">
                <th scope="col" className="py-2">
                  Date (UTC)
                </th>
                <th scope="col">Evaluated messages</th>
                <th scope="col">Aligned pass rate</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border font-mono tabular-nums">
              {days.map(({ day, evaluatedMessages, alignedPassRate: dailyRate }) => (
                <tr key={day}>
                  <th scope="row" className="py-2 font-normal">
                    <time dateTime={day}>{day}</time>
                  </th>
                  <td>{number.format(evaluatedMessages)}</td>
                  <td>{dailyRate === null ? "No data" : `${rate.format(dailyRate)}%`}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      ) : null}
    </section>
  );
}
