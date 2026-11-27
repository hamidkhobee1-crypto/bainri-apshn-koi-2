#!/usr/bin/env node
/**
 * db-init.mjs — creates the signal-history schema inside the Turso database
 * (bainri-apshn-koi-2). Idempotent: safe to run repeatedly.
 *
 * Usage:
 *   TURSO_DATABASE_URL="libsql://..." TURSO_AUTH_TOKEN="..." npm run db:init
 *   (or put the two values in .env — loaded automatically, no dependencies)
 */

import { readFileSync, existsSync } from 'node:fs';

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS signals (
    id TEXT PRIMARY KEY,
    asset_id TEXT NOT NULL,
    asset_label TEXT NOT NULL,
    direction TEXT NOT NULL CHECK (direction IN ('CALL', 'PUT')),
    confidence REAL NOT NULL,
    entry_price REAL NOT NULL,
    close_price REAL,
    candle_open_time INTEGER NOT NULL,
    candle_close_time INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'WIN', 'LOSS')),
    reasons TEXT NOT NULL DEFAULT '[]',
    decimals INTEGER NOT NULL DEFAULT 2,
    issued_at INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    settled_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_signals_asset_time ON signals (asset_id, candle_open_time DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_signals_status ON signals (status) WHERE status = 'PENDING'`,
  `CREATE INDEX IF NOT EXISTS idx_signals_created ON signals (created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS schema_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`,
  `INSERT INTO schema_meta (key, value) VALUES ('schema_version', '2.0.0')
     ON CONFLICT(key) DO UPDATE SET value = excluded.value,
       applied_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
];

function loadEnv() {
  const env = { ...process.env };
  const local = ['.env', '.dev.vars'];
  for (const file of local) {
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*"?([^"]*)"?\s*$/);
      if (m && env[m[1]] === undefined) env[m[1]] = m[2];
    }
  }
  return env;
}

const env = loadEnv();
const rawUrl = env.TURSO_DATABASE_URL ?? '';
const token = env.TURSO_AUTH_TOKEN ?? '';

if (!rawUrl || !token) {
  console.error('✗ TURSO_DATABASE_URL / TURSO_AUTH_TOKEN are required (env or .env file).');
  process.exit(1);
}

const base = rawUrl.startsWith('libsql://')
  ? `https://${rawUrl.slice('libsql://'.length)}`
  : rawUrl.replace(/\/+$/, '');
const endpoint = `${base}/v2/pipeline`;

function toArg(v) {
  if (v === null) return { type: 'null' };
  if (typeof v === 'number') {
    return Number.isInteger(v) ? { type: 'integer', value: String(v) } : { type: 'float', value: String(v) };
  }
  return { type: 'text', value: String(v) };
}

async function run(statements) {
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      requests: [
        ...statements.map((sql) => ({ type: 'execute', stmt: { sql, args: [] } })),
        { type: 'close' },
      ],
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`Turso HTTP ${res.status}`);
  const payload = await res.json();
  for (const step of payload.results ?? []) {
    const resp = step.response;
    if (resp?.type === 'error') {
      throw new Error(`SQL error: ${resp.message} (${resp.code})`);
    }
  }
}

try {
  await run(SCHEMA);
  const verify = await fetch(endpoint, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      requests: [
        { type: 'execute', stmt: { sql: "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name" } },
        { type: 'execute', stmt: { sql: 'SELECT COUNT(*) AS n FROM signals' } },
        { type: 'close' },
      ],
    }),
    signal: AbortSignal.timeout(15000),
  });
  const check = await verify.json();
  const tables = check.results?.[0]?.response?.result?.rows?.map((r) => r[0]?.value) ?? [];
  const count = check.results?.[1]?.response?.result?.rows?.[0]?.[0]?.value ?? '?';
  console.log('✓ Schema applied.');
  console.log('  tables:', tables.join(', '));
  console.log('  signals row count:', count);
} catch (err) {
  console.error('✗ db:init failed:', err?.message ?? err);
  process.exit(1);
}
