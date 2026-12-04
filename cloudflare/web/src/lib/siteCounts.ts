// Reads the daily site-counts snapshot the worker cron writes to bot_state
// (same pattern as the WordleRecords snapshot). Returns null when the
// snapshot is missing or unparseable so callers can fall back to live queries.

export interface SiteCounts {
  analyzedCount: number;
  userCount: number;
  minWordleNumber: number;
  maxWordleNumber: number;
}

export async function getSiteCounts(db: D1Database): Promise<SiteCounts | null> {
  const row = await db
    .prepare('SELECT value FROM bot_state WHERE key = ? AND source = ?')
    .bind('site_counts', 'web')
    .first<{ value: string }>();
  if (!row?.value) return null;
  try {
    return JSON.parse(row.value) as SiteCounts;
  } catch {
    return null;
  }
}
