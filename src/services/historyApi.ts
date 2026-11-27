/**
 * Cloud history sync service (Turso-backed /api/signals).
 *
 * Every call degrades gracefully: when the Worker/database is unreachable the
 * client keeps working in local-only mode (localStorage mirror stays intact).
 */

import { AssetId, SignalRecord } from '../types/trading';

export interface ServerSignalRow {
  id: string;
  asset_id: string;
  asset_label: string;
  direction: 'CALL' | 'PUT';
  confidence: number;
  entry_price: number;
  close_price: number | null;
  candle_open_time: number;
  candle_close_time: number;
  status: 'PENDING' | 'WIN' | 'LOSS';
  reasons: string;
  decimals: number;
  issued_at: number;
}

function mapRow(row: ServerSignalRow): SignalRecord | null {
  try {
    if (!row || typeof row.id !== 'string' || (row.direction !== 'CALL' && row.direction !== 'PUT')) {
      return null;
    }
    let reasons: string[] = [];
    try {
      const parsed = JSON.parse(row.reasons ?? '[]');
      if (Array.isArray(parsed)) {
        reasons = parsed.filter((r): r is string => typeof r === 'string').slice(0, 24);
      }
    } catch {
      reasons = [];
    }
    return {
      id: row.id,
      issuedAt: Number(row.issued_at) || Date.now() - 5 * 60_000,
      candleOpenTime: Number(row.candle_open_time) || 0,
      candleCloseTime: Number(row.candle_close_time) || 0,
      assetId: (row.asset_id ?? 'BTCUSDT') as AssetId,
      assetLabel: row.asset_label ?? row.asset_id,
      direction: row.direction,
      confidence: Number(row.confidence) || 0,
      entryPrice: Number(row.entry_price) || 0,
      closePrice: row.close_price === null || row.close_price === undefined ? undefined : Number(row.close_price),
      status: row.status === 'WIN' || row.status === 'LOSS' ? row.status : 'PENDING',
      reasons,
      decimals: Number(row.decimals) || 2,
    };
  } catch {
    return null;
  }
}

/** Latest signals from the shared database (null when offline). */
export async function apiFetchSignals(limit = 300): Promise<SignalRecord[] | null> {
  try {
    const res = await fetch(`/api/signals?limit=${encodeURIComponent(String(limit))}`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { signals?: ServerSignalRow[] };
    if (!Array.isArray(data.signals)) return null;
    return data.signals
      .map(mapRow)
      .filter((r): r is SignalRecord => r !== null);
  } catch {
    return null;
  }
}

/** Push a newly recorded signal (fire-and-forget; returns true on success). */
export async function apiPushSignal(rec: SignalRecord): Promise<boolean> {
  try {
    const res = await fetch('/api/signals', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        id: rec.id,
        issuedAt: rec.issuedAt,
        candleOpenTime: rec.candleOpenTime,
        candleCloseTime: rec.candleCloseTime,
        assetId: rec.assetId,
        assetLabel: rec.assetLabel,
        direction: rec.direction,
        confidence: rec.confidence,
        entryPrice: rec.entryPrice,
        closePrice: rec.closePrice ?? null,
        status: rec.status,
        reasons: rec.reasons.slice(0, 24),
        decimals: rec.decimals,
      }),
      signal: AbortSignal.timeout(5000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** Push a settlement result for an existing signal. */
export async function apiPushSettlement(
  id: string,
  status: 'WIN' | 'LOSS',
  closePrice: number,
  entryPrice?: number
): Promise<boolean> {
  try {
    const res = await fetch(`/api/signals/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        status,
        closePrice,
        entryPrice:
          typeof entryPrice === 'number' && Number.isFinite(entryPrice) ? entryPrice : undefined,
      }),
      signal: AbortSignal.timeout(5000),
    });
    return res.ok;
  } catch {
    return false;
  }
}
