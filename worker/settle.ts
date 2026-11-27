/**
 * Server-side signal settlement (Cron Trigger, every minute).
 *
 * Finds PENDING signals whose target candle has already closed, fetches the
 * exact closed bar from the upstream feed and settles WIN/LOSS independently
 * of any browser being online.
 *
 * Settlement convention (binary options): CALL wins when close > entry,
 * PUT wins when close < entry, an exact tie is recorded as LOSS.
 */

import type { Env } from './env';
import { createTursoClient, type TursoClient } from './turso';
import { fetchExactBinanceCandle, fetchExactYahooBar, type AssetId } from './market';

const FIVE_MINUTES_MS = 5 * 60 * 1000;

interface DueSignal {
  id: string;
  asset_id: string;
  direction: 'CALL' | 'PUT';
  entry_price: number;
  candle_open_time: number;
}

export interface SettleSummary {
  checked: number;
  settled: number;
  skipped: number;
}

function db(env: Env): TursoClient {
  return createTursoClient(env);
}

export async function settleDueSignals(env: Env, nowMs = Date.now()): Promise<SettleSummary> {
  const store = db(env);
  if (!store.available) {
    return { checked: 0, settled: 0, skipped: 0 };
  }

  const result = await store.execute(
    `SELECT id, asset_id, direction, entry_price, candle_open_time
       FROM signals
      WHERE status = 'PENDING' AND candle_close_time <= ?
      ORDER BY candle_close_time ASC
      LIMIT 30`,
    [nowMs - 2000]
  );

  const due = result.rows as unknown as DueSignal[];
  const summary: SettleSummary = { checked: due.length, settled: 0, skipped: 0 };

  for (const sig of due) {
    if (!sig || typeof sig.id !== 'string') continue;

    const assetId = sig.asset_id as AssetId;
    const openTime = Number(sig.candle_open_time);
    const entry = Number(sig.entry_price);
    const direction = sig.direction === 'PUT' ? 'PUT' : 'CALL';

    // Guard: never settle a signal whose candle has not really closed
    if (!Number.isFinite(openTime) || nowMs < openTime + FIVE_MINUTES_MS) {
      summary.skipped += 1;
      continue;
    }

    let close: number | null = null;
    try {
      if (assetId === 'EURUSD') {
        const bar = await fetchExactYahooBar(openTime);
        close = bar ? bar.close : null;
      } else {
        const bar = await fetchExactBinanceCandle(assetId, openTime);
        close = bar ? bar.close : null;
      }
    } catch {
      close = null;
    }

    if (close === null || !Number.isFinite(close) || !Number.isFinite(entry)) {
      // Stale EURUSD weekend signals (>6h) can never find a bar -> leave PENDING
      summary.skipped += 1;
      continue;
    }

    const isWin = direction === 'CALL' ? close > entry : close < entry;
    const status = isWin ? 'WIN' : 'LOSS';

    await store.execute(
      `UPDATE signals
          SET status = ?,
              close_price = ?,
              settled_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        WHERE id = ? AND status = 'PENDING'`,
      [status, close, sig.id]
    );
    summary.settled += 1;
  }

  return summary;
}
