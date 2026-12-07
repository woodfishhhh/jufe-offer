import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "jufe-offer-inv-"));
const dbPath = path.join(tempDir, "test-invariants.db");
const dbUrl = `file:${dbPath.replace(/\\/g, "/")}`;
process.env.DATABASE_URL = dbUrl;

describe("Invariant proofs against real SQLite database", () => {
  beforeAll(() => {
    execFileSync(
      process.platform === "win32" ? "cmd" : "npx",
      process.platform === "win32"
        ? ["/c", "npx", "prisma", "db", "push", "--skip-generate"]
        : ["prisma", "db", "push", "--skip-generate"],
      {
        cwd: process.cwd(),
        env: { ...process.env, DATABASE_URL: dbUrl },
        stdio: "pipe",
      },
    );
  });

  afterAll(async () => {
    const { prisma } = await import("@/lib/prisma");
    await prisma.$disconnect();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("Counterexample 1: 12-way concurrent approveCandidate creates exactly 1 Resource and invalidates cache", async () => {
    const { prisma } = await import("@/lib/prisma");
    const { approveCandidate, CandidateStateConflictError } =
      await import("@/lib/candidates");
    const { getResourceIndex, invalidateResourceIndex } =
      await import("@/lib/resource-index");

    invalidateResourceIndex();
    // Warm the cache before approval so we also verify immediate invalidation.
    const before = await getResourceIndex();
    expect(before.cacheHit).toBe(false);
    expect(before.index.size).toBe(0);

    const warmHit = await getResourceIndex();
    expect(warmHit.cacheHit).toBe(true);

    const candidate = await prisma.candidate.create({
      data: {
        externalId: "race-test-001",
        dedupeKey: "race-dedupe-001",
        category: "COMPETITION",
        title: "2026 全国大学生算法竞赛",
        summary: "并发审批防重复创建测试样例",
        sourceType: "OFFICIAL_PAGE",
        sourceName: "竞赛官网",
        sourceUrl: "https://example.org/race-contest-2026",
        officialUrl: "https://example.org/race-contest-2026",
        deadline: new Date("2026-12-20T15:59:59.000Z"),
        tags: JSON.stringify(["竞赛", "算法"]),
        discoveredAt: new Date("2026-10-01T00:00:00.000Z"),
        ingestDisposition: "REVIEW_REQUIRED",
        status: "PENDING",
      },
    });

    const CONCURRENCY = 12;
    const outcomes = await Promise.allSettled(
      Array.from({ length: CONCURRENCY }, () => approveCandidate(candidate.id)),
    );

    const fulfilled = outcomes.filter((r) => r.status === "fulfilled");
    const rejected = outcomes.filter(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(CONCURRENCY - 1);
    for (const failure of rejected) {
      expect(failure.reason).toBeInstanceOf(CandidateStateConflictError);
    }

    const totalResources = await prisma.resource.count({
      where: { url: "https://example.org/race-contest-2026" },
    });
    expect(totalResources).toBe(1);

    const updatedCandidate = await prisma.candidate.findUniqueOrThrow({
      where: { id: candidate.id },
    });
    expect(updatedCandidate.status).toBe("APPROVED");
    expect(updatedCandidate.resourceId).toBeTruthy();

    // Immediately readable with zero stale cache after approval!
    const after = await getResourceIndex();
    expect(after.cacheHit).toBe(false);
    expect(after.index.query({ q: "算法竞赛" })).toHaveLength(1);
  });

  it("Link metadata extraction handles GitHub repos, general websites, and enforces SSRF closure", async () => {
    const { extractLinkMetadata } = await import("@/lib/link-metadata");
    const { SsrfValidationError } = await import("@/lib/ssrf");

    const ghMeta = await extractLinkMetadata(
      "https://github.com/woodfishhhh/jufe-offer/",
      {
        safeFetch: async (url) => {
          expect(url).toBe("https://api.github.com/repos/woodfishhhh/jufe-offer");
          return {
            url,
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              name: "jufe-offer",
              html_url: "https://github.com/woodfishhhh/jufe-offer",
              description: "江财学生校招与学习资源导航",
              stargazers_count: 128,
              language: "TypeScript",
              topics: ["nextjs", "campus", "TypeScript"],
            }),
          };
        },
      },
    );

    expect(ghMeta.kind).toBe("github");
    expect(ghMeta.title).toBe("jufe-offer");
    expect(ghMeta.stars).toBe(128);
    expect(ghMeta.language).toBe("TypeScript");
    expect(ghMeta.suggestedTags).toEqual(["TypeScript", "nextjs", "campus", "开源"]);

    const webMeta = await extractLinkMetadata("https://roadmap.sh/frontend", {
      safeFetch: async (url) => ({
        url,
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: `<html><head><title>Frontend Developer Roadmap</title><meta name="description" content="Step by step guide to becoming a modern frontend developer." /><meta name="keywords" content="frontend, react, 前端" /></head></html>`,
      }),
    });

    expect(webMeta.kind).toBe("website");
    expect(webMeta.title).toBe("Frontend Developer Roadmap");
    expect(webMeta.description).toContain("modern frontend developer");
    expect(webMeta.suggestedTags).toEqual(["frontend", "react", "前端"]);

    await expect(
      extractLinkMetadata("http://169.254.169.254/latest/meta-data/"),
    ).rejects.toThrow(SsrfValidationError);
  });
});
