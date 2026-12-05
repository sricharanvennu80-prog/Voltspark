import http from 'node:http';
import { createReadStream, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

const root = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT || 4173);
const maxBodyBytes = 12_000;
const adminToken = process.env.ADMIN_TOKEN || '';
const supabaseUrl = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const supabaseKey = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '';

/* ---------- Storage: Supabase if configured, otherwise local SQLite ---------- */
let store;
if (supabaseUrl && supabaseKey) {
  const headers = { apikey: supabaseKey, 'content-type': 'application/json' };
  // Legacy service_role keys are JWTs and also go in Authorization; new sb_secret_ keys must not.
  if (supabaseKey.startsWith('eyJ')) headers.authorization = `Bearer ${supabaseKey}`;
  const call = async (method, table, query, body) => {
    const response = await fetch(`${supabaseUrl}/rest/v1/${table}${query}`, {
      method,
      headers: { ...headers, prefer: 'return=representation' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) {
      console.error(`Supabase ${method} ${table} failed: ${response.status} ${(await response.text()).slice(0, 500)}`);
      throw new Error('database_write_failed');
    }
    return response.json();
  };
  store = {
    name: 'supabase',
    insert: async (table, row) => (await call('POST', table, '', row))[0],
    list: (table, limit) => call('GET', table, `?select=*&order=created_at.desc&limit=${limit}`)
  };
} else {
  const { DatabaseSync } = await import('node:sqlite');
  const dataDir = process.env.DATA_DIR || path.join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'voltpark.db'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS reports (
      id TEXT PRIMARY KEY, issue_type TEXT NOT NULL, place TEXT NOT NULL, details TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
    CREATE TABLE IF NOT EXISTS reservation_requests (
      id TEXT PRIMARY KEY, station_id INTEGER NOT NULL, station_name TEXT NOT NULL,
      station_type TEXT NOT NULL CHECK (station_type IN ('Parking','Charging')),
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
  `);
  const tables = {
    reports: ['issue_type', 'place', 'details'],
    reservation_requests: ['station_id', 'station_name', 'station_type']
  };
  store = {
    name: 'sqlite',
    insert: async (table, row) => {
      const cols = tables[table];
      const id = crypto.randomUUID();
      const createdAt = new Date().toISOString();
      db.prepare(`INSERT INTO ${table} (id, ${cols.join(',')}, created_at) VALUES (?, ${cols.map(() => '?').join(',')}, ?)`)
        .run(id, ...cols.map(c => row[c]), createdAt);
      return { id, created_at: createdAt };
    },
    list: async (table, limit) => db.prepare(`SELECT * FROM ${table} ORDER BY created_at DESC LIMIT ?`).all(limit)
  };
}

/* ---------- Helpers ---------- */
const securityHeaders = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'x-frame-options': 'DENY'
};

function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...securityHeaders });
  res.end(JSON.stringify(body));
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBodyBytes) throw new Error('body_too_large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

// Simple per-IP limit: 20 writes per minute.
const hits = new Map();
function rateLimited(req) {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter(t => now - t < 60_000);
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.some(t => now - t < 60_000)) hits.delete(k);
  return recent.length > 20;
}

function isAdmin(req) {
  if (!adminToken) return false;
  const given = Buffer.from(String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
  const expected = Buffer.from(adminToken);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

/* ---------- Server ---------- */
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://localhost');

  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...securityHeaders });
    return createReadStream(path.join(root, 'index.html')).pipe(res);
  }
  if (req.method === 'GET' && url.pathname === '/healthz') return sendJson(res, 200, { ok: true, database: store.name });

  // Review saved data:  curl -H "Authorization: Bearer $ADMIN_TOKEN" https://your-site/api/admin/reports
  if (req.method === 'GET' && (url.pathname === '/api/admin/reports' || url.pathname === '/api/admin/reservations')) {
    if (!isAdmin(req)) return sendJson(res, 401, { error: 'Unauthorized.' });
    try {
      const table = url.pathname.endsWith('reports') ? 'reports' : 'reservation_requests';
      return sendJson(res, 200, await store.list(table, 200));
    } catch {
      return sendJson(res, 503, { error: 'Could not read from the database.' });
    }
  }

  if (req.method === 'POST' && (url.pathname === '/api/reports' || url.pathname === '/api/reservations')) {
    if (rateLimited(req)) return sendJson(res, 429, { error: 'Too many requests. Please wait a minute.' });
    try {
      const data = await readJson(req);
      let table, row;
      if (url.pathname === '/api/reports') {
        table = 'reports';
        row = {
          issue_type: String(data.type || '').trim().slice(0, 100),
          place: String(data.place || '').trim().slice(0, 180),
          details: String(data.details || '').trim().slice(0, 3000)
        };
        if (!row.issue_type || !row.place || !row.details) return sendJson(res, 400, { error: 'Please include an issue type, place, and description.' });
      } else {
        table = 'reservation_requests';
        row = {
          station_id: Number(data.stationId),
          station_name: String(data.stationName || '').trim().slice(0, 180),
          station_type: String(data.type || '').trim().slice(0, 40)
        };
        if (!Number.isInteger(row.station_id) || !row.station_name || !['Parking', 'Charging'].includes(row.station_type)) return sendJson(res, 400, { error: 'Invalid reservation request.' });
      }
      const saved = await store.insert(table, row);
      return sendJson(res, 201, { id: saved.id, createdAt: saved.created_at });
    } catch (error) {
      if (error.message === 'body_too_large') return sendJson(res, 413, { error: 'Request is too large.' });
      if (error instanceof SyntaxError) return sendJson(res, 400, { error: 'Invalid JSON.' });
      console.error(error);
      return sendJson(res, 503, { error: 'Could not save this request. Please try again.' });
    }
  }

  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', ...securityHeaders });
  res.end('Not found');
});

server.listen(port, '0.0.0.0', () => console.log(`Voltpark is available on port ${port} (database: ${store.name})`));
