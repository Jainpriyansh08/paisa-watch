export const norm = (s: string) => s.toUpperCase().replace(/\s+/g, " ").trim();
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Case-insensitive term match. Terms of <=4 chars must match a whole word ("EMI" ≠ "PREMIUM", "OLA" ≠ "COCA COLA"). */
export function containsTerm(haystack: string, term: string): boolean {
  const h = norm(haystack), t = norm(term);
  if (!t || !h) return false;
  if (t.length > 4) return h.includes(t);
  return new RegExp(`(^|[^A-Z0-9])${esc(t)}([^A-Z0-9]|$)`).test(h);
}

export const containsAny = (haystack: string, terms: string[]) => terms.some((t) => containsTerm(haystack, t));
