import {
  type DueExportPeriod,
  type ExportCadence,
  type ExportPeriod,
  type ExportSchedule,
  type ExportScope,
  isExportArtifactKind,
} from "./types";

const DOMAIN_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const UTC_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u;
const UTC_TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/u;
const MAX_DAILY_INTERVAL = 31;
const MAX_CALENDAR_INTERVAL = 12;
const CHANNEL_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;

export function validateExportScope(scope: ExportScope): ExportScope {
  const kind: string = scope.kind;
  if (kind === "all-domains") return { kind: "all-domains" };
  if (kind !== "policy-domain") {
    throw new Error("export scope kind is invalid");
  }
  if (!("policyDomain" in scope) || typeof scope.policyDomain !== "string") {
    throw new Error("export policy domain is invalid");
  }
  const policyDomain = normalizedDomain(scope.policyDomain);
  if (policyDomain === null) {
    throw new Error("export policy domain is invalid");
  }
  return { kind: "policy-domain", policyDomain };
}

export function validateExportCadence(cadence: ExportCadence): ExportCadence {
  const unit: string = cadence.unit;
  if (
    (unit !== "day" && unit !== "week" && unit !== "month") ||
    !Number.isSafeInteger(cadence.interval) ||
    cadence.interval < 1
  ) {
    throw new Error("export cadence interval is invalid");
  }
  if (!UTC_TIME.test(cadence.atUtc)) {
    throw new Error("export cadence atUtc is invalid");
  }

  if (unit === "day") {
    if (cadence.interval > MAX_DAILY_INTERVAL) {
      throw new Error("export daily cadence interval is invalid");
    }
    if ("weekday" in cadence || "dayOfMonth" in cadence) {
      throw new Error("export daily cadence has unexpected calendar field");
    }
    return {
      unit: "day",
      interval: cadence.interval,
      atUtc: cadence.atUtc,
    };
  }

  if (cadence.interval > MAX_CALENDAR_INTERVAL) {
    throw new Error("export calendar cadence interval is invalid");
  }
  if (unit === "week") {
    const weekday = cadence.weekday;
    if (!safeInteger(weekday) || weekday < 0 || weekday > 6 || "dayOfMonth" in cadence) {
      throw new Error("export weekday is invalid");
    }
    return {
      unit: "week",
      interval: cadence.interval,
      weekday,
      atUtc: cadence.atUtc,
    };
  }

  const dayOfMonth = cadence.dayOfMonth;
  if (!safeInteger(dayOfMonth) || dayOfMonth < 1 || dayOfMonth > 28 || "weekday" in cadence) {
    throw new Error("export dayOfMonth is invalid");
  }
  return {
    unit: "month",
    interval: cadence.interval,
    dayOfMonth,
    atUtc: cadence.atUtc,
  };
}

export function validateExportSchedule(schedule: ExportSchedule): ExportSchedule {
  const scheduleId = requiredValue(schedule.scheduleId, "export schedule ID");
  const tenantId = requiredValue(schedule.tenantId, "export schedule tenant ID");
  const scope = validateExportScope(schedule.scope);
  const cadence = validateExportCadence(schedule.cadence);
  const outputFormat = schedule.outputFormat;
  if (outputFormat !== undefined && !isExportArtifactKind(outputFormat)) {
    throw new Error("export output format is invalid");
  }
  const anchorAt = canonicalUtcInstant(schedule.anchorAt, "export anchorAt");
  const anchorDate = utcDate(anchorAt);
  if (anchorDate.getUTCSeconds() !== 0 || anchorDate.getUTCMilliseconds() !== 0) {
    throw new Error("export anchorAt must align to a whole minute");
  }
  if (typeof schedule.enabled !== "boolean") {
    throw new Error("export schedule enabled flag is invalid");
  }
  if (
    schedule.emailChannelId !== null &&
    (typeof schedule.emailChannelId !== "string" || !CHANNEL_ID.test(schedule.emailChannelId))
  ) {
    throw new Error("export email channel ID is invalid");
  }
  if (timeOfDay(anchorAt) !== cadence.atUtc) {
    throw new Error("export anchorAt time does not match cadence atUtc");
  }
  if (cadence.unit === "week" && anchorDayOfWeek(anchorAt) !== cadence.weekday) {
    throw new Error("export anchorAt weekday does not match cadence weekday");
  }
  if (cadence.unit === "month" && anchorDate.getUTCDate() !== cadence.dayOfMonth) {
    throw new Error("export anchorAt dayOfMonth does not match cadence dayOfMonth");
  }

  const lastCompletedPeriodEnd =
    schedule.lastCompletedPeriodEnd === null
      ? null
      : canonicalUtcInstant(schedule.lastCompletedPeriodEnd, "export lastCompletedPeriodEnd");
  if (
    lastCompletedPeriodEnd !== null &&
    (Date.parse(lastCompletedPeriodEnd) <= Date.parse(anchorAt) ||
      !isCadenceBoundary(lastCompletedPeriodEnd, anchorAt, cadence))
  ) {
    throw new Error("export lastCompletedPeriodEnd is not a cadence boundary");
  }

  return {
    scheduleId,
    tenantId,
    scope,
    cadence,
    anchorAt,
    enabled: schedule.enabled,
    lastCompletedPeriodEnd,
    emailChannelId: schedule.emailChannelId,
    ...(outputFormat === undefined ? {} : { outputFormat }),
  };
}

/**
 * Returns the first complete period not yet committed. If a deployment misses
 * several cron ticks, the next invocation receives the oldest period first;
 * it never silently jumps to the newest period.
 */
export function calculateDueExportPeriod(
  schedule: ExportSchedule,
  now = new Date(),
): DueExportPeriod | null {
  const validated = validateExportSchedule(schedule);
  if (!validated.enabled) return null;
  if (!Number.isFinite(now.getTime())) throw new Error("export clock time is invalid");

  const start = validated.lastCompletedPeriodEnd ?? validated.anchorAt;
  const end = advanceBoundary(start, validated.cadence);
  if (Date.parse(end) > now.getTime()) return null;
  const period: ExportPeriod = {
    key: `${start}/${end}`,
    start,
    end,
  };
  return { period, nextDueAt: end };
}

export function nextExportDueAt(schedule: ExportSchedule): string | null {
  const validated = validateExportSchedule(schedule);
  if (!validated.enabled) return null;
  const start = validated.lastCompletedPeriodEnd ?? validated.anchorAt;
  return advanceBoundary(start, validated.cadence);
}

export function canonicalExportPeriod(period: ExportPeriod): ExportPeriod {
  const start = canonicalUtcInstant(period.start, "export period start");
  const end = canonicalUtcInstant(period.end, "export period end");
  if (Date.parse(start) >= Date.parse(end)) {
    throw new Error("export period must have a positive duration");
  }
  const key = `${start}/${end}`;
  if (period.key !== key) throw new Error("export period key is invalid");
  return { key, start, end };
}

export function previousExportPeriod(schedule: ExportSchedule, period: ExportPeriod): ExportPeriod {
  const validated = validateExportSchedule(schedule);
  const canonical = canonicalExportPeriod(period);
  const start = retreatBoundary(canonical.start, validated.cadence);
  return { key: `${start}/${canonical.start}`, start, end: canonical.start };
}

export function scopeLabel(scope: ExportScope): string {
  const validated = validateExportScope(scope);
  return validated.kind === "all-domains" ? "all monitored domains" : validated.policyDomain;
}

function advanceBoundary(boundary: string, cadence: ExportCadence): string {
  const date = utcDate(boundary);
  if (cadence.unit === "day") {
    date.setUTCDate(date.getUTCDate() + cadence.interval);
  } else if (cadence.unit === "week") {
    date.setUTCDate(date.getUTCDate() + cadence.interval * 7);
  } else {
    const monthIndex = date.getUTCFullYear() * 12 + date.getUTCMonth();
    const nextMonthIndex = monthIndex + cadence.interval;
    const year = Math.floor(nextMonthIndex / 12);
    const month = nextMonthIndex % 12;
    return new Date(
      Date.UTC(year, month, cadence.dayOfMonth, date.getUTCHours(), date.getUTCMinutes(), 0, 0),
    ).toISOString();
  }
  return date.toISOString();
}

function retreatBoundary(boundary: string, cadence: ExportCadence): string {
  const date = utcDate(boundary);
  if (cadence.unit === "day") {
    date.setUTCDate(date.getUTCDate() - cadence.interval);
  } else if (cadence.unit === "week") {
    date.setUTCDate(date.getUTCDate() - cadence.interval * 7);
  } else {
    const monthIndex = date.getUTCFullYear() * 12 + date.getUTCMonth();
    const previousMonthIndex = monthIndex - cadence.interval;
    const year = Math.floor(previousMonthIndex / 12);
    const month = ((previousMonthIndex % 12) + 12) % 12;
    return new Date(
      Date.UTC(year, month, cadence.dayOfMonth, date.getUTCHours(), date.getUTCMinutes(), 0, 0),
    ).toISOString();
  }
  return date.toISOString();
}

function isCadenceBoundary(candidate: string, anchor: string, cadence: ExportCadence): boolean {
  const candidateDate = utcDate(candidate);
  const anchorDate = utcDate(anchor);
  if (timeOfDay(candidate) !== cadence.atUtc) return false;
  if (cadence.unit === "day") {
    const elapsedDays =
      Date.UTC(
        candidateDate.getUTCFullYear(),
        candidateDate.getUTCMonth(),
        candidateDate.getUTCDate(),
      ) - Date.UTC(anchorDate.getUTCFullYear(), anchorDate.getUTCMonth(), anchorDate.getUTCDate());
    return elapsedDays % (cadence.interval * 86_400_000) === 0;
  }
  if (cadence.unit === "week") {
    const elapsedDays =
      (Date.UTC(
        candidateDate.getUTCFullYear(),
        candidateDate.getUTCMonth(),
        candidateDate.getUTCDate(),
      ) -
        Date.UTC(anchorDate.getUTCFullYear(), anchorDate.getUTCMonth(), anchorDate.getUTCDate())) /
      86_400_000;
    return elapsedDays >= 0 && elapsedDays % (cadence.interval * 7) === 0;
  }
  const anchorMonth = anchorDate.getUTCFullYear() * 12 + anchorDate.getUTCMonth();
  const candidateMonth = candidateDate.getUTCFullYear() * 12 + candidateDate.getUTCMonth();
  return (
    candidateDate.getUTCDate() === cadence.dayOfMonth &&
    candidateMonth >= anchorMonth &&
    (candidateMonth - anchorMonth) % cadence.interval === 0
  );
}

function normalizedDomain(value: string): string | null {
  const domain = value.trim().toLowerCase();
  if (domain.length === 0 || domain.length > 253) return null;
  return domain.split(".").every((label) => DOMAIN_LABEL.test(label)) ? domain : null;
}

function canonicalUtcInstant(value: string, label: string): string {
  if (!UTC_INSTANT.test(value)) throw new Error(`${label} is invalid`);
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) throw new Error(`${label} is invalid`);
  const canonical = new Date(milliseconds).toISOString();
  const withoutMilliseconds = canonical.replace(".000Z", "Z");
  if (value !== canonical && value !== withoutMilliseconds) {
    const fractional = /^(.*\.)(\d{1,3})Z$/u.exec(value);
    const fractionPrefix = fractional?.[1];
    const fraction = fractional?.[2];
    if (fractionPrefix === undefined || fraction === undefined) {
      throw new Error(`${label} is invalid`);
    }
    if (canonical !== `${fractionPrefix}${fraction.padEnd(3, "0")}Z`) {
      throw new Error(`${label} is invalid`);
    }
  }
  return canonical;
}

function requiredValue(value: string, label: string): string {
  const normalized = value.trim();
  if (normalized.length === 0) throw new Error(`${label} is invalid`);
  return normalized;
}

function utcDate(value: string): Date {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error("export date is invalid");
  return date;
}

function timeOfDay(value: string): string {
  const date = utcDate(value);
  return `${String(date.getUTCHours()).padStart(2, "0")}:${String(date.getUTCMinutes()).padStart(
    2,
    "0",
  )}`;
}

function anchorDayOfWeek(value: string): number {
  return utcDate(value).getUTCDay();
}

function safeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value);
}
