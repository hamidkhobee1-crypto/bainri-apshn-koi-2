/**
 * Upstream market-data fetchers — direct port of the original Express server
 * (server.ts) logic, now running inside the Cloudflare Worker.
 */

export type AssetId =
  | 'BTCUSDT' | 'ETHUSDT' | 'SOLUSDT' | 'BNBUSDT' | 'XRPUSDT'
  | 'ADAUSDT' | 'DOGEUSDT' | 'AVAXUSDT' | 'TRXUSDT'
  | 'DOTUSDT' | 'LINKUSDT' | 'SUIUSDT' | 'LTCUSDT' | 'BCHUSDT'
  | 'NEARUSDT' | 'UNIUSDT' | 'APTUSDT' | 'PAXGUSDT' | 'EURUSD';

export interface Candle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface TickerInfo {
  price: number;
  change24hPct: number;
  source: string;
  updatedAt: number;
}

export const BINANCE_SYMBOLS: Record<AssetId, string> = {
  BTCUSDT: 'BTCUSDT', ETHUSDT: 'ETHUSDT', SOLUSDT: 'SOLUSDT', BNBUSDT: 'BNBUSDT',
  XRPUSDT: 'XRPUSDT', ADAUSDT: 'ADAUSDT', DOGEUSDT: 'DOGEUSDT', AVAXUSDT: 'AVAXUSDT',
  TRXUSDT: 'TRXUSDT', DOTUSDT: 'DOTUSDT', LINKUSDT: 'LINKUSDT',
  SUIUSDT: 'SUIUSDT', LTCUSDT: 'LTCUSDT', BCHUSDT: 'BCHUSDT', NEARUSDT: 'NEARUSDT',
  UNIUSDT: 'UNIUSDT', APTUSDT: 'APTUSDT', PAXGUSDT: 'PAXGUSDT', EURUSD: 'EURUSDT',
};

export const ASSET_IDS = Object.keys(BINANCE_SYMBOLS) as AssetId[];

const FETCH_HEADERS = {
  Accept: 'application/json',
  'User-Agent': 'QuantOracle/2.0 (+cloudflare-workers)',
};

export async function fetchBinanceKlines(baseUrl: string, symbol: string): Promise<Candle[]> {
  const url = `${baseUrl}/api/v3/klines?symbol=${encodeURIComponent(symbol)}&interval=5m&limit=220`;
  const res = await fetch(url, {
    headers: FETCH_HEADERS,
    signal: AbortSignal.timeout(4500),
  });
  if (!res.ok) {
    throw new Error(`Binance ${baseUrl} HTTP ${res.status}`);
  }
  const raw = (await res.json()) as Array<[number, string, string, string, string, string]>;
  if (!Array.isArray(raw) || raw.length < 30) {
    throw new Error('Insufficient Binance klines');
  }
  return raw.map((row) => ({
    time: Number(row[0]),
    open: Number(row[1]),
    high: Number(row[2]),
    low: Number(row[3]),
    close: Number(row[4]),
    volume: Number(row[5]),
  }));
}

interface YahooChartResponse {
  chart?: {
    result?: Array<{
      meta?: {
        regularMarketPrice?: number;
        chartPreviousClose?: number;
        previousClose?: number;
      };
      timestamp?: number[];
      indicators?: {
        quote?: Array<{
          open?: Array<number | null>;
          high?: Array<number | null>;
          low?: Array<number | null>;
          close?: Array<number | null>;
          volume?: Array<number | null>;
        }>;
      };
    }>;
  };
}

export async function fetchYahooEurUsdKlines(): Promise<{
  candles: Candle[];
  regularMarketPrice: number;
  previousClose: number;
}> {
  const url = 'https://query1.finance.yahoo.com/v8/finance/chart/EURUSD=X?interval=5m&range=1d';
  const res = await fetch(url, {
    headers: {
      ...FETCH_HEADERS,
      'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36',
    },
    signal: AbortSignal.timeout(4500),
  });
  if (!res.ok) {
    throw new Error(`Yahoo HTTP ${res.status}`);
  }
  const json = (await res.json()) as YahooChartResponse;

  const result = json?.chart?.result?.[0];
  const timestamps = result?.timestamp;
  const quote = result?.indicators?.quote?.[0];
  if (!result || !Array.isArray(timestamps) || !quote) {
    throw new Error('Invalid Yahoo FX response');
  }

  const candles: Candle[] = [];
  for (let i = 0; i < timestamps.length; i++) {
    const o = quote.open?.[i];
    const h = quote.high?.[i];
    const l = quote.low?.[i];
    const c = quote.close?.[i];
    if (o == null || h == null || l == null || c == null) {
      continue;
    }
    candles.push({
      time: timestamps[i] * 1000,
      open: Number(o.toFixed(5)),
      high: Number(h.toFixed(5)),
      low: Number(l.toFixed(5)),
      close: Number(c.toFixed(5)),
      volume: Number(quote.volume?.[i] ?? 0),
    });
  }

  if (candles.length < 30) {
    throw new Error('Insufficient Yahoo FX candles');
  }

  const lastBarAgeMs = Date.now() - candles[candles.length - 1].time;
  // FX market closed (e.g. weekend > 20m stale) -> reject so Binance EURUSDT takes over
  if (lastBarAgeMs > 20 * 60 * 1000) {
    throw new Error('Yahoo FX market closed / stale');
  }

  const sliced = candles.slice(-220);
  const regularPrice =
    Number(result.meta?.regularMarketPrice) || sliced[sliced.length - 1].close;
  const prevClose =
    Number(result.meta?.chartPreviousClose ?? result.meta?.previousClose) || sliced[0].open;

  sliced[sliced.length - 1] = {
    ...sliced[sliced.length - 1],
    close: Number(regularPrice.toFixed(5)),
    high: Number(Math.max(sliced[sliced.length - 1].high, regularPrice).toFixed(5)),
    low: Number(Math.min(sliced[sliced.length - 1].low, regularPrice).toFixed(5)),
  };

  return {
    candles: sliced,
    regularMarketPrice: Number(regularPrice.toFixed(5)),
    previousClose: prevClose,
  };
}

export async function fetchBinance24hTickers(): Promise<
  Record<string, { price: number; change24hPct: number }>
> {
  const symbols = JSON.stringify(Object.values(BINANCE_SYMBOLS));
  const endpoints = [
    `https://data-api.binance.vision/api/v3/ticker/24hr?symbols=${encodeURIComponent(symbols)}`,
    `https://api.binance.com/api/v3/ticker/24hr?symbols=${encodeURIComponent(symbols)}`,
  ];

  for (const url of endpoints) {
    try {
      const res = await fetch(url, {
        headers: FETCH_HEADERS,
        signal: AbortSignal.timeout(4000),
      });
      if (!res.ok) continue;
      const rows = (await res.json()) as Array<{
        symbol: string;
        lastPrice: string;
        priceChangePercent: string;
      }>;
      if (!Array.isArray(rows)) continue;

      const out: Record<string, { price: number; change24hPct: number }> = {};
      for (const row of rows) {
        out[row.symbol] = {
          price: Number(row.lastPrice),
          change24hPct: Number(row.priceChangePercent),
        };
      }
      return out;
    } catch {
      // Try next endpoint
    }
  }
  return {};
}

/** Exact closed 5m bar for a specific open time (Binance crypto pairs). */
export async function fetchExactBinanceCandle(
  assetId: AssetId,
  openTimeMs: number
): Promise<Candle | null> {
  const symbol = BINANCE_SYMBOLS[assetId];
  for (const baseUrl of ['https://data-api.binance.vision', 'https://api.binance.com']) {
    try {
      const url =
        `${baseUrl}/api/v3/klines?symbol=${encodeURIComponent(symbol)}` +
        `&interval=5m&startTime=${openTimeMs}&endTime=${openTimeMs + 5 * 60_000 - 1}&limit=2`;
      const res = await fetch(url, {
        headers: FETCH_HEADERS,
        signal: AbortSignal.timeout(4000),
      });
      if (!res.ok) continue;
      const raw = (await res.json()) as Array<[number, string, string, string, string, string]>;
      if (!Array.isArray(raw) || raw.length === 0) continue;
      const match = raw.find((row) => Math.abs(Number(row[0]) - openTimeMs) < 60_000);
      if (!match) continue;
      return {
        time: Number(match[0]),
        open: Number(match[1]),
        high: Number(match[2]),
        low: Number(match[3]),
        close: Number(match[4]),
        volume: Number(match[5]),
      };
    } catch {
      // Try next endpoint
    }
  }
  return null;
}

/** Exact closed 5m bar from OKX for settlement (Workers egress to Binance is blocked). */
export async function fetchExactOkxCandle(
  binanceSymbol: string,
  openTimeMs: number
): Promise<Candle | null> {
  try {
    const instId = okxInstId(binanceSymbol);
    // `after` returns rows strictly older than the ts (newest-first) -> first row is our bucket
    const url =
      `https://www.okx.com/api/v5/market/candles?instId=${encodeURIComponent(instId)}` +
      `&bar=5m&after=${openTimeMs + 5 * 60_000}&limit=3`;
    const res = await fetch(url, {
      headers: FETCH_HEADERS,
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return null;
    const payload = (await res.json()) as OkxCandleResponse & {
      data?: Array<[string, string, string, string, string, string, ...string[]]>;
    };
    if (payload.code !== '0' || !Array.isArray(payload.data)) return null;
    const match = payload.data.find(
      (row) => Math.abs(Number(row[0]) - openTimeMs) < 60_000 && Number(row[8] ?? '1') === 1
    );
    if (!match) return null;
    return {
      time: Number(match[0]),
      open: Number(match[1]),
      high: Number(match[2]),
      low: Number(match[3]),
      close: Number(match[4]),
      volume: Number(match[5]),
    };
  } catch {
    return null;
  }
}

/** Exact closed 5m bar from Bybit spot (independent fallback). */
export async function fetchExactBybitCandle(
  binanceSymbol: string,
  openTimeMs: number
): Promise<Candle | null> {
  try {
    const url =
      `https://api.bybit.com/v5/market/kline?category=spot&symbol=${encodeURIComponent(binanceSymbol)}` +
      `&interval=5&start=${openTimeMs}&end=${openTimeMs + 5 * 60_000 - 1}&limit=1`;
    const res = await fetch(url, {
      headers: FETCH_HEADERS,
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return null;
    const payload = (await res.json()) as BybitKlineResponse;
    const row = payload.result?.list?.[0];
    if (payload.retCode !== 0 || !row || Math.abs(Number(row[0]) - openTimeMs) >= 60_000) {
      return null;
    }
    return {
      time: Number(row[0]),
      open: Number(row[1]),
      high: Number(row[2]),
      low: Number(row[3]),
      close: Number(row[4]),
      volume: Number(row[5]),
    };
  } catch {
    return null;
  }
}

/**
 * Single source of truth for settlements (server AND client via /api/candle):
 * the exact CLOSED 5m bar of the target candle, from a fixed venue order
 * (OKX -> Bybit -> Binance) so entry/close never mix venues.
 */
export async function fetchExactClosedCandle(
  assetId: AssetId,
  openTimeMs: number
): Promise<Candle | null> {
  if (assetId === 'EURUSD') {
    return fetchExactYahooBar(openTimeMs);
  }
  const symbol = BINANCE_SYMBOLS[assetId];

  try {
    const okx = await fetchExactOkxCandle(symbol, openTimeMs);
    if (okx) return okx;
  } catch {
    // Try next venue
  }
  try {
    const bybit = await fetchExactBybitCandle(symbol, openTimeMs);
    if (bybit) return bybit;
  } catch {
    // Try next venue
  }
  try {
    const binance = await fetchExactBinanceCandle(assetId, openTimeMs);
    if (binance) return binance;
  } catch {
    // All venues failed
  }
  return null;
}

/**
 * OKX fallback — Binance rejects Cloudflare Workers egress IPs (451/403),
 * so crypto candles/tickers fall back to OKX public market API.
 */

function okxInstId(binanceSymbol: string): string {
  // BTCUSDT -> BTC-USDT ; EURUSDT -> EUR-USDT ; PAXGUSDT -> PAXG-USDT
  const base = binanceSymbol.slice(0, -4);
  return `${base}-USDT`;
}

interface OkxCandleResponse {
  code?: string;
  data?: Array<[string, string, string, string, string, string, ...string[]]>;
}

export async function fetchOkxKlines(binanceSymbol: string, limit = 220): Promise<Candle[]> {
  const url =
    `https://www.okx.com/api/v5/market/candles?instId=${encodeURIComponent(okxInstId(binanceSymbol))}` +
    `&bar=5m&limit=${Math.min(Math.max(limit, 1), 300)}`;
  const res = await fetch(url, {
    headers: FETCH_HEADERS,
    signal: AbortSignal.timeout(4500),
  });
  if (!res.ok) {
    throw new Error(`OKX HTTP ${res.status}`);
  }
  const payload = (await res.json()) as OkxCandleResponse;
  const rows = payload.data;
  if (payload.code !== '0' || !Array.isArray(rows) || rows.length < 30) {
    throw new Error('Insufficient OKX candles');
  }
  // OKX returns newest-first; normalize to oldest-first Candle[]
  const candles: Candle[] = rows.map((row) => ({
    time: Number(row[0]),
    open: Number(row[1]),
    high: Number(row[2]),
    low: Number(row[3]),
    close: Number(row[4]),
    volume: Number(row[5]),
  }));
  candles.reverse();
  return candles;
}

interface OkxTickerResponse {
  code?: string;
  data?: Array<{
    instId?: string;
    last?: string;
    open24h?: string;
  }>;
}

export async function fetchOkx24hTickers(): Promise<
  Record<string, { price: number; change24hPct: number }>
> {
  const wanted = new Set(Object.values(BINANCE_SYMBOLS).map(okxInstId));
  const url = 'https://www.okx.com/api/v5/market/tickers?instType=SPOT';
  const res = await fetch(url, {
    headers: FETCH_HEADERS,
    signal: AbortSignal.timeout(4500),
  });
  if (!res.ok) {
    throw new Error(`OKX HTTP ${res.status}`);
  }
  const payload = (await res.json()) as OkxTickerResponse;
  if (payload.code !== '0' || !Array.isArray(payload.data)) {
    throw new Error('Invalid OKX tickers');
  }

  const out: Record<string, { price: number; change24hPct: number }> = {};
  for (const row of payload.data) {
    if (!row.instId || !wanted.has(row.instId)) continue;
    const last = Number(row.last);
    const open24h = Number(row.open24h);
    if (!Number.isFinite(last) || !Number.isFinite(open24h) || open24h <= 0) continue;
    const binanceSymbol = `${row.instId.replace('-USDT', '')}USDT`;
    out[binanceSymbol] = {
      price: last,
      change24hPct: Number((((last - open24h) / open24h) * 100).toFixed(2)),
    };
  }
  return out;
}

interface BybitKlineResponse {
  retCode?: number;
  result?: {
    list?: Array<[string, string, string, string, string, string, ...string[]]>;
  };
}

/** Bybit spot 5m klines — additional independent fallback (newest-first). */
export async function fetchBybitKlines(
  binanceSymbol: string,
  limit = 220
): Promise<Candle[]> {
  const url =
    `https://api.bybit.com/v5/market/kline?category=spot&symbol=${encodeURIComponent(binanceSymbol)}` +
    `&interval=5&limit=${Math.min(Math.max(limit, 1), 1000)}`;
  const res = await fetch(url, {
    headers: FETCH_HEADERS,
    signal: AbortSignal.timeout(4500),
  });
  if (!res.ok) {
    throw new Error(`Bybit HTTP ${res.status}`);
  }
  const payload = (await res.json()) as BybitKlineResponse;
  const rows = payload.result?.list;
  if (payload.retCode !== 0 || !Array.isArray(rows) || rows.length < 30) {
    throw new Error('Insufficient Bybit candles');
  }
  const candles: Candle[] = rows.map((row) => ({
    time: Number(row[0]),
    open: Number(row[1]),
    high: Number(row[2]),
    low: Number(row[3]),
    close: Number(row[4]),
    volume: Number(row[5]),
  }));
  candles.reverse();
  return candles;
}

/** Exact closed 5m FX bar from Yahoo for EURUSD settlement (null when market closed). */
export async function fetchExactYahooBar(openTimeMs: number): Promise<Candle | null> {
  try {
    const url = 'https://query1.finance.yahoo.com/v8/finance/chart/EURUSD=X?interval=5m&range=1d';
    const res = await fetch(url, {
      headers: {
        ...FETCH_HEADERS,
        'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36',
      },
      signal: AbortSignal.timeout(4500),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as YahooChartResponse;
    const result = json?.chart?.result?.[0];
    const timestamps = result?.timestamp ?? [];
    const quote = result?.indicators?.quote?.[0];
    if (!quote) return null;

    const targetSec = Math.round(openTimeMs / 1000);
    for (let i = 0; i < timestamps.length; i++) {
      if (Math.abs(timestamps[i] - targetSec) > 60) continue;
      const o = quote.open?.[i];
      const h = quote.high?.[i];
      const l = quote.low?.[i];
      const c = quote.close?.[i];
      if (o == null || h == null || l == null || c == null) return null;
      return {
        time: timestamps[i] * 1000,
        open: Number(o.toFixed(5)),
        high: Number(h.toFixed(5)),
        low: Number(l.toFixed(5)),
        close: Number(c.toFixed(5)),
        volume: Number(quote.volume?.[i] ?? 0),
      };
    }
  } catch {
    // fall through
  }
  return null;
}
