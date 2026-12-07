export function normalizeTags(input: readonly string[] | string): string[] {
  const pieces =
    typeof input === "string"
      ? input.split(/[,，]/)
      : input.flatMap((item) => item.split(/[,，]/));

  const seen = new Set<string>();
  const normalized: string[] = [];

  for (const piece of pieces) {
    const cleaned = piece.replace(/\s+/g, " ").trim();
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(cleaned);
  }

  return normalized;
}

export function parseTags(raw: string): string[] {
  try {
    const value = JSON.parse(raw) as unknown;
    if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
      return normalizeTags(value);
    }
  } catch {
    // Tags are stored as JSON; fall through for legacy comma-separated values.
  }

  return normalizeTags(raw);
}

export function stringifyTags(tags: readonly string[]): string {
  return JSON.stringify(normalizeTags(tags));
}
