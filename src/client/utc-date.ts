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

/** Format a calendar day without implying a time of day. */
export function utcDate(value: string | number | Date): string {
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) return String(value);
  const day = String(date.getUTCDate()).padStart(2, "0");
  const month = UTC_MONTHS[date.getUTCMonth()];
  const year = String(date.getUTCFullYear()).padStart(4, "0");
  return `${day} ${month} ${year}`;
}

/** TLS report periods are expressed in Unix seconds. */
export function formatPeriod(start: number, end: number): string {
  return `${utcDate(start * 1000)} - ${utcDate(end * 1000)} UTC`;
}
