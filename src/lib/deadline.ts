export const SHANGHAI_TIME_ZONE = "Asia/Shanghai";
export const SHANGHAI_OFFSET_HOURS = 8;

export type DeadlineUrgency = "expired" | "critical" | "soon" | "upcoming" | "later";

export type DeadlineStatus = {
  deadlineIso: string;
  remainingMs: number;
  isExpired: boolean;
  daysRemaining: number;
  hoursRemaining: number;
  minutesRemaining: number;
  urgency: DeadlineUrgency;
  label: string;
  formattedBeijing: string;
};

const DATE_ONLY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const LOCAL_DATETIME_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;
const EXPLICIT_OFFSET_PATTERN = /(?:Z|[+-]\d{2}:\d{2})$/i;

const shanghaiDateTimeFormatter = new Intl.DateTimeFormat("zh-CN", {
  timeZone: SHANGHAI_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

const shanghaiDateFormatter = new Intl.DateTimeFormat("zh-CN", {
  timeZone: SHANGHAI_TIME_ZONE,
  year: "numeric",
  month: "short",
  day: "numeric",
});

const shanghaiPartsFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: SHANGHAI_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

function readShanghaiParts(date: Date) {
  const parts = Object.fromEntries(
    shanghaiPartsFormatter
      .formatToParts(date)
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, part.value]),
  ) as Record<"year" | "month" | "day" | "hour" | "minute" | "second", string>;
  return parts;
}

function toTimestampMs(value: string | Date | null | undefined): number | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  const ms = date.getTime();
  return Number.isNaN(ms) ? null : ms;
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return false;
  }
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

/**
 * Parses a date or datetime string as Asia/Shanghai wall-clock time unless an explicit
 * timezone offset is already present. Date-only deadlines map to 23:59:59+08:00 so they
 * never expire prematurely before the Shanghai calendar day ends.
 */
export function parseShanghaiDateTimeInput(
  value: string,
  role: "start" | "deadline" = "deadline",
): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;

  // Reject overflowed calendar dates such as 2026-02-30 (both naive and with explicit offsets).
  const datePrefix = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})(?:$|T)/);
  if (datePrefix) {
    const year = Number(datePrefix[1]);
    const month = Number(datePrefix[2]);
    const day = Number(datePrefix[3]);
    if (!isValidCalendarDate(year, month, day)) {
      return null;
    }
  }

  let candidate = trimmed;
  if (DATE_ONLY_PATTERN.test(trimmed)) {
    candidate =
      role === "start" ? `${trimmed}T00:00:00+08:00` : `${trimmed}T23:59:59+08:00`;
  } else if (
    LOCAL_DATETIME_PATTERN.test(trimmed) &&
    !EXPLICIT_OFFSET_PATTERN.test(trimmed)
  ) {
    const hasSeconds = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/.test(trimmed);
    candidate = hasSeconds ? `${trimmed}+08:00` : `${trimmed}:00+08:00`;
  }

  const parsed = new Date(candidate);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }

  return parsed.toISOString();
}

export function formatShanghaiDateTimeLocal(iso: string | null): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const parts = readShanghaiParts(date);
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

export function formatShanghaiDateTime(iso: string): string {
  return shanghaiDateTimeFormatter.format(new Date(iso));
}

export function formatShanghaiDate(iso: string): string {
  return shanghaiDateFormatter.format(new Date(iso));
}

export function getShanghaiCalendarDate(value: string | Date): string {
  const date = value instanceof Date ? value : new Date(value);
  const parts = readShanghaiParts(date);
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export function isValidTimeRange(
  startsAt: string | Date | null | undefined,
  deadlineAt: string | Date | null | undefined,
): boolean {
  const startMs = toTimestampMs(startsAt);
  const deadlineMs = toTimestampMs(deadlineAt);
  if (startMs === null || deadlineMs === null) return true;
  return startMs <= deadlineMs;
}

export function isPastDeadline(iso: string, now: Date = new Date()): boolean {
  const deadlineMs = toTimestampMs(iso);
  if (deadlineMs === null) return false;
  return deadlineMs < now.getTime();
}

export function getDeadlineStatus(
  deadlineAt: string | Date,
  now: Date = new Date(),
): DeadlineStatus {
  const deadline = deadlineAt instanceof Date ? deadlineAt : new Date(deadlineAt);
  const remainingMs = deadline.getTime() - now.getTime();
  const formattedBeijing = shanghaiDateTimeFormatter.format(deadline);

  if (remainingMs < 0) {
    return {
      deadlineIso: deadline.toISOString(),
      remainingMs,
      isExpired: true,
      daysRemaining: 0,
      hoursRemaining: 0,
      minutesRemaining: 0,
      urgency: "expired",
      label: "已截止",
      formattedBeijing,
    };
  }

  const totalMinutes = Math.floor(remainingMs / 60_000);
  const daysRemaining = Math.floor(totalMinutes / (60 * 24));
  const hoursRemaining = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutesRemaining = totalMinutes % 60;

  let urgency: DeadlineUrgency;
  if (remainingMs <= 48 * 3_600_000) {
    urgency = "critical";
  } else if (remainingMs <= 7 * 86_400_000) {
    urgency = "soon";
  } else if (remainingMs <= 30 * 86_400_000) {
    urgency = "upcoming";
  } else {
    urgency = "later";
  }

  let label: string;
  if (daysRemaining > 0) {
    label = `剩余 ${daysRemaining} 天 ${hoursRemaining} 小时`;
  } else if (hoursRemaining > 0) {
    label = `仅剩 ${hoursRemaining} 小时 ${minutesRemaining} 分`;
  } else if (minutesRemaining > 0) {
    label = `仅剩 ${minutesRemaining} 分钟`;
  } else {
    label = "不足 1 分钟";
  }

  return {
    deadlineIso: deadline.toISOString(),
    remainingMs,
    isExpired: false,
    daysRemaining,
    hoursRemaining,
    minutesRemaining,
    urgency,
    label,
    formattedBeijing,
  };
}
