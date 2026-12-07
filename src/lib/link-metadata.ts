import { parseGitHubRepositoryUrl } from "@/lib/github-repository";
import {
  safeFetchPublicUrl,
  SsrfValidationError,
  validatePublicHttpUrl,
} from "@/lib/ssrf";
import { normalizeTags } from "@/lib/tags";

export type LinkMetadata = {
  kind: "github" | "website";
  url: string;
  title: string;
  description: string;
  stars: number | null;
  language: string | null;
  owner: string | null;
  repository: string | null;
  suggestedTags: string[];
  suggestedCategory: string;
  hostname: string;
};

type FetchFn = typeof safeFetchPublicUrl;

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, code: string) => {
      const n = Number(code);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
      const n = Number.parseInt(hex, 16);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
    });
}

function cleanText(value: string | null | undefined, maxLength: number): string {
  if (!value) return "";
  return decodeHtmlEntities(value).replace(/\s+/g, " ").trim().slice(0, maxLength);
}

function readMetaContent(
  html: string,
  attrName: "name" | "property",
  target: string,
): string {
  const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const patterns = [
    new RegExp(
      `<meta\\b[^>]*\\b${attrName}\\s*=\\s*["']${escaped}["'][^>]*\\bcontent\\s*=\\s*["']([^"']*)["'][^>]*>`,
      "i",
    ),
    new RegExp(
      `<meta\\b[^>]*\\bcontent\\s*=\\s*["']([^"']*)["'][^>]*\\b${attrName}\\s*=\\s*["']${escaped}["'][^>]*>`,
      "i",
    ),
  ];
  for (const pattern of patterns) {
    const match = html.match(pattern);
    if (match?.[1]) return match[1];
  }
  return "";
}

function readHtmlTitle(html: string): string {
  const ogTitle = readMetaContent(html, "property", "og:title");
  if (ogTitle) return cleanText(ogTitle, 120);
  const twitterTitle = readMetaContent(html, "name", "twitter:title");
  if (twitterTitle) return cleanText(twitterTitle, 120);
  const match = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  return cleanText(match?.[1], 120);
}

function readHtmlDescription(html: string): string {
  const candidates = [
    readMetaContent(html, "property", "og:description"),
    readMetaContent(html, "name", "description"),
    readMetaContent(html, "name", "twitter:description"),
  ];
  for (const candidate of candidates) {
    const cleaned = cleanText(candidate, 400);
    if (cleaned) return cleaned;
  }
  return "";
}

function readHtmlTags(html: string, hostname: string): string[] {
  const keywords = readMetaContent(html, "name", "keywords");
  const rawTags = keywords ? keywords.split(/[,，、;；]/) : [];
  const hostLabel = hostname.replace(/^www\./, "").split(".")[0] ?? "";
  if (rawTags.length === 0 && hostLabel && hostLabel.length >= 2) {
    rawTags.push(hostLabel);
  }
  return normalizeTags(rawTags)
    .filter((tag) => tag.length <= 20)
    .slice(0, 6);
}

function normalizeGitHubCandidateUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl.trim());
    if (
      (parsed.protocol === "https:" || parsed.protocol === "http:") &&
      ["github.com", "www.github.com"].includes(parsed.hostname.toLowerCase())
    ) {
      const segments = parsed.pathname.split("/").filter(Boolean);
      if (segments.length >= 2) {
        return `https://github.com/${segments[0]}/${segments[1]}`;
      }
    }
  } catch {
    // Let validatePublicHttpUrl handle invalid URLs.
  }
  return rawUrl;
}

type GitHubRepoApiResponse = {
  name?: string;
  full_name?: string;
  html_url?: string;
  description?: string | null;
  stargazers_count?: number;
  language?: string | null;
  topics?: string[];
};

export async function extractLinkMetadata(
  rawUrl: string,
  options: {
    safeFetch?: FetchFn;
    githubToken?: string;
  } = {},
): Promise<LinkMetadata> {
  const safeFetch = options.safeFetch ?? safeFetchPublicUrl;
  const validated = validatePublicHttpUrl(rawUrl);
  const githubRepo = parseGitHubRepositoryUrl(
    normalizeGitHubCandidateUrl(validated.toString()),
  );

  if (githubRepo) {
    const apiUrl = `https://api.github.com/repos/${encodeURIComponent(githubRepo.owner)}/${encodeURIComponent(githubRepo.repository)}`;
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "User-Agent": "JufeOfferMetadataBot/1.0",
    };
    const token = options.githubToken ?? process.env.GITHUB_TOKEN?.trim();
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }

    try {
      const apiRes = await safeFetch(apiUrl, {
        timeoutMs: 5000,
        maxBytes: 256 * 1024,
        headers,
      });

      if (apiRes.status >= 200 && apiRes.status < 300) {
        const data = JSON.parse(apiRes.body) as GitHubRepoApiResponse;
        const language =
          typeof data.language === "string" && data.language.trim()
            ? data.language.trim()
            : null;
        const topics = Array.isArray(data.topics)
          ? data.topics.filter((item): item is string => typeof item === "string")
          : [];
        const suggestedTags = normalizeTags([
          ...(language ? [language] : []),
          ...topics,
          "开源",
        ])
          .filter((tag) => tag.length <= 20)
          .slice(0, 6);

        return {
          kind: "github",
          url: data.html_url || githubRepo.canonicalUrl,
          title: cleanText(data.name || githubRepo.repository, 120),
          description: cleanText(data.description, 400),
          stars: typeof data.stargazers_count === "number" ? data.stargazers_count : null,
          language,
          owner: githubRepo.owner,
          repository: githubRepo.repository,
          suggestedTags,
          suggestedCategory: "校内开源项目",
          hostname: "github.com",
        };
      }
    } catch (error) {
      if (error instanceof SsrfValidationError) {
        throw error;
      }
      // Fall through to HTML metadata extraction if GitHub API is rate-limited or unreachable.
    }
  }

  const pageRes = await safeFetch(validated.toString(), {
    timeoutMs: 5000,
    maxBytes: 256 * 1024,
    headers: {
      Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
      "User-Agent": "JufeOfferMetadataBot/1.0",
    },
  });

  if (pageRes.status < 200 || pageRes.status >= 400) {
    throw new Error(`目标页面返回异常状态码 (${pageRes.status})。`);
  }

  const contentType = pageRes.contentType.toLowerCase();
  if (
    contentType &&
    !contentType.includes("text/html") &&
    !contentType.includes("application/xhtml")
  ) {
    throw new Error("目标链接不是可解析的网页内容。");
  }

  const finalUrl = new URL(pageRes.url);
  const title =
    readHtmlTitle(pageRes.body) || githubRepo?.repository || finalUrl.hostname;
  const description = readHtmlDescription(pageRes.body);
  const suggestedTags = readHtmlTags(pageRes.body, finalUrl.hostname);

  return {
    kind: githubRepo ? "github" : "website",
    url: githubRepo ? githubRepo.canonicalUrl : pageRes.url,
    title,
    description,
    stars: null,
    language: null,
    owner: githubRepo?.owner ?? null,
    repository: githubRepo?.repository ?? null,
    suggestedTags: githubRepo
      ? normalizeTags([...suggestedTags, "开源"]).slice(0, 6)
      : suggestedTags,
    suggestedCategory: githubRepo ? "校内开源项目" : "学习路线",
    hostname: finalUrl.hostname,
  };
}
