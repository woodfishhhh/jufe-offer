"use client";

import { useEffect, useMemo, useState } from "react";
import {
  ArrowUpRight,
  CalendarPlus,
  Check,
  Clock3,
  Copy,
  Download,
  Flame,
} from "lucide-react";
import { toast } from "sonner";
import { ExternalLink } from "@/components/external-link";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { getDeadlineStatus, type DeadlineUrgency } from "@/lib/deadline";
import type { ResourceDto } from "@/lib/resources";
import { cn } from "@/lib/utils";

type DeadlineRadarProps = {
  resources: readonly ResourceDto[];
  activeCategory?: string;
};

const URGENCY_LABELS: Record<Exclude<DeadlineUrgency, "expired">, string> = {
  critical: "48h 紧急",
  soon: "本周截止",
  upcoming: "近期截止",
  later: "日程追踪",
};

const URGENCY_STYLES: Record<Exclude<DeadlineUrgency, "expired">, string> = {
  critical:
    "border-[var(--brand-red)]/40 bg-[var(--brand-red)]/10 text-[var(--brand-red)]",
  soon: "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300",
  upcoming: "border-border bg-muted text-foreground/80",
  later: "border-border bg-muted/60 text-muted-foreground",
};

export function DeadlineRadar({ resources, activeCategory }: DeadlineRadarProps) {
  const [now, setNow] = useState(() => new Date());
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  const upcomingItems = useMemo(() => {
    return resources
      .filter((item) => Boolean(item.deadlineAt))
      .map((item) => ({
        resource: item,
        status: getDeadlineStatus(item.deadlineAt!, now),
      }))
      .filter((entry) => !entry.status.isExpired)
      .sort((left, right) => left.status.remainingMs - right.status.remainingMs);
  }, [resources, now]);

  const criticalCount = upcomingItems.filter(
    (entry) => entry.status.urgency === "critical",
  ).length;
  const weekCount = upcomingItems.filter(
    (entry) => entry.status.urgency === "critical" || entry.status.urgency === "soon",
  ).length;

  const icsQuery = useMemo(() => {
    const params = new URLSearchParams({ upcoming: "1" });
    if (activeCategory) params.set("category", activeCategory);
    return `/api/calendar.ics?${params.toString()}`;
  }, [activeCategory]);

  async function copySubscriptionUrl() {
    try {
      const fullUrl = new URL(icsQuery, window.location.origin).toString();
      await navigator.clipboard.writeText(fullUrl);
      setCopied(true);
      toast.success("已复制 .ics 日历订阅地址，可直接添加到 Apple / Google / 飞书日历。");
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error("复制失败，请直接点击下载 .ics 文件。");
    }
  }

  const displayed = expanded ? upcomingItems.slice(0, 8) : upcomingItems.slice(0, 3);

  return (
    <section
      data-testid="deadline-radar"
      aria-labelledby="deadline-radar-title"
      className="border-border bg-card relative my-4 overflow-hidden rounded-2xl border p-4 sm:p-5"
    >
      <div
        aria-hidden="true"
        className="absolute inset-y-0 left-0 w-1 bg-[var(--brand-red)]"
      />

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-muted-foreground inline-flex items-center gap-1.5 font-mono text-[10px] tracking-[0.16em] uppercase">
              <Flame className="size-3.5 text-[var(--brand-red)]" aria-hidden="true" />
              DDL RADAR · ASIA/SHANGHAI
            </span>
            {criticalCount > 0 ? (
              <Badge variant="destructive" className="font-mono text-[10px]">
                48h 内 {criticalCount} 项
              </Badge>
            ) : null}
            {weekCount > 0 ? (
              <Badge variant="secondary" className="font-mono text-[10px]">
                本周截止 {weekCount} 项
              </Badge>
            ) : null}
          </div>
          <h2
            id="deadline-radar-title"
            className="font-display mt-1.5 text-base font-semibold tracking-[-0.02em] sm:text-lg"
          >
            校招 / 竞赛 DDL 倒计时雷达
          </h2>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void copySubscriptionUrl()}
            className="min-h-9 gap-1.5"
          >
            {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
            {copied ? "已复制订阅链接" : "复制 .ics 订阅"}
          </Button>
          <a
            href={`${icsQuery}&download=1`}
            download="jufe-offer-deadlines.ics"
            className={cn(
              buttonVariants({ variant: "default", size: "sm" }),
              "min-h-9 gap-1.5",
            )}
          >
            <Download className="size-3.5" aria-hidden="true" />
            下载 .ics 日历
          </a>
        </div>
      </div>

      {displayed.length > 0 ? (
        <>
          <div className="mt-3.5 grid gap-2.5 sm:grid-cols-3">
            {displayed.map(({ resource, status }) => {
              const urgency = status.urgency === "expired" ? "later" : status.urgency;
              return (
                <ExternalLink
                  key={resource.id}
                  href={resource.url}
                  className="group border-border bg-muted/35 hover:border-foreground/30 hover:bg-muted/65 flex flex-col justify-between gap-2 rounded-xl border p-3 transition-colors"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className={cn(
                        "inline-flex items-center rounded-full border px-2 py-0.5 font-mono text-[10px] font-semibold",
                        URGENCY_STYLES[urgency],
                      )}
                    >
                      {URGENCY_LABELS[urgency]}
                    </span>
                    <span className="text-muted-foreground font-mono text-[11px] font-semibold tabular-nums">
                      {status.label}
                    </span>
                  </div>
                  <p className="line-clamp-1 text-sm font-semibold">{resource.title}</p>
                  <div className="text-muted-foreground flex items-center justify-between gap-2 text-[11px]">
                    <span className="inline-flex items-center gap-1 font-mono">
                      <Clock3 className="size-3" aria-hidden="true" />
                      {status.formattedBeijing}
                    </span>
                    <ArrowUpRight className="size-3.5 shrink-0 transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5" />
                  </div>
                </ExternalLink>
              );
            })}
          </div>

          {upcomingItems.length > 3 ? (
            <div className="mt-2.5 flex justify-end">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setExpanded((current) => !current)}
                className="text-muted-foreground h-7 text-xs"
              >
                {expanded
                  ? "收起日程"
                  : `展开全部 ${upcomingItems.length} 项即将截止日程`}
              </Button>
            </div>
          ) : null}
        </>
      ) : (
        <p className="text-muted-foreground mt-3 flex items-center gap-2 text-xs leading-5">
          <CalendarPlus className="size-3.5 shrink-0" aria-hidden="true" />
          当前筛选下暂无近期截止的限时日程；可提前订阅 .ics 动态日历，新发布的校招/竞赛
          DDL 会自动同步到手机与电脑日历。
        </p>
      )}
    </section>
  );
}
