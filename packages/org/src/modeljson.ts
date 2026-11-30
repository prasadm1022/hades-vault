import type { ProviderResponse } from "@hades/schemas";

/** Text blocks of a model reply, joined. */
export const modelText = (res: ProviderResponse): string =>
  res.message.content
    .filter((b): b is { type: "text"; text: string } => b.type === "text")
    .map((b) => b.text)
    .join("\n");

/**
 * Pull one JSON object out of model or agent text: a ```json fence if present, otherwise the
 * outermost braces. Returns undefined when nothing parses; callers validate the shape with zod.
 */
export function parseJsonObject(text: string): unknown {
  const fences = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)];
  const candidates = fences.map((m) => m[1] ?? "").reverse();
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  if (first >= 0 && last > first) candidates.push(text.slice(first, last + 1));
  for (const c of candidates) {
    try {
      const v: unknown = JSON.parse(c);
      if (v && typeof v === "object" && !Array.isArray(v)) return v;
    } catch {
      /* try the next candidate */
    }
  }
  return undefined;
}
