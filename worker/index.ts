/**
 * bainri-apshn-koi-2 — Cloudflare Worker (Hono)
 *
 * Replaces the original Express server (server.ts) and adds a Turso
 * persistence layer for signal history + server-side Cron settlement.
 *
 * Static SPA (dist/) is served by Workers Assets; only /api/* reaches this
 * Worker (run_worker_first).
 */

import { Hono } from 'hono';
import type { Env } from './env';
import { createTursoClient } from './turso';
import {
  ASSET_IDS,
  BINANCE_SYMBOLS,
  fetchBinance24hTickers,
  fetchBinanceKlines,
  fetchBybitKlines,
  fetchExactClosedCandle,
  fetchOkx24hTickers,
  fetchOkxKlines,
  fetchYahooEurUsdKlines,
  type AssetId,
  type Candle,
} from './market';
import { settleDueSignals } from './settle';

const WORKER_VERSION = '2.1.0';
const APP_NAME = 'bainri-apshn-koi-2';

type Bindings = Env & Record<string, unknown>;

const app = new Hono<{ Bindings: Bindings }>();

/* ------------------------------------------------------------------ */
/* Health                                                              */
/* ------------------------------------------------------------------ */

app.get('/api/health', async (c) => {
  const store = createTursoClient(c.env);
  let dbOk = false;
  let dbError: string | null = null;

  if (store.available) {
    try {
      await store.execute('SELECT 1 AS probe');
      dbOk = true;
    } catch (err) {
      dbError = err instanceof Error ? err.message : String(err);
    }
  } else {
    dbError = 'TURSO secrets not configured';
  }

  return c.json({
    ok: true,
    app: APP_NAME,
    version: WORKER_VERSION,
    db: dbOk,
    dbError,
    time: Date.now(),
  });
});

/* ------------------------------------------------------------------ */
/* Lazy server-side settlement (no cron needed on the free plan)         */
/* Any history/stats read settles due PENDING signals first.             */
/* ------------------------------------------------------------------ */

async function countDueSignals(env: Env): Promise<number> {
  const store = createTursoClient(env);
  if (!store.available) return 0;
  try {
    const result = await store.execute(
      `SELECT COUNT(*) AS due FROM signals
        WHERE status = 'PENDING' AND candle_close_time <= ?`,
      [Date.now() - 2000]
    );
    const row = result.rows[0] as { due?: unknown } | undefined;
    const due = Number(row?.due ?? 0);
    return Number.isFinite(due) ? due : 0;
  } catch {
    return 0;
  }
}

/** Settle due signals on read: bounded inline attempt + guaranteed background
 *  continuation. Double execution is safe (UPDATE ... WHERE status='PENDING'). */
async function lazySettle(
  c: { env: Env; executionCtx: { waitUntil(promise: Promise<unknown>): void } }
): Promise<void> {
  const due = await countDueSignals(c.env);
  if (due === 0) return;
  const work = settleDueSignals(c.env, Date.now()).catch(() => undefined);
  c.executionCtx.waitUntil(work);
  if (due <= 3) {
    // Inline attempt bounded to 5s so history reads stay fast; if it exceeds
    // the budget the response returns and work continues in the background.
    await Promise.race([
      work,
      new Promise((resolve) => setTimeout(resolve, 5000)),
    ]);
  }
}

/* ------------------------------------------------------------------ */
/* Market data proxy (ported from original Express server.ts)           */
/* ------------------------------------------------------------------ */

app.get('/api/klines/:assetId', async (c) => {
  const assetId = c.req.param('assetId') as AssetId;
  if (!ASSET_IDS.includes(assetId)) {
    return c.json({ error: 'Unknown assetId' }, 400);
  }

  // 15s edge cache: absorbs UI scan bursts (20 assets) and cross-user traffic
  const cache = caches.default;
  const hit = await cache.match(c.req.url);
  if (hit) {
    return hit;
  }

  const fetchedAt = Date.now();

  if (assetId === 'EURUSD') {
    try {
      const fx = await fetchYahooEurUsdKlines();
      const res = c.json({ candles: fx.candles, source: 'yahoo_fx', fetchedAt });
      res.headers.set('Cache-Control', 's-maxage=15');
      c.executionCtx.waitUntil(cache.put(c.req.url, res.clone()));
      return res;
    } catch {
      // Fallback to Binance EURUSDT if FX closed/unavailable
    }
  }

  const symbol = BINANCE_SYMBOLS[assetId];
  const sources: Array<{ source: string; fetch: () => Promise<Candle[]> }> = [
    {
      source: 'binance_vision',
      fetch: () => fetchBinanceKlines('https://data-api.binance.vision', symbol),
    },
    { source: 'binance', fetch: () => fetchBinanceKlines('https://api.binance.com', symbol) },
    { source: 'okx', fetch: () => fetchOkxKlines(symbol) },
    { source: 'bybit', fetch: () => fetchBybitKlines(symbol) },
  ];

  for (const src of sources) {
    try {
      const candles = await src.fetch();
      const res = c.json({ candles, source: src.source, fetchedAt });
      res.headers.set('Cache-Control', 's-maxage=15');
      c.executionCtx.waitUntil(cache.put(c.req.url, res.clone()));
      return res;
    } catch {
      // Try next source
    }
  }

  return c.json({ error: 'Upstream market data unavailable' }, 503);
});

/** Exact closed 5m candle by open time — the single settlement venue (OKX→Bybit→Binance).
 *  Client and server both settle from THIS feed so history numbers always match. */
app.get('/api/candle/:assetId/:openTime', async (c) => {
  const assetId = c.req.param('assetId') as AssetId;
  const openTime = Number(c.req.param('openTime'));
  if (!ASSET_IDS.includes(assetId) || !Number.isFinite(openTime) || openTime <= 0) {
    return c.json({ error: 'Invalid assetId or openTime' }, 400);
  }

  // A closed candle never changes -> long edge cache is safe
  const cache = caches.default;
  const hit = await cache.match(c.req.url);
  if (hit) return hit;

  const candle = await fetchExactClosedCandle(assetId, openTime);
  if (!candle) {
    return c.json({ error: 'Candle not closed/available yet' }, 404);
  }

  const res = c.json({ candle, assetId, openTime });
  res.headers.set('Cache-Control', 's-maxage=600');
  c.executionCtx.waitUntil(cache.put(c.req.url, res.clone()));
  return res;
});

app.get('/api/tickers', async (c) => {
  const now = Date.now();
  const [binanceMap, okxMap, yahooFx] = await Promise.all([
    fetchBinance24hTickers().catch(() => ({} as Record<string, { price: number; change24hPct: number }>)),
    fetchOkx24hTickers().catch(() => ({} as Record<string, { price: number; change24hPct: number }>)),
    fetchYahooEurUsdKlines().catch(() => null),
  ]);

  const tickers: Partial<Record<AssetId, { price: number; change24hPct: number; source: string; updatedAt: number }>> = {};

  for (const id of ASSET_IDS) {
    if (id === 'EURUSD' && yahooFx) {
      const prev = yahooFx.previousClose || yahooFx.regularMarketPrice;
      const pct = prev > 0 ? ((yahooFx.regularMarketPrice - prev) / prev) * 100 : 0;
      tickers.EURUSD = {
        price: yahooFx.regularMarketPrice,
        change24hPct: Number(pct.toFixed(2)),
        source: 'yahoo_fx',
        updatedAt: now,
      };
      continue;
    }
    const bRow = binanceMap[BINANCE_SYMBOLS[id]] ?? okxMap[BINANCE_SYMBOLS[id]];
    if (bRow) {
      tickers[id] = {
        price: bRow.price,
        change24hPct: Number(bRow.change24hPct.toFixed(2)),
        source: binanceMap[BINANCE_SYMBOLS[id]] ? 'binance_vision' : 'okx',
        updatedAt: now,
      };
    }
  }

  return c.json({ tickers, updatedAt: now });
});

/* ------------------------------------------------------------------ */
/* Signal history — Turso persistence layer                            */
/* ------------------------------------------------------------------ */

interface SignalPayload {
  id?: unknown;
  issuedAt?: unknown;
  candleOpenTime?: unknown;
  candleCloseTime?: unknown;
  assetId?: unknown;
  assetLabel?: unknown;
  direction?: unknown;
  confidence?: unknown;
  entryPrice?: unknown;
  closePrice?: unknown;
  status?: unknown;
  reasons?: unknown;
  decimals?: unknown;
}

function isFiniteNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function validateSignal(body: SignalPayload): string | null {
  if (typeof body.id !== 'string' || body.id.length === 0 || body.id.length > 120) {
    return 'invalid id';
  }
  if (typeof body.assetId !== 'string' || !ASSET_IDS.includes(body.assetId as AssetId)) {
    return 'invalid assetId';
  }
  if (body.direction !== 'CALL' && body.direction !== 'PUT') {
    return 'invalid direction';
  }
  if (body.status !== 'PENDING' && body.status !== 'WIN' && body.status !== 'LOSS') {
    return 'invalid status';
  }
  if (!isFiniteNum(body.entryPrice) || !isFiniteNum(body.confidence)) {
    return 'invalid numbers';
  }
  if (!isFiniteNum(body.issuedAt) || !isFiniteNum(body.candleOpenTime) || !isFiniteNum(body.candleCloseTime)) {
    return 'invalid timestamps';
  }
  if (!Array.isArray(body.reasons) || body.reasons.length > 24) {
    return 'invalid reasons';
  }
  return null;
}

app.post('/api/signals', async (c) => {
  const store = createTursoClient(c.env);
  if (!store.available) {
    return c.json({ error: 'Database not configured' }, 503);
  }

  let body: SignalPayload;
  try {
    body = (await c.req.json()) as SignalPayload;
  } catch {
    return c.json({ error: 'Invalid JSON' }, 400);
  }

  const invalid = validateSignal(body);
  if (invalid) {
    return c.json({ error: invalid }, 400);
  }

  const status = body.status as string;
  const closePrice = isFiniteNum(body.closePrice) ? body.closePrice : null;
  const reasons = JSON.stringify((body.reasons as unknown[]).slice(0, 24));
  const decimals = isFiniteNum(body.decimals) ? Math.round(body.decimals) : 2;

  try {
    await store.execute(
      `INSERT INTO signals (
         id, asset_id, asset_label, direction, confidence, entry_price, close_price,
         candle_open_time, candle_close_time, status, reasons, decimals, issued_at,
         created_at, settled_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
                 strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
                 CASE WHEN ? <> 'PENDING' THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now') ELSE NULL END)
       ON CONFLICT(id) DO UPDATE SET
         entry_price = COALESCE(excluded.entry_price, entry_price),
         close_price = COALESCE(excluded.close_price, close_price),
         status = excluded.status,
         settled_at = CASE
           WHEN excluded.status <> 'PENDING' AND settled_at IS NULL
           THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
           ELSE settled_at
         END
       WHERE signals.status = 'PENDING'`,
      [
        body.id as string,
        body.assetId as string,
        typeof body.assetLabel === 'string' ? body.assetLabel.slice(0, 64) : (body.assetId as string),
        body.direction as string,
        body.confidence as number,
        body.entryPrice as number,
        closePrice,
        body.candleOpenTime as number,
        body.candleCloseTime as number,
        status,
        reasons,
        decimals,
        body.issuedAt as number,
        status,
      ]
    );
    return c.json({ ok: true, id: body.id });
  } catch (err) {
    return c.json(
      { error: err instanceof Error ? err.message : 'insert failed' },
      500
    );
  }
});

app.patch('/api/signals/:id', async (c) => {
  const store = createTursoClient(c.env);
  if (!store.available) {
    return c.json({ error: 'Database not configured' }, 503);
  }

  const id = c.req.param('id');
  if (typeof id !== 'string' || id.length === 0 || id.length > 120) {
    return c.json({ error: 'invalid id' }, 400);
  }

  let body: { status?: unknown; closePrice?: unknown; entryPrice?: unknown };
  try {
    body = (await c.req.json()) as typeof body;
  } catch {
    return c.json({ error: 'Invalid JSON' }, 400);
  }

  if (body.status !== 'WIN' && body.status !== 'LOSS') {
    return c.json({ error: 'invalid status' }, 400);
  }
  if (!isFiniteNum(body.closePrice)) {
    return c.json({ error: 'invalid closePrice' }, 400);
  }
  const entry = isFiniteNum(body.entryPrice) ? body.entryPrice : null;

  try {
    // Guard: a settled (WIN/LOSS) row is immutable — the server settlement is truth
    const existing = await store.execute(
      'SELECT id, status FROM signals WHERE id = ?',
      [id]
    );
    const current = existing.rows[0] as { id?: unknown; status?: unknown } | undefined;
    if (!current) {
      return c.json({ error: 'not found' }, 404);
    }
    if (current.status !== 'PENDING') {
      return c.json({ ok: true, locked: true, signal: current });
    }

    const results = await store.batch([
      {
        sql: `UPDATE signals
                 SET status = ?,
                     close_price = ?,
                     entry_price = COALESCE(?, entry_price),
                     settled_at = CASE
                       WHEN settled_at IS NULL THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                       ELSE settled_at
                     END
               WHERE id = ? AND status = 'PENDING'`,
        args: [body.status, body.closePrice, entry, id],
      },
      {
        sql: `SELECT id, asset_id, asset_label, direction, confidence, entry_price, close_price,
                     candle_open_time, candle_close_time, status, reasons, decimals, issued_at
                FROM signals WHERE id = ?`,
        args: [id],
      },
    ]);
    const row = results[1]?.rows?.[0] ?? null;
    if (!row) {
      return c.json({ error: 'not found' }, 404);
    }
    return c.json({ ok: true, signal: row });
  } catch (err) {
    return c.json(
      { error: err instanceof Error ? err.message : 'update failed' },
      500
    );
  }
});

app.get('/api/signals', async (c) => {
  const store = createTursoClient(c.env);
  if (!store.available) {
    return c.json({ error: 'Database not configured' }, 503);
  }

  // Server-truth settlement before every history read (works with no browser online)
  await lazySettle(c);

  const limitRaw = Number(c.req.query('limit') ?? '200');
  const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.round(limitRaw), 1), 500) : 200;
  const assetId = c.req.query('assetId');
  const status = c.req.query('status');

  const where: string[] = [];
  const args: Array<number | string> = [];
  if (assetId && ASSET_IDS.includes(assetId as AssetId)) {
    where.push('asset_id = ?');
    args.push(assetId);
  }
  if (status === 'PENDING' || status === 'WIN' || status === 'LOSS') {
    where.push('status = ?');
    args.push(status);
  }

  const sql = `SELECT id, asset_id, asset_label, direction, confidence, entry_price, close_price,
                      candle_open_time, candle_close_time, status, reasons, decimals, issued_at
                 FROM signals
                ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
                ORDER BY created_at DESC
                LIMIT ?`;
  args.push(limit);

  try {
    const result = await store.execute(sql, args);
    return c.json({ signals: result.rows, count: result.rows.length });
  } catch (err) {
    return c.json(
      { error: err instanceof Error ? err.message : 'query failed' },
      500
    );
  }
});

/* ------------------------------------------------------------------ */
/* Aggregated stats (server-truth, includes Cron-settled signals)       */
/* ------------------------------------------------------------------ */

app.get('/api/stats', async (c) => {
  const store = createTursoClient(c.env);
  if (!store.available) {
    return c.json({ error: 'Database not configured' }, 503);
  }

  await lazySettle(c);

  try {
    // Single-pipeline batch: one HTTP roundtrip to Turso, more resilient than 3 parallel calls
    const [totals, perAsset, recent] = await store.batch([
      {
        sql: `SELECT COUNT(*) AS total,
                SUM(CASE WHEN status = 'WIN' THEN 1 ELSE 0 END) AS wins,
                SUM(CASE WHEN status = 'LOSS' THEN 1 ELSE 0 END) AS losses,
                SUM(CASE WHEN status = 'PENDING' THEN 1 ELSE 0 END) AS pending
           FROM signals`,
      },
      {
        sql: `SELECT asset_id, asset_label,
                COUNT(*) AS settled,
                SUM(CASE WHEN status = 'WIN' THEN 1 ELSE 0 END) AS wins
           FROM signals
          WHERE status <> 'PENDING'
          GROUP BY asset_id, asset_label
          ORDER BY wins DESC
          LIMIT 20`,
      },
      {
        sql: `SELECT status
           FROM signals
          WHERE status IN ('WIN', 'LOSS')
          ORDER BY candle_close_time DESC
          LIMIT 50`,
      },
    ]);

    const t = totals.rows[0] ?? {};
    const settled = Number(t.wins ?? 0) + Number(t.losses ?? 0);

    // Current consecutive streak from most recent settled signals
    let streak = 0;
    let streakType: 'WIN' | 'LOSS' | null = null;
    for (const row of recent.rows as Array<{ status?: string }>) {
      const s = row?.status === 'WIN' ? 'WIN' : row?.status === 'LOSS' ? 'LOSS' : null;
      if (!s) continue;
      if (streakType === null) {
        streakType = s;
        streak = 1;
      } else if (s === streakType) {
        streak += 1;
      } else {
        break;
      }
    }

    return c.json({
      total: Number(t.total ?? 0),
      pending: Number(t.pending ?? 0),
      settled,
      winRate: settled > 0 ? Number(((Number(t.wins ?? 0) / settled) * 100).toFixed(2)) : null,
      currentStreak: streakType ? { type: streakType, length: streak } : null,
      perAsset: perAsset.rows,
      generatedAt: Date.now(),
    });
  } catch (err) {
    return c.json(
      { error: err instanceof Error ? err.message : 'stats failed' },
      500
    );
  }
});

/* JSON 404 for unknown API paths */
app.notFound((c) => c.json({ error: 'Not found' }, 404));

/* Global error guard */
app.onError((err, c) => {
  return c.json({ error: err instanceof Error ? err.message : 'Internal error' }, 500);
});

export default {
  fetch: app.fetch,
  async scheduled(_event: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    try {
      const summary = await settleDueSignals(env, Date.now());
      if (summary.checked > 0) {
        console.log('[cron] settle:', JSON.stringify(summary));
      }
    } catch (err) {
      console.error('[cron] settle failed:', err instanceof Error ? err.message : err);
    }
  },
};
