import { useId, useState } from "react";

const shortDay = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  timeZone: "UTC",
});
const number = new Intl.NumberFormat("en-GB");
const rate = new Intl.NumberFormat("en-GB", { maximumFractionDigits: 2 });

/** Daily evaluated alignment, with no interpolation across missing evidence. */
export default function AlignmentTrendPanel({
  days = [],
  alignedPassRate,
  messageVolume,
  sendingSources,
}) {
  const [volume, setVolume] = useState(false);
  const fill = useId();
  // Even tick bounds keep the middle grid line on a whole message.
  const max = volume
    ? 2 * Math.ceil(Math.max(1, ...days.map((point) => point.evaluatedMessages)) / 2)
    : 100;
  const formatValue = (value) => (volume ? number.format(value) : `${rate.format(value)}%`);
  const points = days.flatMap((point, index) =>
    point.alignedPassRate === null
      ? []
      : [
          {
            day: point.day,
            x: 5 + index * 10,
            y: 105 - (volume ? (point.evaluatedMessages / max) * 100 : point.alignedPassRate),
            value: volume ? point.evaluatedMessages : point.alignedPassRate,
          },
        ],
  );
  return (
    <section
      className="min-w-0"
      aria-labelledby="overview-trend-heading"
      data-overview-alignment-trend={days.length === 30 ? "daily" : undefined}
    >
      <div className="report-headline">
        <div>
          <h2 id="overview-trend-heading" className="text-lg font-semibold">
            {volume ? "Messages observed, all domains" : "Aligned pass rate, all domains"}
          </h2>
          <p className="report-value">
            {volume ? (
              number.format(messageVolume)
            ) : alignedPassRate === null ? (
              <span className="text-2xl">Unavailable</span>
            ) : (
              <>
                {rate.format(alignedPassRate)}
                <span>%</span>
              </>
            )}
          </p>
          <p className="text-sm">Rolling 30-day aggregate</p>
        </div>
        {points.length > 0 && (
          <div className="report-measures" role="group" aria-label="Message breakdown">
            <button type="button" aria-pressed={!volume} onClick={() => setVolume(false)}>
              Alignment
            </button>
            <button type="button" aria-pressed={volume} onClick={() => setVolume(true)}>
              Volume
            </button>
          </div>
        )}
      </div>
      <div className="flex flex-wrap justify-between gap-2 border-b border-border py-3 text-md text-ink-soft">
        <span>
          {number.format(sendingSources)} sending {sendingSources === 1 ? "source" : "sources"}
        </span>
        <span>
          {volume ? "Daily evaluated messages" : "Last 30 UTC days · weighted by message count"}
        </span>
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
              className="flex h-44 flex-col justify-between text-xs text-ink-muted"
            >
              <span>{formatValue(max)}</span>
              <span>{formatValue(max / 2)}</span>
              <span>{formatValue(0)}</span>
            </div>
            <svg
              role="img"
              aria-label={`${volume ? "Daily evaluated messages" : "Daily aligned pass rate"}. ${points.length} of 30 days have evaluated messages. Exact values follow in the data table.`}
              viewBox="0 0 300 110"
              preserveAspectRatio="none"
              className="h-44 w-full text-primary"
            >
              <defs>
                <linearGradient id={fill} x1="0%" x2="0%" y1="0%" y2="100%">
                  <stop stopColor="currentColor" />
                  <stop offset="1" stopColor="currentColor" stopOpacity=".68" />
                </linearGradient>
              </defs>
              {[5, 55, 105].map((y) => (
                <line
                  key={y}
                  x1="0"
                  x2="300"
                  y1={y}
                  y2={y}
                  className="stroke-border"
                  vectorEffect="non-scaling-stroke"
                />
              ))}
              {points.map(({ day, x, y, value }, index) => {
                const previous = points[index - 1];
                return (
                  <g key={day}>
                    <title>
                      {shortDay.format(new Date(day))} · {formatValue(value)}
                    </title>
                    <rect
                      x={x - 3.5}
                      y={y}
                      width="7"
                      height={105 - y}
                      rx="1"
                      fill={`url(#${fill})`}
                    />
                    {!volume && previous && previous.x + 10 === x ? (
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
          <figcaption className="mt-3 text-sm text-ink-muted">
            Each report counts towards the UTC day its period started.{" "}
            {volume
              ? "Daily counts include evaluated messages only. The aggregate also includes other observed messages."
              : "Gaps mean no evaluated messages, not 0% alignment."}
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
            className="mt-2 w-full table-fixed text-left text-sm wrap-anywhere [&_th]:px-1 [&_td]:px-1"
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
