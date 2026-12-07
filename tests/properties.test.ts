import http from "node:http";
import { performance } from "node:perf_hooks";
import fc from "fast-check";
import { chromium } from "playwright";
import { describe, expect, it } from "vitest";
import { CATEGORY_VALUES } from "@/data/categories";
import {
  formatShanghaiDateTimeLocal,
  getDeadlineStatus,
  getShanghaiCalendarDate,
  isPastDeadline,
  isValidTimeRange,
  parseShanghaiDateTimeInput,
} from "@/lib/deadline";
import { buildResourcesIcs, escapeIcsText, foldIcsLine } from "@/lib/ics";
import { extractLinkMetadata } from "@/lib/link-metadata";
import { consumeRateLimit, getRateLimitBucketCount } from "@/lib/rate-limit";
import { createResourceIndex, type ResourceQueryOptions } from "@/lib/resource-index";
import type { ResourceDto } from "@/lib/resources";
import {
  assertSafePublicUrl,
  createPinnedLookup,
  isPrivateOrReservedIp,
  safeFetchPublicUrl,
  SsrfValidationError,
  validatePublicHttpUrl,
} from "@/lib/ssrf";
import { normalizeTags, parseTags, stringifyTags } from "@/lib/tags";
import {
  createSafeBrowserRouteHandler,
  isAllowedBrowserRequestUrl,
  JUFE_OFFER_FRIEND_LINK,
  verifyReciprocalLink,
} from "../scripts/friend-link-bot";

const arbTag = fc.string({
  unit: fc.constantFrom(
    ..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_+#. 前端后端算法校招竞赛,， \t",
  ),
  minLength: 0,
  maxLength: 24,
});

const arbResourceDto: fc.Arbitrary<ResourceDto> = fc.record({
  id: fc.uuid(),
  title: fc.string({ minLength: 1, maxLength: 40 }),
  description: fc.string({ minLength: 1, maxLength: 80 }),
  url: fc.constant("https://example.com/resource"),
  category: fc.constantFrom(...CATEGORY_VALUES),
  tags: fc.array(arbTag, { maxLength: 6 }).map((raw) => normalizeTags(raw)),
  isFeatured: fc.boolean(),
  origin: fc.constantFrom("SEED" as const, "MANUAL" as const, "OPENCLAW" as const),
  startsAt: fc.option(
    fc
      .date({
        min: new Date("2025-01-01T00:00:00Z"),
        max: new Date("2027-06-01T00:00:00Z"),
        noInvalidDate: true,
      })
      .map((d) => d.toISOString()),
    { nil: null },
  ),
  deadlineAt: fc.option(
    fc
      .date({
        min: new Date("2025-06-01T00:00:00Z"),
        max: new Date("2028-01-01T00:00:00Z"),
        noInvalidDate: true,
      })
      .map((d) => d.toISOString()),
    { nil: null },
  ),
  createdAt: fc
    .date({
      min: new Date("2024-01-01T00:00:00Z"),
      max: new Date("2027-01-01T00:00:00Z"),
      noInvalidDate: true,
    })
    .map((d) => d.toISOString()),
  updatedAt: fc
    .date({
      min: new Date("2024-01-01T00:00:00Z"),
      max: new Date("2027-01-01T00:00:00Z"),
      noInvalidDate: true,
    })
    .map((d) => d.toISOString()),
  repository: fc.constant(null),
});

function bruteForceQuery(
  items: readonly ResourceDto[],
  opts: ResourceQueryOptions,
): ResourceDto[] {
  const q = (opts.q ?? "").trim().toLowerCase();
  const onlyFeatured = opts.featured === "1" || opts.featured === "true";

  const filtered = items.filter((item) => {
    if (opts.category && item.category !== opts.category) return false;
    if (onlyFeatured && !item.isFeatured) return false;
    if (q) {
      const hit =
        item.title.toLowerCase().includes(q) ||
        item.description.toLowerCase().includes(q) ||
        item.category.toLowerCase().includes(q) ||
        item.tags.some((tag) => tag.toLowerCase().includes(q));
      if (!hit) return false;
    }
    return true;
  });

  return filtered.sort((a, b) => {
    if (opts.sort === "title") {
      if (a.title !== b.title) return a.title < b.title ? -1 : 1;
      const uDiff = new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
      if (uDiff !== 0) return uDiff;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    }
    const cDiff = new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
    if (cDiff !== 0) return cDiff;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

describe("Property 1: Resource search index matches brute-force oracle", () => {
  it("matches brute-force filter, search, and sort across arbitrary datasets and queries", () => {
    fc.assert(
      fc.property(
        fc.array(arbResourceDto, { maxLength: 40 }),
        fc.record({
          q: fc.option(fc.string({ maxLength: 16 }), { nil: undefined }),
          category: fc.option(fc.constantFrom(...CATEGORY_VALUES), { nil: undefined }),
          featured: fc.option(
            fc.constantFrom(
              "1" as const,
              "true" as const,
              "0" as const,
              "false" as const,
            ),
            { nil: undefined },
          ),
          sort: fc.option(fc.constantFrom("newest" as const, "title" as const), {
            nil: undefined,
          }),
        }),
        (items, opts) => {
          const index = createResourceIndex(items);
          const actual = index.query(opts);
          const expected = bruteForceQuery(items, opts);
          expect(actual.map((item) => item.id)).toEqual(expected.map((item) => item.id));

          // Serialized cache hit and miss must match exact JSON output.
          const json1 = index.querySerializedJson(opts);
          const json2 = index.querySerializedJson(opts);
          expect(json1).toBe(json2);
          expect(JSON.parse(json1)).toEqual({ data: expected });
        },
      ),
      { numRuns: 200 },
    );
  });

  it("finds substrings extracted directly from any indexed item", () => {
    fc.assert(
      fc.property(
        fc.array(arbResourceDto, { minLength: 1, maxLength: 30 }),
        fc.nat(),
        (items, pick) => {
          const target = items[pick % items.length]!;
          const trimmedTitle = target.title.trim();
          fc.pre(trimmedTitle.length > 0);
          const sliceLen = Math.min(trimmedTitle.length, 4);
          const query = trimmedTitle.slice(0, sliceLen);

          const index = createResourceIndex(items);
          const result = index.query({ q: query });
          expect(result.some((item) => item.id === target.id)).toBe(true);
        },
      ),
      { numRuns: 150 },
    );
  });
});

describe("Property 2: Tag serialization round-trip and canonicalization", () => {
  it("preserves idempotence, strips commas/spaces, and deduplicates case-insensitively", () => {
    fc.assert(
      fc.property(fc.array(arbTag, { maxLength: 16 }), (rawTags) => {
        const serialized = stringifyTags(rawTags);
        const parsed = parseTags(serialized);
        const reserialized = stringifyTags(parsed);

        expect(reserialized).toBe(serialized);
        expect(parsed).toEqual(normalizeTags(rawTags));

        const seenLower = new Set<string>();
        for (const tag of parsed) {
          expect(tag.length).toBeGreaterThan(0);
          expect(tag).toBe(tag.trim());
          expect(tag).not.toMatch(/[,，]/);
          expect(seenLower.has(tag.toLowerCase())).toBe(false);
          seenLower.add(tag.toLowerCase());
        }
      }),
      { numRuns: 250 },
    );
  });

  it("parses legacy mixed Chinese/English comma strings identically to arrays", () => {
    fc.assert(
      fc.property(
        fc.array(arbTag, { maxLength: 12 }),
        fc.constantFrom(",", "，", " , ", " ， "),
        (rawTags, separator) => {
          const legacyString = rawTags.join(separator);
          expect(parseTags(legacyString)).toEqual(normalizeTags(rawTags));
        },
      ),
      { numRuns: 200 },
    );
  });
});

describe("Property 3: RFC 5545 .ics escaping and 75-octet UTF-8 folding", () => {
  it("folds every physical line to <= 75 UTF-8 octets without corrupting multibyte chars", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 0, maxLength: 240 }),
        fc.array(
          fc.constantFrom(
            "江",
            "财",
            "校",
            "招",
            "竞",
            "赛",
            "🚀",
            ",",
            ";",
            "\\",
            "\n",
            "A",
          ),
          {
            maxLength: 100,
          },
        ),
        (asciiPart, mixedChars) => {
          const rawLine = `SUMMARY:${escapeIcsText(asciiPart + mixedChars.join(""))}`;
          const folded = foldIcsLine(rawLine);
          const physicalLines = folded.split("\r\n");

          for (const line of physicalLines) {
            expect(Buffer.byteLength(line, "utf8")).toBeLessThanOrEqual(75);
            expect(line).not.toContain("\uFFFD");
          }

          // Unfolding RFC 5545 CRLF+SPACE must exactly recover the original logical line.
          const unfolded = folded.replace(/\r\n /g, "");
          expect(unfolded).toBe(rawLine.replace(/\r|\n/g, ""));
        },
      ),
      { numRuns: 250 },
    );
  });

  it("emits valid CRLF-terminated VCALENDAR with properly escaped TEXT fields", () => {
    fc.assert(
      fc.property(fc.array(arbResourceDto, { maxLength: 12 }), (resources) => {
        const ics = buildResourcesIcs(resources, {
          generatedAt: new Date("2026-10-01T12:00:00Z"),
        });

        expect(ics.startsWith("BEGIN:VCALENDAR\r\n")).toBe(true);
        expect(ics.endsWith("END:VCALENDAR\r\n")).toBe(true);

        // No bare LF outside CRLF.
        const withoutCrlf = ics.replace(/\r\n/g, "");
        expect(withoutCrlf).not.toContain("\n");
        expect(withoutCrlf).not.toContain("\r");

        const physicalLines = ics.slice(0, -2).split("\r\n");
        for (const line of physicalLines) {
          expect(Buffer.byteLength(line, "utf8")).toBeLessThanOrEqual(75);
        }

        const expectedEventCount = resources.filter((r) =>
          Boolean(r.deadlineAt || r.startsAt),
        ).length;
        const beginEventCount = physicalLines.filter((l) => l === "BEGIN:VEVENT").length;
        const endEventCount = physicalLines.filter((l) => l === "END:VEVENT").length;
        expect(beginEventCount).toBe(expectedEventCount);
        expect(endEventCount).toBe(expectedEventCount);
      }),
      { numRuns: 150 },
    );
  });

  it("uses TRIGGER;RELATED=END:-P1D when deadlineAt is present even if startsAt is earlier", () => {
    const ics = buildResourcesIcs([
      {
        id: "ddl-alarm-test",
        title: "2026 春招网申",
        description: "同时包含开始和截止时间",
        url: "https://example.com/spring",
        category: "实习与校招",
        tags: ["校招"],
        isFeatured: true,
        origin: "MANUAL",
        startsAt: "2026-09-01T00:00:00.000Z",
        deadlineAt: "2026-10-01T15:59:59.000Z",
        createdAt: "2026-08-20T00:00:00.000Z",
        updatedAt: "2026-08-20T00:00:00.000Z",
        repository: null,
      },
    ]);
    expect(ics).toContain("TRIGGER;RELATED=END:-P1D\r\n");
  });
});

describe("Property 4: SSRF URL & IP closure", () => {
  it("rejects 100% of private, loopback, link-local, CGNAT, multicast, and reserved IPv4 addresses", () => {
    const arbPrivateIpv4 = fc.oneof(
      fc.tuple(
        fc.constant(0),
        fc.integer({ min: 0, max: 255 }),
        fc.integer({ min: 0, max: 255 }),
        fc.integer({ min: 0, max: 255 }),
      ),
      fc.tuple(
        fc.constant(10),
        fc.integer({ min: 0, max: 255 }),
        fc.integer({ min: 0, max: 255 }),
        fc.integer({ min: 0, max: 255 }),
      ),
      fc.tuple(
        fc.constant(100),
        fc.integer({ min: 64, max: 127 }),
        fc.integer({ min: 0, max: 255 }),
        fc.integer({ min: 0, max: 255 }),
      ),
      fc.tuple(
        fc.constant(127),
        fc.integer({ min: 0, max: 255 }),
        fc.integer({ min: 0, max: 255 }),
        fc.integer({ min: 0, max: 255 }),
      ),
      fc.tuple(
        fc.constant(169),
        fc.constant(254),
        fc.integer({ min: 0, max: 255 }),
        fc.integer({ min: 0, max: 255 }),
      ),
      fc.tuple(
        fc.constant(172),
        fc.integer({ min: 16, max: 31 }),
        fc.integer({ min: 0, max: 255 }),
        fc.integer({ min: 0, max: 255 }),
      ),
      fc.tuple(
        fc.constant(192),
        fc.constant(168),
        fc.integer({ min: 0, max: 255 }),
        fc.integer({ min: 0, max: 255 }),
      ),
      fc.tuple(
        fc.integer({ min: 224, max: 255 }),
        fc.integer({ min: 0, max: 255 }),
        fc.integer({ min: 0, max: 255 }),
        fc.integer({ min: 0, max: 255 }),
      ),
    );

    fc.assert(
      fc.property(arbPrivateIpv4, ([a, b, c, d]) => {
        const ip = `${a}.${b}.${c}.${d}`;
        expect(isPrivateOrReservedIp(ip)).toBe(true);
        expect(() => validatePublicHttpUrl(`http://${ip}/`)).toThrow(SsrfValidationError);
        // Also check IPv4-mapped IPv6 form (both dotted and hex) and 6to4 form.
        expect(() => validatePublicHttpUrl(`http://[::ffff:${ip}]/`)).toThrow(
          SsrfValidationError,
        );
        const hi = ((a << 8) | b).toString(16);
        const lo = ((c << 8) | d).toString(16);
        expect(isPrivateOrReservedIp(`::ffff:${hi}:${lo}`)).toBe(true);
        expect(isPrivateOrReservedIp(`2002:${hi}:${lo}::1`)).toBe(true);
      }),
      { numRuns: 300 },
    );
  });

  it("rejects non-http(s) protocols, credentials, localhost, internal suffixes, and IPv6 ULA/link-local", () => {
    const blockedUrls = [
      "file:///etc/passwd",
      "ftp://example.com/file",
      "gopher://127.0.0.1:6379/_INFO",
      "javascript:alert(1)",
      "data:text/html,<h1>x</h1>",
      "http://user:pass@example.com/",
      "http://localhost:3000/",
      "http://sub.localhost/",
      "http://metadata.google.internal/computeMetadata/v1/",
      "http://redis.internal/",
      "http://printer.local/",
      "http://169.254.169.254/latest/meta-data/",
      "http://[::1]/",
      "http://[::]/",
      "http://[fe80::1]/",
      "http://[fc00::1]/",
      "http://[fd12:3456::1]/",
      "http://[::ffff:169.254.169.254]/",
      "http://[::ffff:7f00:1]/",
      "http://[::ffff:0:127.0.0.1]/",
      "http://[::ffff:0:169.254.169.254]/",
      "http://[2001:2::1]/",
      "http://[4000::1]/",
      "http://2130706433/",
      "http://0x7f000001/",
      "http://redis:6379/",
    ];

    for (const url of blockedUrls) {
      expect(() => validatePublicHttpUrl(url), `expected rejection for ${url}`).toThrow(
        SsrfValidationError,
      );
    }

    // Property: ANY IPv6 outside Global Unicast 2000::/3 is strictly rejected.
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 0xffff }).filter((g0) => (g0 & 0xe000) !== 0x2000),
        fc.integer({ min: 0, max: 0xffff }),
        fc.integer({ min: 1, max: 0xffff }),
        (g0, g1, g7) => {
          const ip = `${g0.toString(16)}:${g1.toString(16)}::${g7.toString(16)}`;
          expect(isPrivateOrReservedIp(ip)).toBe(true);
        },
      ),
      { numRuns: 200 },
    );

    expect(
      validatePublicHttpUrl("https://github.com/woodfishhhh/jufe-offer").hostname,
    ).toBe("github.com");
    expect(isPrivateOrReservedIp("8.8.8.8")).toBe(false);
    expect(isPrivateOrReservedIp("2606:4700:4700::1111")).toBe(false);
  });

  it("pins connection lookup to the single verified IP (anti-TOCTOU DNS rebinding) and strips cross-origin auth headers", async () => {
    await expect(
      assertSafePublicUrl("https://rebind.example.com/", async () => [
        { address: "127.0.0.1", family: 4 },
      ]),
    ).rejects.toThrow(SsrfValidationError);

    // P0-1: TTL=0 DNS rebinding simulation — call 1 returns public IP, call 2 would return 127.0.0.1.
    let dnsCalls = 0;
    const pinnedTargets: Array<{ address: string; family: 4 | 6 }> = [];
    const seenHeaders: Array<Record<string, string>> = [];

    const result = await safeFetchPublicUrl("https://origin-a.example.com/start", {
      headers: {
        Authorization: "Bearer super-secret",
        Cookie: "session=abc",
        Accept: "text/html",
      },
      dnsLookup: async (host) => {
        dnsCalls += 1;
        if (host === "origin-a.example.com") {
          return dnsCalls === 1
            ? [{ address: "93.184.216.34", family: 4 }]
            : [{ address: "127.0.0.1", family: 4 }];
        }
        return [{ address: "93.184.216.35", family: 4 }];
      },
      transport: async ({ target, headers }) => {
        pinnedTargets.push({ address: target.address, family: target.family });
        seenHeaders.push(headers);
        if (target.url.hostname === "origin-a.example.com") {
          return {
            status: 302,
            location: "https://origin-b.example.com/final",
            contentType: "",
            body: "",
          };
        }
        return {
          status: 200,
          location: null,
          contentType: "text/html",
          body: "<title>OK</title>",
        };
      },
    });

    expect(result.status).toBe(200);
    expect(dnsCalls).toBe(2); // Exactly once per hop, never re-queried on connect!
    expect(pinnedTargets).toEqual([
      { address: "93.184.216.34", family: 4 },
      { address: "93.184.216.35", family: 4 },
    ]);
    // Hop 1 keeps same-origin headers; hop 2 (cross-origin) strips Authorization & Cookie.
    expect(seenHeaders[0]?.Authorization).toBe("Bearer super-secret");
    expect(seenHeaders[1]?.Authorization).toBeUndefined();
    expect(seenHeaders[1]?.Cookie).toBeUndefined();
    expect(seenHeaders[1]?.Accept).toBe("text/html");

    // Verify createPinnedLookup always returns the pinned address regardless of hostname.
    const pinnedLookup = createPinnedLookup("93.184.216.34", 4);
    await new Promise<void>((resolve, reject) => {
      pinnedLookup("rebind.attacker.example", { all: true }, (err, list) => {
        if (err) return reject(err);
        expect(list).toEqual([{ address: "93.184.216.34", family: 4 }]);
        resolve();
      });
    });

    // Verify fetchImpl path cancels response body on 3xx redirect and blocks metadata target.
    let cancelled = false;
    await expect(
      safeFetchPublicUrl("https://public.example.com/start", {
        dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
        fetchImpl: async () =>
          new Response(
            new ReadableStream({
              cancel() {
                cancelled = true;
              },
            }),
            {
              status: 302,
              headers: { location: "http://169.254.169.254/latest/meta-data/" },
            },
          ),
      }),
    ).rejects.toThrow(SsrfValidationError);
    expect(cancelled).toBe(true);

    // P0-3: Friend-link bot Playwright route guard blocks private & DNS-rebound URLs.
    expect(
      await isAllowedBrowserRequestUrl("http://169.254.169.254/latest/meta-data/"),
    ).toBe(false);
    expect(await isAllowedBrowserRequestUrl("http://[::ffff:0:127.0.0.1]/")).toBe(false);
    expect(
      await isAllowedBrowserRequestUrl("https://rebind.example.com/", async () => [
        { address: "127.0.0.1", family: 4 },
      ]),
    ).toBe(false);
    expect(
      await isAllowedBrowserRequestUrl("https://public.example.com/", async () => [
        { address: "93.184.216.34", family: 4 },
      ]),
    ).toBe(true);
  });

  it("P0-3 (R2): verifyReciprocalLink aborts immediately on SsrfValidationError without browser fallback, and Playwright route proxy blocks 302->127.0.0.1 with 0 internal hits", async () => {
    // (a) SsrfValidationError in fetchText MUST never trigger renderPageText browser fallback.
    let browserFallbackCalls = 0;
    const ssrfVerify = await verifyReciprocalLink(
      "https://evil-redirect.example.com/links",
      JUFE_OFFER_FRIEND_LINK,
      {
        fetchText: async () => {
          throw new SsrfValidationError("blocked redirect to 127.0.0.1", "private_ipv4");
        },
        renderPageText: async () => {
          browserFallbackCalls += 1;
          return "<html>should never run</html>";
        },
      },
    );
    expect(ssrfVerify.found).toBe(false);
    expect(ssrfVerify.indeterminate).toBeUndefined();
    expect(browserFallbackCalls).toBe(0);

    // (b) Live local victim server on 127.0.0.1 + real Chromium Playwright context.route proxy.
    let victimHits = 0;
    const victimServer = http.createServer((_req, res) => {
      victimHits += 1;
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("INTERNAL_SECRET");
    });
    await new Promise<void>((resolve) => victimServer.listen(0, "127.0.0.1", resolve));
    const address = victimServer.address();
    const victimPort = typeof address === "object" && address ? address.port : 0;

    const browser = await chromium.launch({ headless: true });
    try {
      const context = await browser.newContext({ serviceWorkers: "block" });
      const routeHandler = createSafeBrowserRouteHandler({
        dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
        transport: async ({ target }) => {
          if (target.url.hostname === "evil-redirect.example.com") {
            return {
              status: 302,
              location: `http://127.0.0.1:${victimPort}/secret`,
              contentType: "",
              body: "",
            };
          }
          return {
            status: 200,
            location: null,
            contentType: "text/html; charset=utf-8",
            body: "<html><body><a href='https://jufe.woodfish.site/'>ok</a></body></html>",
          };
        },
      });
      await context.route("**/*", routeHandler);
      const page = await context.newPage();

      // 302 -> 127.0.0.1 must be aborted before hitting victimServer.
      await expect(
        page.goto("https://evil-redirect.example.com/links", { timeout: 5_000 }),
      ).rejects.toThrow();
      expect(victimHits).toBe(0);

      // Non-http(s) scheme must be aborted directly by route handler.
      const filePage = await context.newPage();
      await expect(
        filePage.goto("file:///etc/passwd", { timeout: 5_000 }),
      ).rejects.toThrow();
      expect(victimHits).toBe(0);

      // Legitimate public page still fulfills cleanly without ever calling route.continue().
      const okPage = await context.newPage();
      const okResponse = await okPage.goto("https://good-friend.example.com/links", {
        timeout: 5_000,
      });
      expect(okResponse?.status()).toBe(200);
      expect(await okPage.content()).toContain("https://jufe.woodfish.site/");
      expect(victimHits).toBe(0);
    } finally {
      await browser.close();
      await new Promise<void>((resolve) => victimServer.close(() => resolve()));
    }
  });

  it("P0-2/P2-1/P1-2: HTML metadata parser is O(N) (<20ms on 64KB adversarial ReDoS), keeps apostrophes, avoids double-decoding, and never sends GITHUB_TOKEN", async () => {
    const evilHtml = '<meta property="og:title" '.repeat(2500);
    const t0 = performance.now();
    const evilResult = await extractLinkMetadata("https://example.com/redos", {
      safeFetch: async (url) => ({
        url,
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: evilHtml,
      }),
    });
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(20);
    expect(evilResult.title).toBe("example.com");

    // P2-1: apostrophe inside double quotes & single-pass entity decoding.
    const edgeResult = await extractLinkMetadata("https://example.com/guide", {
      safeFetch: async (url) => ({
        url,
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: `<html><head><title>A &amp;lt;b&amp;gt; B</title><meta name="description" content="Woodfish's campus guide" /></head></html>`,
      }),
    });
    expect(edgeResult.title).toBe("A &lt;b&gt; B");
    expect(edgeResult.description).toBe("Woodfish's campus guide");

    // P1-2: Privileged GITHUB_TOKEN must NOT be forwarded by extractLinkMetadata.
    const prevToken = process.env.GITHUB_TOKEN;
    const prevPublicToken = process.env.GITHUB_PUBLIC_METADATA_TOKEN;
    process.env.GITHUB_TOKEN = "ghp_privileged_secret_should_never_leak";
    delete process.env.GITHUB_PUBLIC_METADATA_TOKEN;
    try {
      let forwardedAuth: string | undefined;
      await extractLinkMetadata("https://github.com/woodfishhhh/jufe-offer", {
        safeFetch: async (url, opts) => {
          forwardedAuth = opts?.headers?.Authorization;
          return {
            url,
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ name: "jufe-offer", description: "test" }),
          };
        },
      });
      expect(forwardedAuth).toBeUndefined();
    } finally {
      if (prevToken === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prevToken;
      if (prevPublicToken === undefined) delete process.env.GITHUB_PUBLIC_METADATA_TOKEN;
      else process.env.GITHUB_PUBLIC_METADATA_TOKEN = prevPublicToken;
    }

    // P1-2: Rate limiter enforces bounded bucket map capacity under IP flood.
    for (let i = 0; i < 2300; i += 1) {
      consumeRateLimit(`flood-test:${i}`, { maxAttempts: 5, windowMs: 60_000 });
    }
    expect(getRateLimitBucketCount()).toBeLessThanOrEqual(2048);
  });
});

describe("Property 5: DDL Asia/Shanghai 23:59 boundary & time range invariants", () => {
  it("never expires a Shanghai 23:59 deadline prematurely before the Beijing cutoff", () => {
    const deadlineIso = parseShanghaiDateTimeInput("2026-10-01", "deadline");
    expect(deadlineIso).toBe("2026-10-01T15:59:59.000Z");
    expect(getShanghaiCalendarDate(deadlineIso!)).toBe("2026-10-01");

    // 23:58:59 Beijing time (15:58:59 UTC) — still active on Oct 1!
    const oneMinuteBefore = new Date("2026-10-01T23:58:59+08:00");
    expect(isPastDeadline(deadlineIso!, oneMinuteBefore)).toBe(false);
    const statusBefore = getDeadlineStatus(deadlineIso!, oneMinuteBefore);
    expect(statusBefore.isExpired).toBe(false);
    expect(statusBefore.urgency).toBe("critical");

    // Exact cutoff 23:59:59+08:00 — still not expired (remainingMs === 0).
    const exactCutoff = new Date("2026-10-01T23:59:59+08:00");
    expect(isPastDeadline(deadlineIso!, exactCutoff)).toBe(false);

    // Next day 00:00:00+08:00 (16:00:00 UTC) — now expired!
    const nextDay = new Date("2026-10-02T00:00:00+08:00");
    expect(isPastDeadline(deadlineIso!, nextDay)).toBe(true);
    expect(getDeadlineStatus(deadlineIso!, nextDay).urgency).toBe("expired");

    // P2-3: Overflowed calendar dates must be rejected even with explicit timezone offsets.
    expect(parseShanghaiDateTimeInput("2026-02-30", "deadline")).toBeNull();
    expect(
      parseShanghaiDateTimeInput("2026-02-30T23:59:59+08:00", "deadline"),
    ).toBeNull();
    expect(parseShanghaiDateTimeInput("2026-04-31T12:00:00Z", "start")).toBeNull();
    expect(parseShanghaiDateTimeInput("2024-02-29T23:59:59+08:00", "deadline")).toBe(
      "2024-02-29T15:59:59.000Z",
    );
  });

  it("round-trips Shanghai wall-clock datetime-local values across arbitrary dates", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 2024, max: 2030 }),
        fc.integer({ min: 1, max: 12 }),
        fc.integer({ min: 1, max: 28 }),
        fc.integer({ min: 0, max: 23 }),
        fc.integer({ min: 0, max: 59 }),
        (year, month, day, hour, minute) => {
          const pad = (n: number) => String(n).padStart(2, "0");
          const localInput = `${year}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}`;
          const iso = parseShanghaiDateTimeInput(localInput, "deadline");
          expect(iso).not.toBeNull();
          expect(formatShanghaiDateTimeLocal(iso)).toBe(localInput);
          expect(getShanghaiCalendarDate(iso!)).toBe(`${year}-${pad(month)}-${pad(day)}`);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("enforces startsAt <= deadlineAt invariant symmetrically", () => {
    fc.assert(
      fc.property(
        fc.date({
          min: new Date("2024-01-01T00:00:00Z"),
          max: new Date("2028-01-01T00:00:00Z"),
          noInvalidDate: true,
        }),
        fc.date({
          min: new Date("2024-01-01T00:00:00Z"),
          max: new Date("2028-01-01T00:00:00Z"),
          noInvalidDate: true,
        }),
        (a, b) => {
          expect(isValidTimeRange(a, b)).toBe(a.getTime() <= b.getTime());
        },
      ),
      { numRuns: 200 },
    );
  });
});
