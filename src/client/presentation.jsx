/**
 * Operator timestamp contract: absolute UTC, minute precision, English abbreviated month.
 * Timestamp elements retain the machine-readable source value for inspection and assistive tools.
 */
const UTC_MONTHS = Object.freeze([
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
]);

function twoDigits(value) {
  return String(value).padStart(2, "0");
}

export function formatOperatorTimestamp(value) {
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) return String(value);

  const day = twoDigits(date.getUTCDate());
  const month = UTC_MONTHS[date.getUTCMonth()];
  const year = String(date.getUTCFullYear()).padStart(4, "0");
  const hour = twoDigits(date.getUTCHours());
  const minute = twoDigits(date.getUTCMinutes());
  return `${day} ${month} ${year}, ${hour}:${minute} UTC`;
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
