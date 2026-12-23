/** Decode the quiet-since value for chat, omitting it for other event types. */
export function noReportQuietSince(eventType: string, detail: string | null): string | null {
  if (eventType !== "no-report") return null;
  if (detail === null || detail.length > 16_384) return "Unavailable";
  try {
    const parsed: unknown = JSON.parse(detail);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      return "Unavailable";
    const value = (parsed as Record<string, unknown>).lastQualifyingReceivedAt;
    if (typeof value !== "string") return "Unavailable";
    const timestamp = Date.parse(value);
    return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : "Unavailable";
  } catch {
    return "Unavailable";
  }
}
