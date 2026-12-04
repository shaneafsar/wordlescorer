import type { APIContext } from 'astro';
import { env } from 'cloudflare:workers';
import { getSiteCounts } from '../../lib/siteCounts';

const RATE_LIMIT = 30;
const RATE_WINDOW_SECONDS = 60;

async function checkRateLimit(ip: string): Promise<boolean> {
  const cache = await caches.open('rate-limit');
  const key = new Request(`https://rate-limit.local/search/${ip}`);
  const cached = await cache.match(key);

  let count = 1;
  if (cached) {
    count = parseInt(await cached.text(), 10) + 1;
    if (count > RATE_LIMIT) return false;
  }

  await cache.put(
    key,
    new Response(String(count), {
      headers: { 'Cache-Control': `max-age=${RATE_WINDOW_SECONDS}` },
    })
  );
  return true;
}

async function verifyTurnstile(token: string, secret: string, ip: string): Promise<boolean> {
  const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ secret, response: token, remoteip: ip }),
  });
  const data: { success: boolean } = await res.json();
  return data.success;
}

export async function GET({ request }: APIContext) {
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  const allowed = await checkRateLimit(ip);
  if (!allowed) {
    return new Response(JSON.stringify({ error: 'Too many requests' }), {
      status: 429,
      headers: {
        'Content-Type': 'application/json',
        'Retry-After': String(RATE_WINDOW_SECONDS),
      },
    });
  }

  const url = new URL(request.url);
  const token = url.searchParams.get('token') || '';
  const turnstileSecret = env.TURNSTILE_SECRET;

  if (!token) {
    return new Response(JSON.stringify({ error: 'Missing Turnstile token' }), {
      status: 403,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const verified = await verifyTurnstile(token, turnstileSecret, ip);
  if (!verified) {
    return new Response(JSON.stringify({ error: 'Turnstile verification failed' }), {
      status: 403,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const db = env.DB;

  // Daily snapshot (bot_state) for the unfiltered total and the
  // wordle_number clamp range; live queries only when it's missing.
  const siteCounts = await getSiteCounts(db);

  const q = url.searchParams.get('q') || '';
  const wordleNumber = url.searchParams.get('wordleNumber') || '';
  const solvedRow = url.searchParams.get('solvedRow') ?? '';
  const scoreMin = url.searchParams.get('scoreMin') || '';
  const scoreMax = url.searchParams.get('scoreMax') || '';
  const source = url.searchParams.get('source') || '';
  const autoScore = url.searchParams.get('autoScore') ?? '';
  const page = url.searchParams.get('page') || '0';
  const pageSize = url.searchParams.get('pageSize') || '20';

  const pageNum = Math.max(0, parseInt(page, 10) || 0);
  const size = Math.min(100, Math.max(1, parseInt(pageSize, 10) || 20));
  const offset = pageNum * size;

  const where: string[] = [];
  const params: (string | number)[] = [];

  if (q && q.length >= 2) {
    where.push('scorer_name LIKE ?');
    params.push(`%${q}%`);
  }
  if (wordleNumber) {
    const wn = parseInt(wordleNumber, 10);
    if (!isNaN(wn)) {
      // Clamp to the observed wordle_number range (snapshot first, then the
      // 1h Cache API copy, then a live scan). Clamp behavior unchanged.
      let wnRange: { min_wn: number; max_wn: number } | null = siteCounts
        ? { min_wn: siteCounts.minWordleNumber, max_wn: siteCounts.maxWordleNumber }
        : null;
      if (!wnRange) {
        const metaCache = await caches.open('search-meta');
        const rangeReq = new Request('https://cache.local/wn-range-v1');
        const rangeCached = await metaCache.match(rangeReq);
        if (rangeCached) {
          wnRange = await rangeCached.json() as { min_wn: number; max_wn: number };
        } else {
          wnRange = await db
            .prepare('SELECT MIN(wordle_number) as min_wn, MAX(wordle_number) as max_wn FROM analyzed_posts')
            .first<{ min_wn: number; max_wn: number }>();
          if (wnRange) {
            await metaCache.put(rangeReq, new Response(JSON.stringify(wnRange), {
              headers: { 'Cache-Control': 'max-age=3600' },
            }));
          }
        }
      }
      const clampedWn = Math.max(wnRange?.min_wn || 1, Math.min(wnRange?.max_wn || 99999, wn));
      where.push('wordle_number = ?');
      params.push(clampedWn);
    }
  }
  if (solvedRow !== '') {
    where.push('solved_row = ?');
    params.push(parseInt(solvedRow, 10));
  }
  if (scoreMin) {
    const val = Math.max(0, Math.min(420, parseInt(scoreMin, 10) || 0));
    where.push('score >= ?');
    params.push(val);
  }
  if (scoreMax) {
    const val = Math.max(0, Math.min(420, parseInt(scoreMax, 10) || 0));
    where.push('score <= ?');
    params.push(val);
  }
  if (source) {
    where.push('source = ?');
    params.push(source);
  }
  if (autoScore !== '') {
    where.push('auto_score = ?');
    params.push(parseInt(autoScore, 10));
  }

  const whereClause = where.length > 0 ? 'WHERE ' + where.join(' AND ') : '';

  // Get total count (snapshot for the unfiltered total; filtered counts stay live)
  let total = 0;
  if (!whereClause && siteCounts) {
    total = siteCounts.analyzedCount;
  } else {
    const countResult = await db
      .prepare(`SELECT COUNT(*) as total FROM analyzed_posts ${whereClause}`)
      .bind(...params)
      .first<{ total: number }>();
    total = countResult?.total || 0;
  }

  // Get results
  const results = await db
    .prepare(
      `SELECT id, scorer_name, wordle_number, score, solved_row, is_hard_mode, source, url, auto_score, created_at, date_key
       FROM analyzed_posts ${whereClause}
       ORDER BY created_at DESC
       LIMIT ? OFFSET ?`
    )
    .bind(...params, size, offset)
    .all();

  // Get facet counts
  const facets: Record<string, any> = {};

  if (!wordleNumber) {
    const wnFacets = await db
      .prepare(
        `SELECT wordle_number as value, COUNT(*) as count FROM analyzed_posts ${whereClause} GROUP BY wordle_number ORDER BY wordle_number DESC LIMIT 20`
      )
      .bind(...params)
      .all();
    facets.wordleNumbers = wnFacets.results;
  }

  if (solvedRow === '') {
    const srFacets = await db
      .prepare(
        `SELECT solved_row as value, COUNT(*) as count FROM analyzed_posts ${whereClause} GROUP BY solved_row ORDER BY solved_row`
      )
      .bind(...params)
      .all();
    facets.solvedRows = srFacets.results;
  }

  return new Response(
    JSON.stringify({
      hits: results.results.map((r: any) => ({
        id: r.id,
        scorerName: r.scorer_name,
        wordleNumber: r.wordle_number,
        score: r.score,
        solvedRow: r.solved_row,
        isHardMode: !!r.is_hard_mode,
        source: r.source,
        url: r.url,
        autoScore: !!r.auto_score,
        date_timestamp: Math.floor(r.created_at / 1000),
      })),
      total,
      page: pageNum,
      pageSize: size,
      totalPages: Math.ceil(total / size),
      facets,
    }),
    {
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'public, max-age=60',
      },
    }
  );
}
