import { prisma } from "@/lib/prisma";
import { toResourceDto, type ResourceDto } from "@/lib/resources";

export type ResourceQueryOptions = {
  q?: string;
  category?: string;
  featured?: "1" | "true" | "0" | "false";
  sort?: "newest" | "title";
};

type IndexedRecord = {
  dto: ResourceDto;
  titleLower: string;
  descriptionLower: string;
  categoryLower: string;
  tagsLower: string[];
  haystack: string;
  createdAtMs: number;
  updatedAtMs: number;
};

export interface ResourceSearchIndex {
  readonly size: number;
  readonly all: readonly ResourceDto[];
  query(options?: ResourceQueryOptions): ResourceDto[];
  querySerializedJson(options?: ResourceQueryOptions): string;
}

function compareByNewest(a: IndexedRecord, b: IndexedRecord): number {
  if (a.createdAtMs !== b.createdAtMs) {
    return b.createdAtMs - a.createdAtMs;
  }
  return a.dto.id < b.dto.id ? -1 : a.dto.id > b.dto.id ? 1 : 0;
}

function compareByTitle(a: IndexedRecord, b: IndexedRecord): number {
  if (a.dto.title !== b.dto.title) {
    return a.dto.title < b.dto.title ? -1 : 1;
  }
  if (a.updatedAtMs !== b.updatedAtMs) {
    return b.updatedAtMs - a.updatedAtMs;
  }
  return a.dto.id < b.dto.id ? -1 : a.dto.id > b.dto.id ? 1 : 0;
}

function recordMatchesQuery(record: IndexedRecord, normalizedQ: string): boolean {
  return (
    record.titleLower.includes(normalizedQ) ||
    record.descriptionLower.includes(normalizedQ) ||
    record.categoryLower.includes(normalizedQ) ||
    record.tagsLower.some((tag) => tag.includes(normalizedQ))
  );
}

function buildHaystack(dto: ResourceDto): string {
  // Match all 4 Prisma columns: title, description, category, tags (including JSON-like separators).
  return [dto.title, dto.description, dto.category, dto.tags.join("\u0001")]
    .join("\u0000")
    .toLowerCase();
}

function extractIndexKeys(text: string): Set<string> {
  const keys = new Set<string>();
  const chars = Array.from(text);
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i];
    if (ch === "\u0000" || ch === "\u0001" || ch === " ") continue;
    keys.add(ch);
    if (i + 1 < chars.length) {
      const next = chars[i + 1];
      if (next !== "\u0000" && next !== "\u0001" && next !== " ") {
        keys.add(ch + next);
      }
    }
  }
  return keys;
}

function extractQueryGrams(normalizedQuery: string): string[] {
  const grams = new Set<string>();
  const chars = Array.from(normalizedQuery);
  if (chars.length === 1) {
    const ch = chars[0];
    if (ch && ch !== " ") grams.add(ch);
    return Array.from(grams);
  }
  for (let i = 0; i < chars.length - 1; i += 1) {
    const a = chars[i];
    const b = chars[i + 1];
    if (a && b && a !== " " && b !== " ") {
      grams.add(a + b);
    }
  }
  if (grams.size === 0) {
    for (const ch of chars) {
      if (ch !== " ") grams.add(ch);
    }
  }
  return Array.from(grams);
}

function intersectSortedArrays(a: number[], b: number[]): number[] {
  const result: number[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const av = a[i]!;
    const bv = b[j]!;
    if (av === bv) {
      result.push(av);
      i += 1;
      j += 1;
    } else if (av < bv) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return result;
}

function normalizeQueryKey(options: ResourceQueryOptions): string {
  const q = (options.q ?? "").trim().toLowerCase();
  const category = options.category ?? "";
  const featured = options.featured === "1" || options.featured === "true" ? "1" : "";
  const sort = options.sort === "title" ? "title" : "newest";
  return `${sort}\u001f${featured}\u001f${category}\u001f${q}`;
}

/**
 * Pure in-memory inverted bigram/unigram search index with pre-sorted orderings
 * and bounded serialized JSON response caching.
 */
export function createResourceIndex(
  resources: readonly ResourceDto[],
): ResourceSearchIndex {
  const records: IndexedRecord[] = resources.map((dto) => {
    const titleLower = dto.title.toLowerCase();
    const descriptionLower = dto.description.toLowerCase();
    const categoryLower = dto.category.toLowerCase();
    const tagsLower = dto.tags.map((tag) => tag.toLowerCase());
    return {
      dto,
      titleLower,
      descriptionLower,
      categoryLower,
      tagsLower,
      haystack: buildHaystack(dto),
      createdAtMs: new Date(dto.createdAt).getTime(),
      updatedAtMs: new Date(dto.updatedAt).getTime(),
    };
  });

  const newestRecords = [...records].sort(compareByNewest);
  const titleRecords = [...records].sort(compareByTitle);
  const allDtos = newestRecords.map((record) => record.dto);
  const titleDtos = titleRecords.map((record) => record.dto);

  const byCategoryNewest = new Map<string, number[]>();
  const byCategoryTitle = new Map<string, number[]>();
  const featuredNewest: number[] = [];
  const featuredTitle: number[] = [];
  const invertedNewest = new Map<string, number[]>();
  const invertedTitle = new Map<string, number[]>();

  function indexOrder(
    ordered: IndexedRecord[],
    categoryMap: Map<string, number[]>,
    featuredList: number[],
    invertedMap: Map<string, number[]>,
  ) {
    for (let idx = 0; idx < ordered.length; idx += 1) {
      const record = ordered[idx]!;
      const catList = categoryMap.get(record.dto.category);
      if (catList) catList.push(idx);
      else categoryMap.set(record.dto.category, [idx]);

      if (record.dto.isFeatured) {
        featuredList.push(idx);
      }

      for (const gram of extractIndexKeys(record.haystack)) {
        const postings = invertedMap.get(gram);
        if (postings) postings.push(idx);
        else invertedMap.set(gram, [idx]);
      }
    }
  }

  indexOrder(newestRecords, byCategoryNewest, featuredNewest, invertedNewest);
  indexOrder(titleRecords, byCategoryTitle, featuredTitle, invertedTitle);

  const serializedCache = new Map<string, string>();
  const MAX_SERIALIZED_CACHE_ENTRIES = 256;

  function query(options: ResourceQueryOptions = {}): ResourceDto[] {
    const sortByTitle = options.sort === "title";
    const ordered = sortByTitle ? titleRecords : newestRecords;
    const categoryMap = sortByTitle ? byCategoryTitle : byCategoryNewest;
    const featuredList = sortByTitle ? featuredTitle : featuredNewest;
    const invertedMap = sortByTitle ? invertedTitle : invertedNewest;

    const category = options.category;
    const onlyFeatured = options.featured === "1" || options.featured === "true";
    const normalizedQ = (options.q ?? "").trim().toLowerCase();

    if (!category && !onlyFeatured && !normalizedQ) {
      return [...(sortByTitle ? titleDtos : allDtos)];
    }

    const postingLists: number[][] = [];

    if (category) {
      const catList = categoryMap.get(category);
      if (!catList || catList.length === 0) return [];
      postingLists.push(catList);
    }

    if (onlyFeatured) {
      if (featuredList.length === 0) return [];
      postingLists.push(featuredList);
    }

    if (normalizedQ) {
      const grams = extractQueryGrams(normalizedQ);
      for (const gram of grams) {
        const list = invertedMap.get(gram);
        if (!list || list.length === 0) return [];
        postingLists.push(list);
      }
    }

    let candidates: number[] | null = null;
    if (postingLists.length > 0) {
      postingLists.sort((left, right) => left.length - right.length);
      candidates = postingLists[0]!;
      for (let i = 1; i < postingLists.length && candidates.length > 0; i += 1) {
        candidates = intersectSortedArrays(candidates, postingLists[i]!);
      }
    }

    if (candidates !== null) {
      if (!normalizedQ) {
        return candidates.map((idx) => ordered[idx]!.dto);
      }
      const matched: ResourceDto[] = [];
      for (const idx of candidates) {
        const record = ordered[idx]!;
        if (recordMatchesQuery(record, normalizedQ)) {
          matched.push(record.dto);
        }
      }
      return matched;
    }

    // Fallback when query consists only of characters skipped by index grams.
    const matched: ResourceDto[] = [];
    for (const record of ordered) {
      if (recordMatchesQuery(record, normalizedQ)) {
        matched.push(record.dto);
      }
    }
    return matched;
  }

  function querySerializedJson(options: ResourceQueryOptions = {}): string {
    const key = normalizeQueryKey(options);
    const cached = serializedCache.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const payload = JSON.stringify({ data: query(options) });
    if (serializedCache.size >= MAX_SERIALIZED_CACHE_ENTRIES) {
      const oldestKey = serializedCache.keys().next().value;
      if (oldestKey !== undefined) {
        serializedCache.delete(oldestKey);
      }
    }
    serializedCache.set(key, payload);
    return payload;
  }

  return {
    size: records.length,
    all: allDtos,
    query,
    querySerializedJson,
  };
}

const DEFAULT_CACHE_TTL_MS = 60_000;
const DATA_VERSION_CHECK_INTERVAL_MS = 2_000;

type IndexStoreState = {
  generation: number;
  cachedIndex: ResourceSearchIndex | null;
  loadedAtMs: number;
  lastVersionCheckMs: number;
  dbVersionStamp: string | null;
  inFlight: { generation: number; promise: Promise<ResourceSearchIndex> } | null;
};

const globalForResourceIndex = globalThis as unknown as {
  __jufeResourceIndexState?: IndexStoreState;
};

function getStoreState(): IndexStoreState {
  if (!globalForResourceIndex.__jufeResourceIndexState) {
    globalForResourceIndex.__jufeResourceIndexState = {
      generation: 0,
      cachedIndex: null,
      loadedAtMs: 0,
      lastVersionCheckMs: 0,
      dbVersionStamp: null,
      inFlight: null,
    };
  }
  return globalForResourceIndex.__jufeResourceIndexState;
}

/**
 * Connection-pool-independent lightweight DB stamp covering both Resource and
 * RepositoryProfile tables so external process writes (e.g. sync:campus-projects)
 * are reliably detected across pooled SQLite connections.
 */
async function readDbVersionStamp(): Promise<string | null> {
  try {
    const rows = await prisma.$queryRawUnsafe<
      Array<{
        rc?: number | bigint;
        rm?: number | bigint | string | null;
        pc?: number | bigint;
        pm?: number | bigint | string | null;
      }>
    >(
      "SELECT (SELECT COUNT(*) FROM Resource) AS rc, (SELECT COALESCE(MAX(updatedAt), 0) FROM Resource) AS rm, (SELECT COUNT(*) FROM RepositoryProfile) AS pc, (SELECT COALESCE(MAX(updatedAt), 0) FROM RepositoryProfile) AS pm",
    );
    const row = rows[0];
    if (!row) return null;
    return `${String(row.rc ?? 0)}:${String(row.rm ?? 0)}:${String(row.pc ?? 0)}:${String(row.pm ?? 0)}`;
  } catch {
    return null;
  }
}

/**
 * Invalidates the in-process resource search index immediately.
 * Advancing the monotonic generation also guarantees any in-flight cold load
 * started prior to a mutation cannot overwrite fresh state.
 */
export function invalidateResourceIndex(): void {
  const state = getStoreState();
  state.generation += 1;
  state.cachedIndex = null;
  state.loadedAtMs = 0;
  state.lastVersionCheckMs = 0;
  state.dbVersionStamp = null;
  state.inFlight = null;
}

export async function getResourceIndex(options?: {
  ttlMs?: number;
  forceVersionCheck?: boolean;
}): Promise<{
  index: ResourceSearchIndex;
  cacheHit: boolean;
}> {
  const state = getStoreState();
  const now = Date.now();
  const ttlMs = options?.ttlMs ?? DEFAULT_CACHE_TTL_MS;

  if (state.cachedIndex) {
    const ttlExpired = now - state.loadedAtMs >= ttlMs;
    if (!ttlExpired) {
      const shouldCheckVersion =
        options?.forceVersionCheck ||
        now - state.lastVersionCheckMs >= DATA_VERSION_CHECK_INTERVAL_MS;

      if (!shouldCheckVersion) {
        return { index: state.cachedIndex, cacheHit: true };
      }

      const currentStamp = await readDbVersionStamp();
      state.lastVersionCheckMs = now;
      if (
        currentStamp === null ||
        state.dbVersionStamp === null ||
        currentStamp === state.dbVersionStamp
      ) {
        return { index: state.cachedIndex, cacheHit: true };
      }
    }

    // TTL expired or external process mutated Resource/RepositoryProfile.
    invalidateResourceIndex();
  }

  if (state.inFlight && state.inFlight.generation === state.generation) {
    const index = await state.inFlight.promise;
    return { index, cacheHit: false };
  }

  const loadGeneration = state.generation;
  const promise = Promise.all([
    readDbVersionStamp(),
    prisma.resource.findMany({
      include: { repositoryProfile: true },
      orderBy: [{ createdAt: "desc" }],
    }),
  ])
    .then(([versionStamp, rows]) => {
      const built = createResourceIndex(rows.map(toResourceDto));
      const finishedAt = Date.now();
      if (state.generation === loadGeneration) {
        state.cachedIndex = built;
        state.loadedAtMs = finishedAt;
        state.lastVersionCheckMs = finishedAt;
        state.dbVersionStamp = versionStamp;
      }
      if (state.inFlight?.generation === loadGeneration) {
        state.inFlight = null;
      }
      return built;
    })
    .catch((error) => {
      if (state.inFlight?.generation === loadGeneration) {
        state.inFlight = null;
      }
      throw error;
    });

  state.inFlight = { generation: loadGeneration, promise };
  const index = await promise;
  return { index, cacheHit: false };
}

export async function queryResources(
  options: ResourceQueryOptions = {},
): Promise<{ data: ResourceDto[]; cacheHit: boolean }> {
  const { index, cacheHit } = await getResourceIndex();
  return { data: index.query(options), cacheHit };
}
