import { diffDays } from "./time";
import type { Direction, Source } from "./types";

export interface MatchSide {
  accountId: string;
  direction: Direction;
  amountPaise: number;
  txnDate: string;
  merchant: string | null;
  reference: string | null;
}
export interface Candidate extends MatchSide { id: string; sources: Source[] }
export interface Incoming extends MatchSide { source: Source }

export type Confidence = "high" | "medium";
export interface Match { candidateId: string; score: number; confidence: Confidence }

const GENERIC = new Set(["ICICI", "HDFC", "AXIS", "BANK", "PVT", "PRIVATE", "LTD", "LIMITED", "INDIA", "TECHNOLOGIES",
  "TECHNOLOGY", "PAYMENTS", "PAYMENT", "UPI", "THE", "AND", "PRIVA", "PRIVAT", "SERVICES", "RETAIL", "ONLINE"]);

function tokens(s: string | null): Set<string> {
  return new Set((s ?? "").toUpperCase().split(/[^A-Z0-9]+/).filter((t) => t.length >= 3 && !GENERIC.has(t)));
}

/**
 * Scores whether `inc` is the same real-world transaction as `cand`.
 * Hard requirements: same account, direction and exact amount; the candidate must not already
 * carry a record from the same source (two alerts from one source are two purchases).
 */
export function scoreMatch(inc: Incoming, cand: Candidate, dateWindowDays: number): Match | null {
  if (inc.accountId !== cand.accountId || inc.direction !== cand.direction || inc.amountPaise !== cand.amountPaise) return null;
  if (cand.sources.includes(inc.source)) return null;
  if (inc.reference && cand.reference) {
    return inc.reference === cand.reference ? { candidateId: cand.id, score: 1, confidence: "high" } : null;
  }
  const gap = Math.abs(diffDays(inc.txnDate, cand.txnDate));
  if (gap > dateWindowDays) return null;

  let score = 0.6;
  score += gap === 0 ? 0.2 : gap === 1 ? 0.1 : 0;
  const a = tokens(inc.merchant), b = tokens(cand.merchant);
  if (a.size && b.size) {
    const overlap = [...a].some((t) => b.has(t) || [...b].some((u) => u.startsWith(t) || t.startsWith(u)));
    // A mismatch lowers confidence but still surfaces same-amount neighbours for review rather than silently double counting.
    score += overlap ? 0.2 : -0.1;
  }
  if (score >= 0.8) return { candidateId: cand.id, score, confidence: "high" };
  if (score >= 0.6) return { candidateId: cand.id, score, confidence: "medium" };
  return null;
}

/** Greedy one-to-one assignment: no candidate absorbs two incoming rows, no incoming row matches two candidates. */
export function assignOneToOne(
  incoming: Incoming[], candidates: Candidate[], dateWindowDays: number,
): { pairs: Array<{ incoming: number } & Match>; unmatched: number[] } {
  const all: Array<{ incoming: number } & Match> = [];
  incoming.forEach((inc, i) => {
    for (const c of candidates) {
      const m = scoreMatch(inc, c, dateWindowDays);
      if (m) all.push({ incoming: i, ...m });
    }
  });
  // Highest score first; ties go to the earliest incoming row so results are deterministic.
  all.sort((x, y) => y.score - x.score || x.incoming - y.incoming || x.candidateId.localeCompare(y.candidateId));
  const usedInc = new Set<number>(), usedCand = new Set<string>();
  const pairs: Array<{ incoming: number } & Match> = [];
  for (const p of all) {
    if (usedInc.has(p.incoming) || usedCand.has(p.candidateId)) continue;
    usedInc.add(p.incoming); usedCand.add(p.candidateId); pairs.push(p);
  }
  return { pairs, unmatched: incoming.map((_, i) => i).filter((i) => !usedInc.has(i)) };
}
