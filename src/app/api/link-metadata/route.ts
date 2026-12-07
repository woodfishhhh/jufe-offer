import { NextRequest } from "next/server";
import { z } from "zod";
import { jsonError, jsonOk, zodErrorResponse } from "@/lib/http";
import { extractLinkMetadata } from "@/lib/link-metadata";
import { consumeRateLimit } from "@/lib/rate-limit";
import { readJsonBody } from "@/lib/request-body";
import { SsrfValidationError } from "@/lib/ssrf";

export const dynamic = "force-dynamic";

const linkMetadataRequestSchema = z.strictObject({
  url: z.string().trim().min(1, "请粘贴项目或资源链接").max(2048, "链接过长"),
});

/**
 * Extracts client IP defensively: prefers single-hop proxy headers (cf-connecting-ip /
 * x-real-ip), and when falling back to x-forwarded-for takes the rightmost proxy-appended
 * hop rather than the client-forgeable leftmost entry.
 */
function readClientIp(request: NextRequest) {
  const cfIp = request.headers.get("cf-connecting-ip")?.trim();
  if (cfIp) return cfIp.slice(0, 64);

  const realIp = request.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp.slice(0, 64);

  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) {
    const hops = forwarded
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    const rightmost = hops[hops.length - 1];
    if (rightmost) return rightmost.slice(0, 64);
  }

  return "unknown";
}

export async function POST(request: NextRequest) {
  const globalLimit = consumeRateLimit("link-metadata:global", {
    maxAttempts: 120,
    windowMs: 60_000,
  });
  if (!globalLimit.ok) {
    return jsonError("当前识别请求较多，请稍后再试。", 429);
  }

  const rateLimit = consumeRateLimit(`link-metadata:${readClientIp(request)}`, {
    maxAttempts: 20,
    windowMs: 60_000,
  });
  if (!rateLimit.ok) {
    return jsonError("识别请求过于频繁，请稍后再试。", 429);
  }

  const body = await readJsonBody(request, 4096);
  if (!body.ok) {
    return body.response;
  }

  const parsed = linkMetadataRequestSchema.safeParse(body.data);
  if (!parsed.success) {
    return zodErrorResponse(parsed.error);
  }

  try {
    const metadata = await extractLinkMetadata(parsed.data.url);
    return jsonOk(metadata);
  } catch (error) {
    if (error instanceof SsrfValidationError) {
      return jsonError(error.message, 400, { url: error.message });
    }
    const message =
      error instanceof Error && error.message
        ? error.message
        : "暂时无法读取该链接信息，请手动填写。";
    return jsonError(message, 502);
  }
}
