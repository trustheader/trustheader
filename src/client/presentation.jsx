/**
 * Operator timestamp contract: absolute UTC, minute precision, English abbreviated month.
 * Timestamp elements retain the machine-readable source value for inspection and assistive tools.
 */
const timestampFormatter = new Intl.DateTimeFormat("en-GB", {
  day: "2-digit",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
  timeZone: "UTC",
});

export function formatOperatorTimestamp(value) {
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? String(value) : `${timestampFormatter.format(date)} UTC`;
}

export function Timestamp({ value, className = undefined }) {
  return (
    <time
      className={className}
      dateTime={value}
      data-presentation="timestamp"
      title={formatOperatorTimestamp(value)}
    >
      {formatOperatorTimestamp(value)}
    </time>
  );
}

export function formatAssessmentScore(value, { signed = false } = {}) {
  const rounded = Math.round(value);
  return `${signed && rounded > 0 ? "+" : ""}${rounded.toLocaleString("en-GB")}`;
}
