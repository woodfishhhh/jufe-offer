import { formatShanghaiDateTime } from "@/lib/deadline";
import type { ResourceDto } from "@/lib/resources";

const MAX_ICS_LINE_OCTETS = 75;
const ONE_HOUR_MS = 60 * 60 * 1000;

/**
 * Escapes RFC 5545 §3.3.11 TEXT values and strips disallowed control characters.
 */
export function escapeIcsText(value: string): string {
  return value
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\n/g, "\\n");
}

/**
 * Folds a single RFC 5545 content line so every physical line is <= 75 UTF-8 octets
 * without ever splitting a multi-byte UTF-8 character or surrogate pair.
 */
export function foldIcsLine(line: string): string {
  const cleanLine = line.replace(/\r|\n/g, "");
  if (Buffer.byteLength(cleanLine, "utf8") <= MAX_ICS_LINE_OCTETS) {
    return cleanLine;
  }

  const segments: string[] = [];
  let current = "";
  let currentOctets = 0;
  let limit = MAX_ICS_LINE_OCTETS;

  for (const char of cleanLine) {
    const charOctets = Buffer.byteLength(char, "utf8");
    if (currentOctets + charOctets > limit && current.length > 0) {
      segments.push(current);
      current = char;
      currentOctets = charOctets;
      // Continuation lines begin with a single leading space (1 octet).
      limit = MAX_ICS_LINE_OCTETS - 1;
    } else {
      current += char;
      currentOctets += charOctets;
    }
  }

  if (current.length > 0) {
    segments.push(current);
  }

  return segments.join("\r\n ");
}

export function formatIcsUtcTimestamp(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return (
    `${date.getUTCFullYear()}` +
    `${pad(date.getUTCMonth() + 1)}` +
    `${pad(date.getUTCDate())}T` +
    `${pad(date.getUTCHours())}` +
    `${pad(date.getUTCMinutes())}` +
    `${pad(date.getUTCSeconds())}Z`
  );
}

export type BuildIcsOptions = {
  calendarName?: string;
  generatedAt?: Date;
  onlyUpcoming?: boolean;
  now?: Date;
};

export function buildResourcesIcs(
  resources: readonly ResourceDto[],
  options: BuildIcsOptions = {},
): string {
  const now = options.now ?? new Date();
  const stamp = formatIcsUtcTimestamp(options.generatedAt ?? now);
  const calendarName = options.calendarName ?? "江财OFFER 校招与竞赛日程";

  const lines: string[] = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//JUFE OFFER//Campus Career Calendar//ZH",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${escapeIcsText(calendarName)}`,
    "X-WR-TIMEZONE:Asia/Shanghai",
  ];

  const dated = resources
    .filter((resource) => Boolean(resource.deadlineAt || resource.startsAt))
    .filter((resource) => {
      if (!options.onlyUpcoming) return true;
      const targetIso = resource.deadlineAt ?? resource.startsAt;
      if (!targetIso) return false;
      return new Date(targetIso).getTime() >= now.getTime();
    })
    .sort((left, right) => {
      const leftMs = new Date(
        left.deadlineAt ?? left.startsAt ?? left.createdAt,
      ).getTime();
      const rightMs = new Date(
        right.deadlineAt ?? right.startsAt ?? right.createdAt,
      ).getTime();
      return leftMs - rightMs || left.id.localeCompare(right.id);
    });

  for (const resource of dated) {
    const startDate = resource.startsAt ? new Date(resource.startsAt) : null;
    const deadlineDate = resource.deadlineAt ? new Date(resource.deadlineAt) : null;

    let dtStart: Date;
    let dtEnd: Date;

    if (deadlineDate) {
      dtEnd = deadlineDate;
      if (startDate && startDate.getTime() <= deadlineDate.getTime()) {
        dtStart = startDate;
      } else {
        dtStart = new Date(deadlineDate.getTime() - ONE_HOUR_MS);
      }
    } else if (startDate) {
      dtStart = startDate;
      dtEnd = new Date(startDate.getTime() + ONE_HOUR_MS);
    } else {
      continue;
    }

    const summaryPrefix = deadlineDate ? "[截止] " : "[开始] ";
    const descriptionParts = [
      resource.description,
      `分类：${resource.category}`,
      resource.tags.length > 0
        ? `标签：${resource.tags.map((t) => `#${t}`).join(" ")}`
        : "",
      resource.startsAt
        ? `开始时间（北京时间）：${formatShanghaiDateTime(resource.startsAt)}`
        : "",
      resource.deadlineAt
        ? `截止时间（北京时间）：${formatShanghaiDateTime(resource.deadlineAt)}`
        : "",
      `直达链接：${resource.url}`,
    ].filter(Boolean);

    const alarmTrigger = deadlineDate ? "TRIGGER;RELATED=END:-P1D" : "TRIGGER:-P1D";
    const alarmText = deadlineDate
      ? `提醒：${resource.title} 即将截止`
      : `提醒：${resource.title} 即将开始`;

    const safeUid = resource.id.replace(/[^A-Za-z0-9._-]/g, "_");
    lines.push(
      "BEGIN:VEVENT",
      `UID:resource-${safeUid}@jufe.woodfish.site`,
      `DTSTAMP:${stamp}`,
      `DTSTART:${formatIcsUtcTimestamp(dtStart)}`,
      `DTEND:${formatIcsUtcTimestamp(dtEnd)}`,
      `SUMMARY:${escapeIcsText(`${summaryPrefix}${resource.title}`)}`,
      `DESCRIPTION:${escapeIcsText(descriptionParts.join("\n"))}`,
      `CATEGORIES:${escapeIcsText(resource.category)}`,
      `URL:${resource.url.replace(/[\r\n]/g, "")}`,
      "BEGIN:VALARM",
      alarmTrigger,
      "ACTION:DISPLAY",
      `DESCRIPTION:${escapeIcsText(alarmText)}`,
      "END:VALARM",
      "END:VEVENT",
    );
  }

  lines.push("END:VCALENDAR");
  return `${lines.map(foldIcsLine).join("\r\n")}\r\n`;
}
