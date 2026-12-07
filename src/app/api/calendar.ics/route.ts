import { NextRequest } from "next/server";
import { jsonError, zodErrorResponse } from "@/lib/http";
import { buildResourcesIcs } from "@/lib/ics";
import {
  readRemoteResourcesForQuery,
  shouldUseRemoteResources,
} from "@/lib/remote-resources";
import { getResourceIndex } from "@/lib/resource-index";
import { resourceQuerySchema } from "@/schemas/resource";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  try {
    const parsed = resourceQuerySchema.safeParse({
      q: request.nextUrl.searchParams.get("q") ?? undefined,
      category: request.nextUrl.searchParams.get("category") ?? undefined,
      featured: request.nextUrl.searchParams.get("featured") ?? undefined,
      sort: request.nextUrl.searchParams.get("sort") ?? undefined,
    });

    if (!parsed.success) {
      return zodErrorResponse(parsed.error);
    }

    const upcomingParam = request.nextUrl.searchParams.get("upcoming");
    const onlyUpcoming = upcomingParam === "1" || upcomingParam === "true";
    const download = request.nextUrl.searchParams.get("download") === "1";

    const resources = shouldUseRemoteResources()
      ? await readRemoteResourcesForQuery(request.nextUrl.searchParams)
      : (await getResourceIndex()).index.query(parsed.data);
    const calendarName = parsed.data.category
      ? `江财OFFER · ${parsed.data.category}日程`
      : "江财OFFER 校招与竞赛日程";

    const ics = buildResourcesIcs(resources, {
      calendarName,
      onlyUpcoming,
    });

    const disposition = download
      ? 'attachment; filename="jufe-offer-deadlines.ics"'
      : 'inline; filename="jufe-offer-deadlines.ics"';

    return new Response(ics, {
      status: 200,
      headers: {
        "Content-Type": "text/calendar; charset=utf-8",
        "Content-Disposition": disposition,
        "Cache-Control": "public, max-age=300, stale-while-revalidate=600",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch {
    return jsonError("日历订阅流暂时无法生成，请稍后重试。", 500);
  }
}
