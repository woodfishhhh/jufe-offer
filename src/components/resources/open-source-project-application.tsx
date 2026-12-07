"use client";

import { useState, type FormEvent } from "react";
import { GitPullRequest, Globe, Loader2, Sparkles, Star } from "lucide-react";
import {
  isClientPublicHttpUrl,
  ISSUE_BASE_URL,
  IssueSubmissionModal,
  normalizeSubmissionLine,
  SubmissionField,
} from "@/components/issue-submission-modal";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import type { LinkMetadata } from "@/lib/link-metadata";
import { cn, readApiError } from "@/lib/utils";

type OpenSourceProjectDraft = {
  name: string;
  url: string;
  description: string;
  relation: string;
  tags: string;
  contact: string;
  projectConfirmed: boolean;
  editingConfirmed: boolean;
};

type FieldErrors = Partial<Record<keyof OpenSourceProjectDraft | "checks", string>>;

const EMPTY_DRAFT: OpenSourceProjectDraft = {
  name: "",
  url: "",
  description: "",
  relation: "",
  tags: "",
  contact: "",
  projectConfirmed: false,
  editingConfirmed: false,
};

function validateDraft(draft: OpenSourceProjectDraft) {
  const errors: FieldErrors = {};
  if (!draft.name.trim()) errors.name = "请填写项目名称。";
  if (!isClientPublicHttpUrl(draft.url)) {
    errors.url = "请填写可公开访问的 HTTP(S) 项目地址。";
  }
  if (!draft.description.trim()) errors.description = "请填写项目简介。";
  if (!draft.relation.trim()) errors.relation = "请说明你与项目的关系。";
  if (!draft.projectConfirmed || !draft.editingConfirmed) {
    errors.checks = "请确认下方两项声明。";
  }
  return errors;
}

function buildIssueUrl(draft: OpenSourceProjectDraft) {
  const name = normalizeSubmissionLine(draft.name);
  const params = new URLSearchParams({
    title: `[开源项目提交] ${name}`,
    body: [
      "## 校内开源项目提交",
      "",
      "### 项目名称",
      name,
      "",
      "### 项目地址",
      normalizeSubmissionLine(draft.url),
      "",
      "### 项目简介",
      draft.description.trim(),
      "",
      "### 与项目的关系",
      draft.relation.trim(),
      "",
      "### 项目标签",
      normalizeSubmissionLine(draft.tags) || "未提供",
      "",
      "### 联系方式",
      normalizeSubmissionLine(draft.contact) || "未提供",
      "",
      "### 提交确认",
      "- [x] 我确认项目由本校同学创立或参与，且项目地址可以公开访问。",
      "- [x] 我同意江财OFFER根据页面展示需要调整项目简介或标签。",
    ].join("\n"),
  });
  return `${ISSUE_BASE_URL}?${params.toString()}`;
}

export function OpenSourceProjectApplication({ className }: { className?: string }) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(EMPTY_DRAFT);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [fetchingMeta, setFetchingMeta] = useState(false);
  const [metaError, setMetaError] = useState("");
  const [preview, setPreview] = useState<LinkMetadata | null>(null);

  function updateDraft<Key extends keyof OpenSourceProjectDraft>(
    key: Key,
    value: OpenSourceProjectDraft[Key],
  ) {
    setDraft((current) => ({ ...current, [key]: value }));
    setErrors((current) => {
      if (!current[key] && !current.checks) return current;
      const next = { ...current };
      delete next[key];
      if (key === "projectConfirmed" || key === "editingConfirmed") delete next.checks;
      return next;
    });
  }

  async function autofillFromUrl() {
    const rawUrl = draft.url.trim();
    if (!isClientPublicHttpUrl(rawUrl)) {
      setMetaError("请先粘贴有效的公开 GitHub 仓库或官网链接。");
      return;
    }

    setFetchingMeta(true);
    setMetaError("");
    try {
      const response = await fetch("/api/link-metadata", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: rawUrl }),
      });
      if (!response.ok) {
        const apiError = await readApiError(response);
        setMetaError(apiError.message);
        return;
      }
      const payload = (await response.json()) as { data: LinkMetadata };
      const meta = payload.data;
      setPreview(meta);
      setDraft((current) => ({
        ...current,
        url: meta.url || current.url,
        name: current.name.trim() || meta.title,
        description: current.description.trim() || meta.description,
        tags: current.tags.trim() || meta.suggestedTags.join("，"),
      }));
      setErrors((current) => {
        const next = { ...current };
        delete next.url;
        if (meta.title) delete next.name;
        if (meta.description) delete next.description;
        return next;
      });
    } catch {
      setMetaError("自动识别失败，请检查链接或手动填写。");
    } finally {
      setFetchingMeta(false);
    }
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
      <Button
        type="button"
        className={cn("gap-2", className)}
        aria-label="填写项目资料并前往 GitHub 提交申请"
        onClick={() => setOpen(true)}
      >
        <GitPullRequest className="size-4" aria-hidden="true" />
        提交自己的项目
      </Button>

      <IssueSubmissionModal
        open={open}
        title="提交校内开源项目"
        noticeDetail="粘贴 GitHub 仓库或项目官网链接即可自动提取标题、简介与标签；信息仅用于生成预填 GitHub Issue 草稿。"
        checksError={errors.checks}
        onClose={() => setOpen(false)}
        onSubmit={handleSubmit}
        confirmations={[
          {
            checked: draft.projectConfirmed,
            label: "我确认项目由本校同学创立或参与，且项目地址可以公开访问。",
            onChange: (checked) => updateDraft("projectConfirmed", checked),
          },
          {
            checked: draft.editingConfirmed,
            label: "我同意江财OFFER根据页面展示需要调整项目简介或标签。",
            onChange: (checked) => updateDraft("editingConfirmed", checked),
          },
        ]}
      >
        <div className="border-border bg-card space-y-3 rounded-2xl border p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Label htmlFor="open-source-project-url" className="text-sm font-semibold">
              贴一个链接，自动补全卡片
            </Label>
            <span className="text-muted-foreground font-mono text-[11px]">
              支持 GitHub 仓库 / 任意公开官网
            </span>
          </div>
          <div className="flex flex-col gap-2 sm:flex-row">
            <Input
              id="open-source-project-url"
              type="url"
              inputMode="url"
              value={draft.url}
              placeholder="https://github.com/your-name/project"
              aria-invalid={Boolean(errors.url || metaError)}
              onChange={(event) => {
                updateDraft("url", event.target.value);
                setMetaError("");
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  void autofillFromUrl();
                }
              }}
            />
            <Button
              type="button"
              variant="secondary"
              disabled={fetchingMeta}
              onClick={() => void autofillFromUrl()}
              className="shrink-0 gap-1.5"
            >
              {fetchingMeta ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <Sparkles className="size-4" />
              )}
              {fetchingMeta ? "识别中…" : "一键识别"}
            </Button>
          </div>
          {errors.url || metaError ? (
            <p className="text-destructive text-xs">{errors.url || metaError}</p>
          ) : null}

          {preview ? (
            <div
              data-testid="link-metadata-preview"
              className="border-border bg-muted/50 rounded-xl border px-3.5 py-3 text-xs"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 font-semibold">
                  <Globe className="size-3.5" aria-hidden="true" />
                  {preview.owner && preview.repository
                    ? `${preview.owner}/${preview.repository}`
                    : preview.hostname}
                </span>
                <div className="flex items-center gap-2 font-mono">
                  {preview.language ? (
                    <Badge variant="outline">{preview.language}</Badge>
                  ) : null}
                  {preview.stars !== null ? (
                    <span className="inline-flex items-center gap-1">
                      <Star className="size-3 fill-amber-400 text-amber-400" />
                      {preview.stars}
                    </span>
                  ) : null}
                </div>
              </div>
              {preview.description ? (
                <p className="text-muted-foreground mt-1.5 line-clamp-2 leading-5">
                  {preview.description}
                </p>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <SubmissionField
            id="open-source-project-name"
            label="项目名称"
            error={errors.name}
          >
            <Input
              id="open-source-project-name"
              value={draft.name}
              maxLength={80}
              placeholder="例如：江财校园助手"
              aria-invalid={Boolean(errors.name)}
              onChange={(event) => updateDraft("name", event.target.value)}
            />
          </SubmissionField>

          <SubmissionField
            id="open-source-project-relation"
            label="你与项目的关系"
            error={errors.relation}
          >
            <Input
              id="open-source-project-relation"
              value={draft.relation}
              maxLength={120}
              placeholder="例如：发起人、核心贡献者、推荐人"
              aria-invalid={Boolean(errors.relation)}
              onChange={(event) => updateDraft("relation", event.target.value)}
            />
          </SubmissionField>

          <div className="space-y-2 sm:col-span-2">
            <Label htmlFor="open-source-project-description">项目简介</Label>
            <Textarea
              id="open-source-project-description"
              value={draft.description}
              maxLength={300}
              placeholder="用一两句话介绍项目解决了什么问题，以及适合哪些同学使用或参与。"
              aria-invalid={Boolean(errors.description)}
              onChange={(event) => updateDraft("description", event.target.value)}
            />
            <div className="flex justify-between gap-3 text-xs">
              {errors.description ? (
                <p className="text-destructive">{errors.description}</p>
              ) : (
                <span className="text-muted-foreground">建议控制在 80 个字以内</span>
              )}
              <span className="text-muted-foreground ml-auto tabular-nums">
                {draft.description.length}/300
              </span>
            </div>
          </div>

          <SubmissionField
            id="open-source-project-tags"
            label="项目标签（可选）"
            hint="多个标签请用逗号分隔，已自动推荐语言与主题标签。"
          >
            <Input
              id="open-source-project-tags"
              value={draft.tags}
              maxLength={160}
              placeholder="例如：校园，工具，前端"
              onChange={(event) => updateDraft("tags", event.target.value)}
            />
          </SubmissionField>

          <SubmissionField id="open-source-project-contact" label="联系方式（可选）">
            <Input
              id="open-source-project-contact"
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
