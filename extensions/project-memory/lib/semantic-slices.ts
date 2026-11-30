/** A worker selects source line ranges; only the host can construct searchable text. */
export interface SemanticSlice {
  start: number;
  end: number;
  kw: string[];
  summary: string;
}

export function annotation(value: unknown): { kw: string[]; summary: string } {
  const item = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const words = item.kw ?? item.keywords;
  return {
    kw: (Array.isArray(words) ? words : typeof words === "string" ? words.split(/[,，;；|]/) : [])
      .filter((word): word is string => typeof word === "string").map((word) => word.trim().slice(0, 80)).filter(Boolean).slice(0, 8),
    summary: typeof item.summary === "string" ? item.summary.trim().slice(0, 120) : "",
  };
}

/** Reject gaps, overlaps, invented/out-of-range references and boundaries inside code fences. */
export function validateSlices(text: string, value: unknown): SemanticSlice[] | undefined {
  if (!Array.isArray(value) || !value.length || value.length > 16) return undefined;
  const lines = text.split("\n");
  const boundaries = new Set<number>([0]);
  let fence: string | undefined;
  for (const [offset, line] of lines.entries()) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = undefined;
    }
    if (!fence) boundaries.add(offset + 1);
  }
  // An incomplete fence stays in a single atomic slice, matching the source.
  boundaries.add(lines.length);
  const slices: SemanticSlice[] = [];
  let next = 1;
  for (const raw of value) {
    if (!raw || typeof raw !== "object") return undefined;
    const { start, end } = raw;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start !== next || end < start || end > lines.length ||
        !boundaries.has(start - 1) || !boundaries.has(end) || !lines.slice(start - 1, end).join("\n").trim()) return undefined;
    slices.push({ start, end, ...annotation(raw) });
    next = end + 1;
  }
  return next === lines.length + 1 ? slices : undefined;
}
