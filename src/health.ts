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
  return ["gmail", "sms", "telegram"].map((source) => {
    const r = by.get(source);
    if (!r?.last_seen_at && !r?.last_error) return { source, lastSeenAt: null, lastEventAt: null, lastError: null, state: "never" as const };
    let state: SourceStatus["state"] = "ok";
    if (r.last_error_at && (!r.last_seen_at || r.last_error_at > r.last_seen_at)) state = "error";
    // Only Gmail has a heartbeat (the poller checks in even when there is no mail). SMS can only be judged by its last event.
    if (source === "gmail" && r.last_seen_at && now.getTime() - Date.parse(r.last_seen_at) > cfg.staleAfterMinutes.gmail * 60_000) state = "stale";
    return { source, lastSeenAt: r.last_seen_at, lastEventAt: r.last_event_at, lastError: r.last_error, state };
  });
}
