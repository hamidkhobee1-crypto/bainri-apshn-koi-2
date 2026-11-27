/**
 * Server-side signal settlement (Cron Trigger, every minute).
 *
 * Finds PENDING signals whose target candle has already closed, fetches the
 * exact closed bar from the upstream feed and settles WIN/LOSS independently
 * of any browser being online.
 *
 * Settlement convention (binary options on the target candle):
 *   entry    = the target candle's OPEN price  (same bar the chart shows)
 *   close    = the target candle's CLOSE price (exact closed bar, single venue)
 *   CALL wins when close > entry, PUT wins when close < entry, tie = LOSS.
 * The stored issue-moment price is replaced by the candle open so history
 * numbers always match the visible candle trend (صعودی/نزولی).
 */

import type { Env } from './env';
import { createTursoClient, type TursoClient } from './turso';
import { fetchExactClosedCandle, type AssetId } from './market';

const FIVE_MINUTES_MS = 5 * 60 * 1000;

interface DueSignal {
  id: string;
  asset_id: string;
  direction: 'CALL' | 'PUT';
  entry_price: number;
  candle_open_time: number;
}

interface Candle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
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
    const direction = sig.direction === 'PUT' ? 'PUT' : 'CALL';

    // Guard: never settle a signal whose candle has not really closed
    if (!Number.isFinite(openTime) || nowMs < openTime + FIVE_MINUTES_MS) {
      summary.skipped += 1;
      continue;
    }

    let candle: Candle | null = null;
    try {
      candle = await fetchExactClosedCandle(assetId, openTime);
    } catch {
      candle = null;
    }

    if (!candle || !Number.isFinite(candle.open) || !Number.isFinite(candle.close)) {
      // Stale EURUSD weekend signals (>6h) can never find a bar -> leave PENDING
      summary.skipped += 1;
      continue;
    }

    // Authoritative convention: strike = target candle open, settle = its close.
    const entry = candle.open;
    const close = candle.close;

    const isWin = direction === 'CALL' ? close > entry : close < entry;
    const status = isWin ? 'WIN' : 'LOSS';

    await store.execute(
      `UPDATE signals
          SET status = ?,
              entry_price = ?,
              close_price = ?,
              settled_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        WHERE id = ? AND status = 'PENDING'`,
      [status, entry, close, sig.id]
    );
    summary.settled += 1;
  }

  return summary;
}
