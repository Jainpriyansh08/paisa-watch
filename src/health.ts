import type { Config } from "./config";
import type { Db } from "./db";

export interface SourceStatus { source: string; lastSeenAt: string | null; lastEventAt: string | null; lastError: string | null; state: "ok" | "stale" | "never" | "error" }

export async function touchSource(db: Db, source: string, nowIso: string, events: number): Promise<void> {
  await db.run(`INSERT INTO source_heartbeats (source, last_seen_at, last_event_at, last_count) VALUES (?,?,?,?)
    ON CONFLICT(source) DO UPDATE SET last_seen_at=excluded.last_seen_at, last_count=excluded.last_count,
      last_event_at=COALESCE(excluded.last_event_at, source_heartbeats.last_event_at)`,
    source, nowIso, events > 0 ? nowIso : null, events);
}

/**
 * Distinguishes "nothing happened" (source checked in, no events) from "nothing received"
 * (source silent) — the totals are only trustworthy when sources are fresh.
 */
export async function sourceStatuses(db: Db, cfg: Config, now: Date): Promise<SourceStatus[]> {
  const rows = await db.all<{ source: string; last_seen_at: string | null; last_event_at: string | null; last_error: string | null; last_error_at: string | null }>(
    "SELECT source, last_seen_at, last_event_at, last_error, last_error_at FROM source_heartbeats");
  const by = new Map(rows.map((r) => [r.source, r]));
  // SMS has no heartbeat, so judge silence against your own rhythm: the median gap between recent bank SMS.
  const recent = (await db.all<{ ingested_at: string }>(
    "SELECT ingested_at FROM raw_events WHERE source = 'sms' AND status = 'parsed' ORDER BY ingested_at DESC LIMIT 30")).map((x) => Date.parse(x.ingested_at));
  const gaps = recent.slice(1).map((t, i) => recent[i]! - t).sort((a, b) => a - b);
  const smsTypicalGapMs = gaps.length >= 10 ? gaps[Math.floor(gaps.length / 2)]! : null;
  // "push" = iPhone notifications; Telegram is listed only if it was ever used.
  return ["gmail", "sms", "push", ...(by.has("telegram") ? ["telegram"] : [])].map((source) => {
    const r = by.get(source);
    if (!r?.last_seen_at && !r?.last_error) return { source, lastSeenAt: null, lastEventAt: null, lastError: null, state: "never" as const };
    let state: SourceStatus["state"] = "ok";
    if (r.last_error_at && (!r.last_seen_at || r.last_error_at > r.last_seen_at)) state = "error";
    // Only Gmail has a heartbeat (the poller checks in even when there is no mail). SMS can only be judged by its last event.
    if (source === "gmail" && r.last_seen_at && now.getTime() - Date.parse(r.last_seen_at) > cfg.staleAfterMinutes.gmail * 60_000) state = "stale";
    if (source === "sms" && r.last_event_at && smsTypicalGapMs !== null
        && now.getTime() - Date.parse(r.last_event_at) > Math.max(48 * 3600_000, 4 * smsTypicalGapMs)) state = "stale";
    return { source, lastSeenAt: r.last_seen_at, lastEventAt: r.last_event_at, lastError: r.last_error, state };
  });
}
