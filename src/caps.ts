import { CATEGORY_MENU } from "./categorise";
import type { Db } from "./db";

/** Resolves a typed category name to the spelling the ledger uses ("food delivery" → "Food delivery"). */
export async function canonicalCategory(db: Db, typed: string): Promise<{ name: string; known: boolean }> {
  const t = typed.trim();
  const known = await db.first<{ category: string }>("SELECT category FROM transactions WHERE lower(category) = lower(?) LIMIT 1", t);
  if (known) return { name: known.category, known: true };
  const menu = CATEGORY_MENU.find((c) => c.category.toLowerCase() === t.toLowerCase());
  return { name: menu?.category ?? t, known: !!menu };
}

export async function setCap(db: Db, typed: string, paise: number, nowIso: string): Promise<{ name: string; known: boolean }> {
  const c = await canonicalCategory(db, typed);
  await db.run(`INSERT INTO category_budgets (category, limit_paise, strict, updated_at) VALUES (?,?,1,?)
    ON CONFLICT(category) DO UPDATE SET limit_paise = excluded.limit_paise, updated_at = excluded.updated_at`, c.name, paise, nowIso);
  return c;
}

export async function removeCap(db: Db, typed: string): Promise<boolean> {
  return (await db.run("DELETE FROM category_budgets WHERE lower(category) = lower(?)", typed.trim())).changes > 0;
}
