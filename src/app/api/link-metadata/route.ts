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

function readClientIp(request: NextRequest) {
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) {
    return forwarded.split(",")[0]?.trim() || "unknown";
  }
  return request.headers.get("x-real-ip")?.trim() || "unknown";
}

export async function POST(request: NextRequest) {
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
