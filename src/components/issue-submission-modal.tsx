"use client";

import type { FormEvent, ReactNode } from "react";
import { ArrowUpRight } from "lucide-react";
import { Modal } from "@/components/modal";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";

export const ISSUE_BASE_URL = "https://github.com/woodfishhhh/jufe-offer/issues/new";

export function normalizeSubmissionLine(value: string) {
  return value.replace(/\s+/g, " ").trim();
}

export function isClientPublicHttpUrl(value: string) {
  try {
    const url = new URL(value.trim());
    const host = url.hostname
      .toLowerCase()
      .replace(/^\[|\]$/g, "")
      .replace(/\.+$/, "");
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    if (url.username || url.password || !host) return false;
    if (
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host.endsWith(".local") ||
      host.endsWith(".internal") ||
      host === "127.0.0.1" ||
      host === "0.0.0.0" ||
      host === "::1" ||
      host.startsWith("10.") ||
      host.startsWith("192.168.") ||
      host.startsWith("169.254.")
    ) {
      return false;
    }
    return host.includes(".");
  } catch {
    return false;
  }
}

export function SubmissionField({
  id,
  label,
  error,
  hint,
  className,
  children,
}: {
  id: string;
  label: string;
  error?: string;
  hint?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={cn("space-y-2", className)}>
      <Label htmlFor={id}>{label}</Label>
      {children}
      {error ? (
        <p id={`${id}-error`} className="text-destructive text-xs">
          {error}
        </p>
      ) : hint ? (
        <p className="text-muted-foreground text-xs">{hint}</p>
      ) : null}
    </div>
  );
}

export type ConfirmationItem = {
  checked: boolean;
  label: string;
  onChange: (checked: boolean) => void;
};

export function IssueSubmissionModal({
  open,
  title,
  noticeDetail,
  confirmations,
  checksError,
  onClose,
  onSubmit,
  children,
}: {
  open: boolean;
  title: string;
  noticeDetail: string;
  confirmations: readonly ConfirmationItem[];
  checksError?: string;
  onClose: () => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  children: ReactNode;
}) {
  return (
    <Modal open={open} title={title} onClose={onClose} wide>
      <form className="space-y-5" noValidate onSubmit={onSubmit}>
        <div className="border-border bg-muted/45 rounded-2xl border px-4 py-3">
          <p className="font-medium">填写后将打开预填好的 GitHub Issue 草稿</p>
          <p className="text-muted-foreground mt-1 text-xs leading-5">{noticeDetail}</p>
        </div>

        {children}

        <fieldset className="border-border space-y-3 rounded-2xl border p-4">
          <legend className="px-1 text-sm font-medium">提交确认</legend>
          {confirmations.map((item) => (
            <label
              key={item.label}
              className="text-muted-foreground flex cursor-pointer items-start gap-3 text-sm leading-6"
            >
              <input
                type="checkbox"
                checked={item.checked}
                className="mt-1 size-4 shrink-0 accent-[var(--brand-red)]"
                onChange={(event) => item.onChange(event.target.checked)}
              />
              <span>{item.label}</span>
            </label>
          ))}
          {checksError ? (
            <p className="text-destructive text-xs" role="alert">
              {checksError}
            </p>
          ) : null}
        </fieldset>

        <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
          <Button type="button" variant="outline" onClick={onClose}>
            再看看
          </Button>
          <Button type="submit" className="gap-2">
            前往 GitHub 提交
            <ArrowUpRight className="size-4" />
          </Button>
        </div>
      </form>
    </Modal>
  );
}
