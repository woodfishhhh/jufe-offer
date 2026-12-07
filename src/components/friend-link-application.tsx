"use client";

import { useState, type FormEvent } from "react";
import { GitPullRequest } from "lucide-react";
import {
  isClientPublicHttpUrl,
  ISSUE_BASE_URL,
  IssueSubmissionModal,
  normalizeSubmissionLine,
  SubmissionField,
} from "@/components/issue-submission-modal";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";

type FriendLinkDraft = {
  name: string;
  url: string;
  friendPageUrl: string;
  avatar: string;
  description: string;
  contact: string;
  siteConfirmed: boolean;
  editingConfirmed: boolean;
};

type FieldErrors = Partial<Record<keyof FriendLinkDraft | "checks", string>>;

const EMPTY_DRAFT: FriendLinkDraft = {
  name: "",
  url: "",
  friendPageUrl: "",
  avatar: "",
  description: "",
  contact: "",
  siteConfirmed: false,
  editingConfirmed: false,
};

function validateDraft(draft: FriendLinkDraft) {
  const errors: FieldErrors = {};
  if (!draft.name.trim()) errors.name = "请填写站点名称。";
  if (!isClientPublicHttpUrl(draft.url)) errors.url = "请填写可公开访问的 HTTP(S) 地址。";
  if (!isClientPublicHttpUrl(draft.friendPageUrl)) {
    errors.friendPageUrl = "请填写可公开访问的友链页地址。";
  }
  if (!isClientPublicHttpUrl(draft.avatar)) {
    errors.avatar = "请填写可公开访问的头像或站点图标地址。";
  }
  if (!draft.description.trim()) errors.description = "请填写站点简介。";
  if (!draft.siteConfirmed || !draft.editingConfirmed) {
    errors.checks = "请确认下方两项声明。";
  }
  return errors;
}

function buildIssueUrl(draft: FriendLinkDraft) {
  const name = normalizeSubmissionLine(draft.name);
  const params = new URLSearchParams({
    title: `[友链申请] ${name}`,
    body: [
      "## 友链申请",
      "",
      "### 站点名称",
      name,
      "",
      "### 站点地址",
      normalizeSubmissionLine(draft.url),
      "",
      "### 友链页地址",
      normalizeSubmissionLine(draft.friendPageUrl),
      "",
      "### 头像或站点图标",
      normalizeSubmissionLine(draft.avatar),
      "",
      "### 站点简介",
      draft.description.trim(),
      "",
      "### 联系方式",
      normalizeSubmissionLine(draft.contact) || "未提供",
      "",
      "### 提交确认",
      "- [x] 我确认站点可以正常访问，且内容适合公开展示。",
      "- [x] 我同意江财OFFER根据页面展示需要调整简介文字。",
    ].join("\n"),
  });
  return `${ISSUE_BASE_URL}?${params.toString()}`;
}

export function FriendLinkApplication({
  className,
  iconClassName,
}: {
  className: string;
  iconClassName: string;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(EMPTY_DRAFT);
  const [errors, setErrors] = useState<FieldErrors>({});

  function updateDraft<Key extends keyof FriendLinkDraft>(
    key: Key,
    value: FriendLinkDraft[Key],
  ) {
    setDraft((current) => ({ ...current, [key]: value }));
    setErrors((current) => {
      if (!current[key] && !current.checks) return current;
      const next = { ...current };
      delete next[key];
      if (key === "siteConfirmed" || key === "editingConfirmed") delete next.checks;
      return next;
    });
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const nextErrors = validateDraft(draft);
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) return;
    window.open(buildIssueUrl(draft), "_blank", "noopener,noreferrer");
    setOpen(false);
  }

  return (
    <>
      <button
        type="button"
        className={className}
        data-stage-control
        aria-label="填写友链信息并前往 GitHub 提交申请"
        onClick={() => setOpen(true)}
      >
        <span className={iconClassName} aria-hidden="true">
          <GitPullRequest size={16} strokeWidth={2} />
        </span>
        <span>提交友链</span>
      </button>

      <IssueSubmissionModal
        open={open}
        title="提交友链申请"
        noticeDetail="申请信息只用于生成跳转链接，不会保存在本站；请登录 GitHub 后检查并提交。"
        checksError={errors.checks}
        onClose={() => setOpen(false)}
        onSubmit={handleSubmit}
        confirmations={[
          {
            checked: draft.siteConfirmed,
            label: "我确认站点可以正常访问，且内容适合公开展示。",
            onChange: (checked) => updateDraft("siteConfirmed", checked),
          },
          {
            checked: draft.editingConfirmed,
            label: "我同意江财OFFER根据页面展示需要调整简介文字。",
            onChange: (checked) => updateDraft("editingConfirmed", checked),
          },
        ]}
      >
        <div className="grid gap-4 sm:grid-cols-2">
          <SubmissionField id="friend-site-name" label="站点名称" error={errors.name}>
            <Input
              id="friend-site-name"
              value={draft.name}
              maxLength={60}
              placeholder="例如：江财OFFER"
              aria-invalid={Boolean(errors.name)}
              onChange={(event) => updateDraft("name", event.target.value)}
            />
          </SubmissionField>

          <SubmissionField id="friend-site-url" label="站点地址" error={errors.url}>
            <Input
              id="friend-site-url"
              type="url"
              inputMode="url"
              value={draft.url}
              placeholder="https://example.com/"
              aria-invalid={Boolean(errors.url)}
              onChange={(event) => updateDraft("url", event.target.value)}
            />
          </SubmissionField>

          <SubmissionField
            id="friend-page-url"
            label="友链页地址"
            error={errors.friendPageUrl}
            hint="机器人会在这个页面检查江财OFFER的反向友链。"
            className="sm:col-span-2"
          >
            <Input
              id="friend-page-url"
              type="url"
              inputMode="url"
              value={draft.friendPageUrl}
              placeholder="https://example.com/links/"
              aria-invalid={Boolean(errors.friendPageUrl)}
              onChange={(event) => updateDraft("friendPageUrl", event.target.value)}
            />
          </SubmissionField>

          <SubmissionField
            id="friend-avatar-url"
            label="头像或站点图标"
            error={errors.avatar}
            className="sm:col-span-2"
          >
            <Input
              id="friend-avatar-url"
              type="url"
              inputMode="url"
              value={draft.avatar}
              placeholder="https://example.com/avatar.png"
              aria-invalid={Boolean(errors.avatar)}
              onChange={(event) => updateDraft("avatar", event.target.value)}
            />
          </SubmissionField>

          <div className="space-y-2 sm:col-span-2">
            <Label htmlFor="friend-description">站点简介</Label>
            <Textarea
              id="friend-description"
              value={draft.description}
              maxLength={160}
              placeholder="用一句话介绍你的站点"
              aria-invalid={Boolean(errors.description)}
              onChange={(event) => updateDraft("description", event.target.value)}
            />
            <div className="flex justify-between gap-3 text-xs">
              {errors.description ? (
                <p className="text-destructive">{errors.description}</p>
              ) : (
                <span className="text-muted-foreground">建议控制在 30 个字以内</span>
              )}
              <span className="text-muted-foreground ml-auto tabular-nums">
                {draft.description.length}/160
              </span>
            </div>
          </div>

          <SubmissionField
            id="friend-contact"
            label="联系方式（可选）"
            className="sm:col-span-2"
          >
            <Input
              id="friend-contact"
              value={draft.contact}
              maxLength={100}
              placeholder="GitHub 用户名、邮箱或其他联系方式"
              onChange={(event) => updateDraft("contact", event.target.value)}
            />
          </SubmissionField>
        </div>
      </IssueSubmissionModal>
    </>
  );
}
