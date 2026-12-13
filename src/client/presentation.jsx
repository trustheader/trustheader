import { utcDate } from "./utc-date.ts";

/**
 * Operator timestamp contract: absolute UTC, minute precision, English abbreviated month.
 * Timestamp elements retain the machine-readable source value for inspection and assistive tools.
 */
function twoDigits(value) {
  return String(value).padStart(2, "0");
}

export function formatOperatorTimestamp(value) {
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) return String(value);

  const hour = twoDigits(date.getUTCHours());
  const minute = twoDigits(date.getUTCMinutes());
  return `${utcDate(date)}, ${hour}:${minute} UTC`;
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
