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

const MAX_HTML_SCAN_CHARS = 64 * 1024;

const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

/**
 * Single-pass HTML entity decoder (immune to double-decoding like &amp;lt; -> <).
 */
export function decodeHtmlEntitiesSinglePass(input: string): string {
  return input.replace(
    /&(?:(amp|lt|gt|quot|apos|nbsp)|#(\d{1,7})|#x([0-9a-f]{1,6}));/gi,
    (full, named?: string, dec?: string, hex?: string) => {
      if (named) {
        return NAMED_HTML_ENTITIES[named.toLowerCase()] ?? full;
      }
      const codePoint = dec ? Number.parseInt(dec, 10) : Number.parseInt(hex!, 16);
      if (Number.isFinite(codePoint) && codePoint > 0 && codePoint <= 0x10ffff) {
        return String.fromCodePoint(codePoint);
      }
      return full;
    },
  );
}

function cleanText(value: string | null | undefined, maxLength: number): string {
  if (!value) return "";
  return decodeHtmlEntitiesSinglePass(value)
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

function sliceHeadWindow(html: string): string {
  const bounded =
    html.length > MAX_HTML_SCAN_CHARS ? html.slice(0, MAX_HTML_SCAN_CHARS) : html;
  const lower = bounded.toLowerCase();
  const headEnd = lower.indexOf("</head>");
  if (headEnd !== -1) {
    return bounded.slice(0, headEnd + 7);
  }
  return bounded;
}

function isAttrNameChar(code: number): boolean {
  return (
    (code >= 97 && code <= 122) || // a-z
    (code >= 65 && code <= 90) || // A-Z
    (code >= 48 && code <= 57) || // 0-9
    code === 45 || // -
    code === 95 || // _
    code === 58 // :
  );
}

function isWhitespaceChar(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
}

/**
 * Linear-time O(N) attribute scanner for a single closed HTML tag body.
 * Properly pairs single/double quotes so apostrophes inside double quotes are preserved.
 */
function parseTagAttributes(tagBody: string): Map<string, string> {
  const attrs = new Map<string, string>();
  const len = tagBody.length;
  let i = 0;

  while (i < len) {
    while (i < len && !isAttrNameChar(tagBody.charCodeAt(i))) i += 1;
    if (i >= len) break;

    const nameStart = i;
    while (i < len && isAttrNameChar(tagBody.charCodeAt(i))) i += 1;
    const attrName = tagBody.slice(nameStart, i).toLowerCase();

    while (i < len && isWhitespaceChar(tagBody.charCodeAt(i))) i += 1;
    if (i >= len || tagBody.charCodeAt(i) !== 61 /* = */) {
      attrs.set(attrName, "");
      continue;
    }

    i += 1; // skip '='
    while (i < len && isWhitespaceChar(tagBody.charCodeAt(i))) i += 1;
    if (i >= len) break;

    const quote = tagBody.charCodeAt(i);
    if (quote === 34 /* " */ || quote === 39 /* ' */) {
      i += 1;
      const valStart = i;
      const valEnd = tagBody.indexOf(quote === 34 ? '"' : "'", i);
      if (valEnd === -1) break;
      attrs.set(attrName, tagBody.slice(valStart, valEnd));
      i = valEnd + 1;
    } else {
      const valStart = i;
      while (
        i < len &&
        !isWhitespaceChar(tagBody.charCodeAt(i)) &&
        tagBody.charCodeAt(i) !== 47
      ) {
        i += 1;
      }
      attrs.set(attrName, tagBody.slice(valStart, i));
    }
  }

  return attrs;
}

type ParsedMetaMaps = {
  byProperty: Map<string, string>;
  byName: Map<string, string>;
};

/**
 * Strictly linear O(N) single-pass scanner over closed <meta ...> tags.
 * Never uses overlapping regex quantifiers, preventing polynomial ReDoS even on
 * 64 KiB of adversarial unclosed "<meta property=\"og:title\" " repetitions.
 */
function scanMetaTagsLinear(htmlWindow: string): ParsedMetaMaps {
  const byProperty = new Map<string, string>();
  const byName = new Map<string, string>();
  const lower = htmlWindow.toLowerCase();
  const len = htmlWindow.length;
  let cursor = 0;

  while (cursor < len) {
    const start = lower.indexOf("<meta", cursor);
    if (start === -1) break;

    const afterKeyword = start + 5;
    if (afterKeyword >= len) break;
    const sep = lower.charCodeAt(afterKeyword);
    if (!isWhitespaceChar(sep) && sep !== 47 /* / */) {
      cursor = afterKeyword;
      continue;
    }

    // Scan forward to closing '>' while honoring paired quotes; abort tag if another '<' starts unquoted.
    let i = afterKeyword;
    let activeQuote = 0;
    let tagEnd = -1;
    let hitNestedOpen = false;

    while (i < len) {
      const code = htmlWindow.charCodeAt(i);
      if (activeQuote !== 0) {
        if (code === activeQuote) activeQuote = 0;
      } else if (code === 34 /* " */ || code === 39 /* ' */) {
        activeQuote = code;
      } else if (code === 62 /* > */) {
        tagEnd = i;
        break;
      } else if (code === 60 /* < */) {
        hitNestedOpen = true;
        break;
      }
      i += 1;
    }

    if (hitNestedOpen) {
      cursor = i;
      continue;
    }
    if (tagEnd === -1) {
      break;
    }

    const attrs = parseTagAttributes(htmlWindow.slice(afterKeyword, tagEnd));
    const content = attrs.get("content");
    if (content) {
      const prop = attrs.get("property")?.trim().toLowerCase();
      if (prop && !byProperty.has(prop)) {
        byProperty.set(prop, content);
      }
      const name = attrs.get("name")?.trim().toLowerCase();
      if (name && !byName.has(name)) {
        byName.set(name, content);
      }
    }

    cursor = tagEnd + 1;
  }

  return { byProperty, byName };
}

function readTitleTagLinear(htmlWindow: string): string {
  const lower = htmlWindow.toLowerCase();
  let searchFrom = 0;
  while (searchFrom < lower.length) {
    const start = lower.indexOf("<title", searchFrom);
    if (start === -1) return "";
    const after = start + 6;
    const ch = lower.charCodeAt(after);
    if (ch !== 62 /* > */ && !isWhitespaceChar(ch)) {
      searchFrom = after;
      continue;
    }
    const openEnd = lower.indexOf(">", after);
    if (openEnd === -1) return "";
    const closeStart = lower.indexOf("</title", openEnd + 1);
    if (closeStart === -1) return "";
    return cleanText(htmlWindow.slice(openEnd + 1, closeStart), 120);
  }
  return "";
}

function parseHtmlMetadata(html: string, hostname: string) {
  const windowHtml = sliceHeadWindow(html);
  const { byProperty, byName } = scanMetaTagsLinear(windowHtml);

  const title =
    cleanText(byProperty.get("og:title"), 120) ||
    cleanText(byName.get("twitter:title"), 120) ||
    readTitleTagLinear(windowHtml);

  const description =
    cleanText(byProperty.get("og:description"), 400) ||
    cleanText(byName.get("description"), 400) ||
    cleanText(byName.get("twitter:description"), 400);

  const keywords = byName.get("keywords") ?? "";
  const rawTags = keywords ? keywords.split(/[,，、;；]/) : [];
  const hostLabel = hostname.replace(/^www\./, "").split(".")[0] ?? "";
  if (rawTags.length === 0 && hostLabel && hostLabel.length >= 2) {
    rawTags.push(hostLabel);
  }
  const suggestedTags = normalizeTags(rawTags)
    .filter((tag) => tag.length <= 20)
    .slice(0, 6);

  return { title, description, suggestedTags };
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
    publicGithubToken?: string;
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
    // Never reuse a privileged GITHUB_TOKEN on anonymous public endpoints;
    // only an explicitly dedicated zero-privilege public metadata token may be attached.
    const publicToken =
      options.publicGithubToken ?? process.env.GITHUB_PUBLIC_METADATA_TOKEN?.trim();
    if (publicToken) {
      headers.Authorization = `Bearer ${publicToken}`;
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
  const parsed = parseHtmlMetadata(pageRes.body, finalUrl.hostname);
  const title = parsed.title || githubRepo?.repository || finalUrl.hostname;

  return {
    kind: githubRepo ? "github" : "website",
    url: githubRepo ? githubRepo.canonicalUrl : pageRes.url,
    title,
    description: parsed.description,
    stars: null,
    language: null,
    owner: githubRepo?.owner ?? null,
    repository: githubRepo?.repository ?? null,
    suggestedTags: githubRepo
      ? normalizeTags([...parsed.suggestedTags, "开源"]).slice(0, 6)
      : parsed.suggestedTags,
    suggestedCategory: githubRepo ? "校内开源项目" : "学习路线",
    hostname: finalUrl.hostname,
  };
}
