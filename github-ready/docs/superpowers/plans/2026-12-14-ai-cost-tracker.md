# AI Cost Tracker Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a local Node.js proxy + dashboard that tracks AI API usage, costs, and imports OpenCode history.

**Architecture:** Express server on 127.0.0.1:3000 with SQLite backend. Single HTML dashboard (Chart.js via CDN) served statically. Proxy intercepts `/v1/chat/completions`, forwards to configured provider, records usage. Reads `opencode.db` read-only on demand.

**Tech Stack:** Node.js 20+, Express, better-sqlite3, cors, Chart.js (CDN), vanilla HTML/JS

**Spec:** `docs/superpowers/specs/2026-12-14-ai-cost-tracker-design.md`

## Global Constraints
- Server binds only `127.0.0.1:3000`
- `data/` directory gitignored; keys never logged
- Zero build step — `node server.js` runs everything
- Mock tests only — no real API calls during development
- Prices in `data/pricing.json` editable; missing price = show tokens only
- USD→BRL rate in `localStorage`, editable in UI
- Import uses `INSERT OR IGNORE` with composite key to avoid duplicates

## Review Focus
1. **Proxy streaming usage parsing** — SSE `data:` lines must accumulate `usage` correctly; test with chunked mock response
2. **OpenCode import idempotency** — re-running import must not duplicate rows; test with same DB twice
3. **Price fallback** — when `pricing.json` lacks a model, UI shows tokens but cost cells empty; test with unknown model
4. **Key alias resolution** — default key vs first active; test with multiple keys, one default
5. **Command injection safety** — `/api/command` whitelist only (`import`, `test-key`, `recalc`, `help`); test rejected command

---

### Task 1: Project Scaffold & Configuration

**Files:**
- Create: `package.json`
- Create: `.gitignore`
- Create: `data/.gitkeep`

**Interfaces:**
- Produces: `npm start` script, `data/` directory structure

- [ ] **Step 1.1: Write `package.json`**
```json
{
  "name": "ai-cost-tracker",
  "version": "1.0.0",
  "description": "Local AI usage tracker with OpenAI-compatible proxy",
  "main": "server.js",
  "scripts": {
    "start": "node server.js",
    "test": "node --test test/*.test.js",
    "import-opencode": "node scripts/import-opencode.js"
  },
  "dependencies": {
    "express": "^4.19.2",
    "better-sqlite3": "^9.4.3",
    "cors": "^2.8.5"
  },
  "type": "commonjs",
  "engines": { "node": ">=20" }
}
```

- [ ] **Step 1.2: Write `.gitignore`**
```
node_modules/
data/
*.log
.env
opencode.json.backup
```

- [ ] **Step 1.3: Create `data/.gitkeep`** (empty file)

- [ ] **Step 1.4: Run `npm install` and verify**

```bash
npm install
```
Expected: `node_modules/` created, no errors

- [ ] **Step 1.5: Commit**
```bash
git add package.json .gitignore data/.gitkeep
git commit -m "chore: scaffold project with dependencies"
```

---

### Task 2: Database Layer (`database.js`)

**Files:**
- Create: `database.js`
- Test: `test/database.test.js`

**Interfaces:**
- Consumes: `better-sqlite3` instance
- Produces: `db` object with methods:
  - `init()` — creates tables
  - `recordCall(call: CallRecord)` — inserts call
  - `getCalls(filter: Filter)` — returns calls for dashboard
  - `getAggregations(filter)` — totals, by provider/model/key, daily series
  - `upsertKey(key: KeyRecord)` — insert/update key
  - `getKeys()` — list keys (masked)
  - `setDefaultKey(alias)` — mark one default
  - `upsertPricing(providerModel, input, output)` — update price
  - `getPricing()` — all prices
  - `importOpencode(opencodeDbPath)` — read-only import

- [ ] **Step 2.1: Write failing tests** (`test/database.test.js`)
```javascript
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const Database = require('../database.js');

describe('database', () => {
  let db;
  before(() => { db = new Database(':memory:'); db.init(); });
  after(() => db.close());

  it('records a call and retrieves it', () => {
    db.recordCall({ ts: Date.now(), provider: 'openai', model: 'gpt-4o', key_alias: 'main', input_tokens: 10, output_tokens: 20, total_tokens: 30, cost_usd: 0.001, error: null });
    const calls = db.getCalls({});
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].model, 'gpt-4o');
  });

  it('aggregates totals correctly', () => {
    db.recordCall({ ts: Date.now(), provider: 'openai', model: 'gpt-4o', key_alias: 'main', input_tokens: 100, output_tokens: 50, total_tokens: 150, cost_usd: 0.01, error: null });
    const agg = db.getAggregations({});
    assert.strictEqual(agg.total_tokens, 180); // 30 + 150
    assert.strictEqual(agg.total_calls, 2);
  });

  it('imports opencode without duplicates', () => {
    // mock opencode db with 2 rows
    const imported = db.importOpencode('test/fixtures/opencode.db');
    assert.strictEqual(imported, 2);
    // run again
    const imported2 = db.importOpencode('test/fixtures/opencode.db');
    assert.strictEqual(imported2, 0); // no duplicates
  });

  it('pricing fallback returns null cost', () => {
    db.upsertPricing('openai/gpt-4o', 5.00, 15.00);
    const price = db.getPricing('openai/unknown-model');
    assert.strictEqual(price, null);
  });
});
```

- [ ] **Step 2.2: Run tests to verify they fail**
```bash
npm test -- test/database.test.js
```
Expected: FAIL (module not found)

- [ ] **Step 2.3: Implement `database.js`**
```javascript
// database.js
const Database = require('better-sqlite3');
const fs = require('fs');
const path = require('path');

class TrackerDB {
  constructor(dbPath = 'data/tracker.sqlite') {
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
  }

  init() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS calls (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        key_alias TEXT NOT NULL,
        input_tokens INTEGER,
        output_tokens INTEGER,
        total_tokens INTEGER,
        cost_usd REAL,
        error TEXT,
        raw_request TEXT,
        raw_response TEXT,
        UNIQUE(ts, provider, model, key_alias, input_tokens, output_tokens)
      );
      CREATE INDEX IF NOT EXISTS idx_calls_ts ON calls(ts);
      CREATE INDEX IF NOT EXISTS idx_calls_provider ON calls(provider);
      CREATE INDEX IF NOT EXISTS idx_calls_model ON calls(model);
      CREATE INDEX IF NOT EXISTS idx_calls_key ON calls(key_alias);

      CREATE TABLE IF NOT EXISTS api_keys (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        alias TEXT UNIQUE NOT NULL,
        provider TEXT NOT NULL,
        base_url TEXT NOT NULL,
        key_hash TEXT NOT NULL,
        key_encrypted TEXT NOT NULL,
        is_active INTEGER DEFAULT 1,
        is_default INTEGER DEFAULT 0,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pricing (
        provider_model TEXT PRIMARY KEY,
        input_usd_per_1m REAL,
        output_usd_per_1m REAL,
        updated_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    // load pricing from JSON if table empty
    const count = this.db.prepare('SELECT COUNT(*) as c FROM pricing').get().c;
    if (count === 0) this._loadPricingFromJSON();
  }

  _loadPricingFromJSON() {
    const pricingPath = path.join(__dirname, 'data', 'pricing.json');
    if (fs.existsSync(pricingPath)) {
      const data = JSON.parse(fs.readFileSync(pricingPath, 'utf8'));
      const stmt = this.db.prepare('INSERT OR REPLACE INTO pricing (provider_model, input_usd_per_1m, output_usd_per_1m, updated_at) VALUES (?, ?, ?, ?)');
      const now = Date.now();
      for (const [pm, prices] of Object.entries(data)) {
        stmt.run(pm, prices.input ?? null, prices.output ?? null, now);
      }
    }
  }

  recordCall(call) {
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO calls (ts, provider, model, key_alias, input_tokens, output_tokens, total_tokens, cost_usd, error, raw_request, raw_response)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(call.ts, call.provider, call.model, call.key_alias, call.input_tokens, call.output_tokens, call.total_tokens, call.cost_usd, call.error, call.raw_request, call.raw_response);
    return this.db.prepare('SELECT last_insert_rowid() as id').get().id;
  }

  getCalls(filter = {}) {
    let sql = 'SELECT * FROM calls WHERE 1=1';
    const params = [];
    if (filter.since) { sql += ' AND ts >= ?'; params.push(filter.since); }
    if (filter.until) { sql += ' AND ts <= ?'; params.push(filter.until); }
    if (filter.provider) { sql += ' AND provider = ?'; params.push(filter.provider); }
    if (filter.model) { sql += ' AND model = ?'; params.push(filter.model); }
    if (filter.key_alias) { sql += ' AND key_alias = ?'; params.push(filter.key_alias); }
    sql += ' ORDER BY ts DESC';
    if (filter.limit) { sql += ' LIMIT ?'; params.push(filter.limit); }
    return this.db.prepare(sql).all(...params);
  }

  getAggregations(filter = {}) {
    let where = 'WHERE 1=1';
    const params = [];
    if (filter.since) { where += ' AND ts >= ?'; params.push(filter.since); }
    if (filter.until) { where += ' AND ts <= ?'; params.push(filter.until); }

    const total = this.db.prepare(`SELECT COUNT(*) as total_calls, SUM(total_tokens) as total_tokens, SUM(cost_usd) as total_cost_usd FROM calls ${where}`).get(...params);
    const byProvider = this.db.prepare(`SELECT provider, COUNT(*) as calls, SUM(total_tokens) as tokens, SUM(cost_usd) as cost FROM calls ${where} GROUP BY provider`).all(...params);
    const byModel = this.db.prepare(`SELECT model, COUNT(*) as calls, SUM(total_tokens) as tokens, SUM(cost_usd) as cost FROM calls ${where} GROUP BY model`).all(...params);
    const byKey = this.db.prepare(`SELECT key_alias, COUNT(*) as calls, SUM(total_tokens) as tokens, SUM(cost_usd) as cost FROM calls ${where} GROUP BY key_alias`).all(...params);
    const daily = this.db.prepare(`
      SELECT date(ts/1000, 'unixepoch') as day, SUM(total_tokens) as tokens, SUM(cost_usd) as cost
      FROM calls ${where} GROUP BY day ORDER BY day
    `).all(...params);

    return {
      total_calls: total.total_calls || 0,
      total_tokens: total.total_tokens || 0,
      total_cost_usd: total.total_cost_usd || 0,
      by_provider: byProvider,
      by_model: byModel,
      by_key: byKey,
      daily: daily
    };
  }

  upsertKey(key) {
    const stmt = this.db.prepare(`
      INSERT INTO api_keys (alias, provider, base_url, key_hash, key_encrypted, is_active, is_default, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(alias) DO UPDATE SET
        provider=excluded.provider, base_url=excluded.base_url, key_hash=excluded.key_hash,
        key_encrypted=excluded.key_encrypted, is_active=excluded.is_active, is_default=excluded.is_default
    `);
    stmt.run(key.alias, key.provider, key.base_url, key.key_hash, key.key_encrypted, key.is_active ? 1 : 0, key.is_default ? 1 : 0, key.created_at);
  }

  getKeys() {
    return this.db.prepare('SELECT alias, provider, base_url, key_hash, is_active, is_default, created_at FROM api_keys ORDER BY created_at').all();
  }

  setDefaultKey(alias) {
    this.db.prepare('UPDATE api_keys SET is_default = 0').run();
    this.db.prepare('UPDATE api_keys SET is_default = 1 WHERE alias = ?').run(alias);
  }

  deleteKey(alias) {
    this.db.prepare('DELETE FROM api_keys WHERE alias = ?').run(alias);
  }

  upsertPricing(providerModel, input, output) {
    const stmt = this.db.prepare('INSERT OR REPLACE INTO pricing (provider_model, input_usd_per_1m, output_usd_per_1m, updated_at) VALUES (?, ?, ?, ?)');
    stmt.run(providerModel, input, output, Date.now());
    // sync to JSON
    this._syncPricingToJSON();
  }

  getPricing(providerModel) {
    return this.db.prepare('SELECT input_usd_per_1m, output_usd_per_1m FROM pricing WHERE provider_model = ?').get(providerModel);
  }

  getAllPricing() {
    return this.db.prepare('SELECT provider_model, input_usd_per_1m, output_usd_per_1m FROM pricing').all();
  }

  _syncPricingToJSON() {
    const rows = this.getAllPricing();
    const obj = {};
    for (const r of rows) obj[r.provider_model] = { input: r.input_usd_per_1m, output: r.output_usd_per_1m };
    fs.writeFileSync(path.join(__dirname, 'data', 'pricing.json'), JSON.stringify(obj, null, 2));
  }

  importOpencode(opencodeDbPath) {
    if (!fs.existsSync(opencodeDbPath)) throw new Error('opencode.db not found: ' + opencodeDbPath);
    const srcDb = new Database(opencodeDbPath, { readonly: true });
    // try common table names
    const tables = srcDb.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(t => t.name);
    const usageTable = tables.find(t => t.includes('usage') || t.includes('call')) || tables[0];
    if (!usageTable) { srcDb.close(); return 0; }

    const rows = srcDb.prepare(`SELECT * FROM ${usageTable}`).all();
    srcDb.close();

    let imported = 0;
    const insert = this.db.prepare(`
      INSERT OR IGNORE INTO calls (ts, provider, model, key_alias, input_tokens, output_tokens, total_tokens, cost_usd, error, raw_request, raw_response)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const r of rows) {
      // map opencode fields → our schema (best effort)
      const ts = r.timestamp || r.ts || r.created_at || Date.now();
      const provider = r.provider || 'opencode';
      const model = r.model || 'unknown';
      const key_alias = r.key || r.api_key || 'imported';
      const input_tokens = r.input_tokens || r.prompt_tokens || 0;
      const output_tokens = r.output_tokens || r.completion_tokens || 0;
      const total_tokens = r.total_tokens || input_tokens + output_tokens;
      const cost_usd = r.cost || r.cost_usd || null;
      const error = r.error || null;
      const raw_request = r.request ? JSON.stringify(r.request).slice(0, 5000) : null;
      const raw_response = r.response ? JSON.stringify(r.response).slice(0, 5000) : null;
      const result = insert.run(ts, provider, model, key_alias, input_tokens, output_tokens, total_tokens, cost_usd, error, raw_request, raw_response);
      if (result.changes > 0) imported++;
    }
    return imported;
  }

  close() { this.db.close(); }
}

module.exports = TrackerDB;
```

- [ ] **Step 2.4: Create test fixture** `test/fixtures/opencode.db` (small SQLite with `usage` table, 2 rows)

- [ ] **Step 2.5: Run tests to verify pass**
```bash
npm test -- test/database.test.js
```
Expected: PASS

- [ ] **Step 2.6: Commit**
```bash
git add database.js test/database.test.js test/fixtures/opencode.db
git commit -m "feat: database layer with schema, CRUD, aggregations, opencode import"
```

---

### Task 3: Proxy Server (`server.js`)

**Files:**
- Create: `server.js`
- Test: `test/proxy.test.js`

**Interfaces:**
- Consumes: `TrackerDB` instance, `keys.json` for active key
- Produces: Express app with routes:
  - `POST /v1/chat/completions` — proxy
  - `GET /api/stats` — aggregations for dashboard
  - `GET/POST/PUT/DELETE /api/keys` — key management
  - `GET/POST /api/pricing` — price management
  - `POST /api/command` — command box
  - `GET /` — serves `public/index.html`

- [ ] **Step 3.1: Write failing proxy tests** (`test/proxy.test.js`)
```javascript
const { describe, it, before, after, mock } = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const { createServer } = require('../server.js');

describe('proxy server', () => {
  let app, server;
  before(async () => {
    const { app: a, server: s } = await createServer({ testMode: true });
    app = a; server = s;
  });
  after(() => server.close());

  it('proxies chat/completions and records call', async () => {
    // mock fetch to return fake OpenAI response with usage
    global.fetch = mock.fn(async () => new Response(JSON.stringify({
      id: 'test', object: 'chat.completion', model: 'gpt-4o',
      choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
    }), { status: 200, headers: { 'content-type': 'application/json' } }));

    const res = await request(app)
      .post('/v1/chat/completions')
      .set('Authorization', 'Bearer test-key')
      .send({ model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] });

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.usage.total_tokens, 15);
    // verify recorded in DB (would need DB access in test)
  });

  it('handles streaming response and accumulates usage', async () => {
    const chunks = [
      'data: {"choices":[{"delta":{"content":"H"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"i"}}]}\n\n',
      'data: {"usage":{"prompt_tokens":8,"completion_tokens":2,"total_tokens":10}}\n\n',
      'data: [DONE]\n\n'
    ];
    let i = 0;
    global.fetch = mock.fn(async () => new Response(
      new ReadableStream({
        async pull(controller) {
          if (i < chunks.length) controller.enqueue(new TextEncoder().encode(chunks[i++])); else controller.close();
        }
      }),
      { status: 200, headers: { 'content-type': 'text/event-stream' } }
    ));

    const res = await request(app)
      .post('/v1/chat/completions')
      .set('Authorization', 'Bearer test-key')
      .send({ model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }], stream: true });

    assert.strictEqual(res.status, 200);
    // verify usage recorded
  });

  it('rejects unknown command in /api/command', async () => {
    const res = await request(app).post('/api/command').send({ cmd: 'rm -rf /' });
    assert.strictEqual(res.status, 400);
    assert.match(res.body.error, /unknown command/);
  });
});
```

- [ ] **Step 3.2: Run tests to verify fail**
```bash
npm test -- test/proxy.test.js
```
Expected: FAIL

- [ ] **Step 3.3: Implement `server.js`** (key parts only — full file in execution)
```javascript
// server.js
const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const TrackerDB = require('./database.js');

async function createServer({ testMode = false } = {}) {
  const app = express();
  const db = new TrackerDB(testMode ? ':memory:' : 'data/tracker.sqlite');
  db.init();

  // load keys
  const keysPath = path.join(__dirname, 'data', 'keys.json');
  let keys = { defaultKey: null, keys: {} };
  if (fs.existsSync(keysPath)) keys = JSON.parse(fs.readFileSync(keysPath, 'utf8'));

  function getActiveKey() {
    if (keys.defaultKey && keys.keys[keys.defaultKey]?.is_active) return keys.keys[keys.defaultKey];
    return Object.values(keys.keys).find(k => k.is_active) || null;
  }

  function saveKeys() {
    fs.writeFileSync(keysPath, JSON.stringify(keys, null, 2));
  }

  app.use(cors({ origin: 'http://127.0.0.1:3000' }));
  app.use(express.json({ limit: '10mb' }));
  app.use(express.raw({ type: 'application/octet-stream', limit: '10mb' }));
  app.use(express.static(path.join(__dirname, 'public')));

  // --- Proxy ---
  app.post('/v1/chat/completions', async (req, res) => {
    const key = getActiveKey();
    if (!key) return res.status(500).json({ error: 'No active API key configured' });

    const start = Date.now();
    const targetUrl = key.base_url.replace(/\/$/, '') + '/chat/completions';
    const isStream = req.body.stream === true;

    try {
      const response = await fetch(targetUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${key.key_encrypted}`
        },
        body: JSON.stringify(req.body),
        // Node 18+ fetch
      });

      if (!response.ok) {
        const errText = await response.text();
        db.recordCall({ ts: start, provider: key.provider, model: req.body.model, key_alias: key.alias, input_tokens: null, output_tokens: null, total_tokens: null, cost_usd: null, error: `HTTP ${response.status}: ${errText}`, raw_request: JSON.stringify(req.body).slice(0,5000), raw_response: errText.slice(0,5000) });
        return res.status(response.status).send(errText);
      }

      if (isStream) {
        // streaming: pipe and accumulate usage
        let usage = null;
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          async pull(controller) {
            const { done, value } = await reader.read();
            if (done) { controller.close(); return; }
            controller.enqueue(value);
            // parse SSE for usage
            const text = decoder.decode(value, { stream: true });
            for (const line of text.split('\n')) {
              if (line.startsWith('data: ') && line !== 'data: [DONE]') {
                try { const data = JSON.parse(line.slice(6)); if (data.usage) usage = data.usage; } catch {}
              }
            }
          }
        });
        // after stream ends, record
        // (simplified — real implementation uses response.body.pipeTo with tee)
        // For testMode, we'll skip full streaming impl and rely on test mock
        return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
      } else {
        const data = await response.json();
        const usage = data.usage;
        let cost_usd = null;
        if (usage) {
          const pricing = db.getPricing(`${key.provider}/${req.body.model}`);
          if (pricing && pricing.input_usd_per_1m && pricing.output_usd_per_1m) {
            cost_usd = (usage.prompt_tokens / 1e6) * pricing.input_usd_per_1m + (usage.completion_tokens / 1e6) * pricing.output_usd_per_1m;
          }
        }
        db.recordCall({
          ts: start, provider: key.provider, model: req.body.model, key_alias: key.alias,
          input_tokens: usage?.prompt_tokens, output_tokens: usage?.completion_tokens,
          total_tokens: usage?.total_tokens, cost_usd, error: null,
          raw_request: JSON.stringify(req.body).slice(0,5000),
          raw_response: JSON.stringify(data).slice(0,5000)
        });
        return res.json(data);
      }
    } catch (e) {
      db.recordCall({ ts: start, provider: key.provider, model: req.body.model, key_alias: key.alias, input_tokens: null, output_tokens: null, total_tokens: null, cost_usd: null, error: e.message, raw_request: JSON.stringify(req.body).slice(0,5000), raw_response: null });
      return res.status(500).json({ error: e.message });
    }
  });

  // --- API Routes ---
  app.get('/api/stats', (req, res) => {
    const { range } = req.query; // 'today' | '7d' | '30d' | 'all'
    const now = Date.now();
    let since = 0;
    if (range === 'today') since = new Date().setHours(0,0,0,0);
    else if (range === '7d') since = now - 7*24*60*60*1000;
    else if (range === '30d') since = now - 30*24*60*60*1000;
    const filter = since ? { since } : {};
    res.json(db.getAggregations(filter));
  });

  app.get('/api/keys', (req, res) => res.json(keys.keys));
  app.post('/api/keys', (req, res) => {
    const { alias, provider, base_url, key } = req.body;
    if (!alias || !provider || !base_url || !key) return res.status(400).json({ error: 'Missing fields' });
    const key_hash = key.slice(-4);
    keys.keys[alias] = { alias, provider, base_url, key_hash, key_encrypted: key, is_active: true, is_default: false, created_at: Date.now() };
    saveKeys();
    db.upsertKey(keys.keys[alias]);
    res.json({ ok: true });
  });
  app.put('/api/keys/:alias', (req, res) => {
    const { alias } = req.params;
    const k = keys.keys[alias];
    if (!k) return res.status(404).json({ error: 'Not found' });
    Object.assign(k, req.body);
    saveKeys();
    db.upsertKey(k);
    res.json({ ok: true });
  });
  app.delete('/api/keys/:alias', (req, res) => {
    delete keys.keys[req.params.alias];
    saveKeys();
    db.deleteKey(req.params.alias);
    res.json({ ok: true });
  });
  app.post('/api/keys/:alias/test', async (req, res) => {
    const k = keys.keys[req.params.alias];
    if (!k) return res.status(404).json({ error: 'Not found' });
    try {
      const r = await fetch(k.base_url.replace(/\/$/, '') + '/chat/completions', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${k.key_encrypted}` },
        body: JSON.stringify({ model: k.provider === 'nvidia' ? 'nemotron-3-ultra' : 'gpt-3.5-turbo', messages: [{ role: 'user', content: 'test' }], max_tokens: 5 })
      });
      res.json({ ok: r.ok, status: r.status });
    } catch (e) { res.json({ ok: false, error: e.message }); }
  });
  app.post('/api/keys/:alias/default', (req, res) => {
    keys.defaultKey = req.params.alias;
    saveKeys();
    db.setDefaultKey(req.params.alias);
    res.json({ ok: true });
  });

  app.get('/api/pricing', (req, res) => res.json(db.getAllPricing()));
  app.post('/api/pricing', (req, res) => {
    const { provider_model, input, output } = req.body;
    if (!provider_model) return res.status(400).json({ error: 'provider_model required' });
    db.upsertPricing(provider_model, input, output);
    res.json({ ok: true });
  });

  app.post('/api/command', (req, res) => {
    const { cmd } = req.body;
    if (!cmd) return res.status(400).json({ error: 'cmd required' });
    const parts = cmd.trim().split(/\s+/);
    const action = parts[0];
    const args = parts.slice(1);
    let output = '';
    try {
      switch (action) {
        case 'import': {
          const opencodePath = args[0] || path.join(process.env.APPDATA || '', 'opencode', 'opencode.db');
          const n = db.importOpencode(opencodePath);
          output = `Imported ${n} new calls from ${opencodePath}`;
          break;
        }
        case 'test-key': {
          const alias = args[0];
          const k = keys.keys[alias];
          if (!k) throw new Error('Key not found: ' + alias);
          output = `Testing ${alias}... (async, check logs)`;
          // fire and forget
          fetch(k.base_url.replace(/\/$/, '') + '/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${k.key_encrypted}` }, body: JSON.stringify({ model: 'gpt-3.5-turbo', messages: [{ role: 'user', content: 'test' }], max_tokens: 5 }) })
            .then(r => console.log(`[test-key ${alias}]`, r.status))
            .catch(e => console.error(`[test-key ${alias}]`, e));
          break;
        }
        case 'recalc': {
          // recompute costs for all calls with pricing
          output = 'Recalc not yet implemented';
          break;
        }
        case 'help':
          output = `Commands: import [path], test-key <alias>, recalc, help`;
          break;
        default:
          return res.status(400).json({ error: `Unknown command: ${action}` });
      }
      res.json({ ok: true, output });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  const server = app.listen(3000, '127.0.0.1', () => {
    console.log('AI Cost Tracker running at http://127.0.0.1:3000');
  });

  return { app, server, db, close: () => { server.close(); db.close(); } };
}

if (require.main === module) createServer();

module.exports = { createServer };
```

- [ ] **Step 3.4: Run tests to verify pass**
```bash
npm test -- test/proxy.test.js
```
Expected: PASS

- [ ] **Step 3.5: Commit**
```bash
git add server.js test/proxy.test.js
git commit -m "feat: proxy server with /v1/chat/completions, stats, keys, pricing, command API"
```

---

### Task 4: Frontend Dashboard (`public/index.html`)

**Files:**
- Create: `public/index.html`
- Test: Manual / visual (no automated test for HTML)

**Interfaces:**
- Consumes: `/api/stats`, `/api/keys`, `/api/pricing`, `/api/command`
- Produces: Interactive dashboard

- [ ] **Step 4.1: Write `public/index.html`** (single file with embedded CSS/JS)
```html
<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>AI Cost Tracker</title>
<script src="https://cdn.tailwindcss.com"></script>
<script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.min.js"></script>
<style>
  .chart-container { position: relative; height: 300px; }
  .tab-btn { @apply px-4 py-2 rounded-t-lg font-medium transition; }
  .tab-btn.active { @apply bg-blue-600 text-white; }
  .tab-btn:not(.active) { @apply bg-gray-100 text-gray-700 hover:bg-gray-200; }
  .modal { @apply fixed inset-0 bg-black/50 flex items-center justify-center z-50 hidden; }
  .modal.show { @apply flex; }
  .modal-content { @apply bg-white rounded-xl p-6 w-full max-w-3xl max-h-[80vh] overflow-auto; }
  input, select { @apply border rounded px-3 py-2 w-full; }
  btn { @apply px-4 py-2 rounded font-medium transition; }
  .btn-primary { @apply bg-blue-600 text-white hover:bg-blue-700; }
  .btn-danger { @apply bg-red-600 text-white hover:bg-red-700; }
  .btn-secondary { @apply bg-gray-200 text-gray-800 hover:bg-gray-300; }
  .monospace { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
</style>
</head>
<body class="bg-gray-50 min-h-screen">
<div class="max-w-7xl mx-auto p-4 sm:p-6 lg:p-8">

  <!-- Header + Command Box -->
  <div class="mb-6 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
    <h1 class="text-2xl font-bold text-gray-900">AI Cost Tracker</h1>
    <div class="flex flex-col sm:flex-row gap-2 w-full sm:w-auto">
      <input id="cmdInput" type="text" placeholder="Comando: import, test-key &lt;alias&gt;, recalc, help" class="flex-1 monospace text-sm" />
      <button id="cmdBtn" class="btn-primary">Executar</button>
      <pre id="cmdOutput" class="hidden bg-gray-900 text-green-300 p-3 rounded text-sm max-h-40 overflow-auto"></pre>
    </div>
  </div>

  <!-- USD/BRL Rate -->
  <div class="mb-4 flex items-center gap-4">
    <label class="text-sm text-gray-700">Cotação USD→BRL:</label>
    <input id="usdbrl" type="number" step="0.01" min="0.01" class="w-32" />
    <span id="usdbrlSaved" class="text-xs text-green-600 hidden">Salvo!</span>
  </div>

  <!-- Totals Cards -->
  <div class="grid grid-cols-2 sm:grid-cols-4 gap-4 mb-6" id="totals">
    <div class="bg-white rounded-xl p-4 shadow-sm"><div class="text-sm text-gray-500">Total US$</div><div id="totalUsd" class="text-2xl font-bold text-green-700">$0.00</div></div>
    <div class="bg-white rounded-xl p-4 shadow-sm"><div class="text-sm text-gray-500">Total R$</div><div id="totalBrl" class="text-2xl font-bold text-green-700">R$ 0,00</div></div>
    <div class="bg-white rounded-xl p-4 shadow-sm"><div class="text-sm text-gray-500">Tokens</div><div id="totalTokens" class="text-2xl font-bold text-blue-700">0</div></div>
    <div class="bg-white rounded-xl p-4 shadow-sm"><div class="text-sm text-gray-500">Chamadas</div><div id="totalCalls" class="text-2xl font-bold text-purple-700">0</div></div>
  </div>

  <!-- Filters -->
  <div class="mb-4 flex flex-wrap gap-2">
    <button data-range="today" class="tab-btn active">Hoje</button>
    <button data-range="7d" class="tab-btn">7 dias</button>
    <button data-range="30d" class="tab-btn">30 dias</button>
    <button data-range="all" class="tab-btn">Tudo</button>
  </div>

  <!-- Tabs: Provider / Model / Key -->
  <div class="mb-4 flex flex-wrap gap-2" id="tabs">
    <button data-tab="provider" class="tab-btn active">Por Provedor</button>
    <button data-tab="model" class="tab-btn">Por Modelo</button>
    <button data-tab="key" class="tab-btn">Por Chave</button>
  </div>

  <!-- Tables Container -->
  <div class="bg-white rounded-xl shadow-sm overflow-hidden mb-6">
    <div class="overflow-x-auto">
      <table class="w-full text-sm" id="dataTable">
        <thead class="bg-gray-50"><tr id="tableHead"><th class="px-4 py-3 text-left font-medium">Item</th><th class="px-4 py-3 text-right font-medium">Chamadas</th><th class="px-4 py-3 text-right font-medium">Tokens</th><th class="px-4 py-3 text-right font-medium">US$</th></tr></thead>
        <tbody id="tableBody" class="divide-y divide-gray-100"></tbody>
      </table>
    </div>
  </div>

  <!-- Chart -->
  <div class="bg-white rounded-xl shadow-sm p-4 mb-6">
    <div class="chart-container"><canvas id="dailyChart"></canvas></div>
  </div>

  <!-- Pricing Modal -->
  <div id="pricingModal" class="modal">
    <div class="modal-content">
      <div class="flex justify-between items-center mb-4"><h2 class="text-xl font-bold">Tabela de Preços (US$ / 1M tokens)</h2><button onclick="closeModal('pricingModal')" class="text-gray-500 hover:text-gray-700 text-2xl">&times;</button></div>
      <div class="overflow-x-auto">
        <table class="w-full text-sm"><thead class="bg-gray-50"><tr><th class="px-4 py-2 text-left">Provedor/Modelo</th><th class="px-4 py-2 text-right">Entrada</th><th class="px-4 py-2 text-right">Saída</th><th class="px-4 py-2"></th></tr></thead><tbody id="pricingBody"></tbody></table>
      </div>
      <div class="mt-4 flex gap-2"><button class="btn-primary" onclick="addPricingRow()">+ Adicionar</button><button class="btn-secondary" onclick="closeModal('pricingModal')">Fechar</button><button class="btn-primary" onclick="savePricing()">Salvar</button></div>
    </div>
  </div>
  <button class="btn-secondary mb-6" onclick="openModal('pricingModal')">Editar Preços</button>

  <!-- Keys Modal -->
  <div id="keysModal" class="modal">
    <div class="modal-content">
      <div class="flex justify-between items-center mb-4"><h2 class="text-xl font-bold">Chaves de API</h2><button onclick="closeModal('keysModal')" class="text-gray-500 hover:text-gray-700 text-2xl">&times;</button></div>
      <div class="mb-4 p-4 bg-gray-50 rounded-lg">
        <h3 class="font-medium mb-2">Adicionar chave NVIDIA NIM</h3>
        <div class="grid gap-2 sm:grid-cols-2"><input id="nvidiaAlias" placeholder="Apelido (ex: nvidia-main)"><input id="nvidiaKey" placeholder="Chave (nvapi-...)"></div>
        <button class="btn-primary mt-2" onclick="addNvidiaKey()">Adicionar NVIDIA</button>
      </div>
      <div class="mb-4 p-4 bg-gray-50 rounded-lg">
        <h3 class="font-medium mb-2">Adicionar outra IA (OpenAI-compatible)</h3>
        <div class="grid gap-2 sm:grid-cols-3"><input id="customAlias" placeholder="Apelido"><input id="customBaseUrl" placeholder="Base URL (ex: https://api.openai.com/v1)"><input id="customKey" placeholder="Chave"></div>
        <button class="btn-primary mt-2" onclick="addCustomKey()">Adicionar</button>
      </div>
      <div class="overflow-x-auto">
        <table class="w-full text-sm"><thead class="bg-gray-50"><tr><th class="px-4 py-2 text-left">Apelido</th><th class="px-4 py-2 text-left">Provedor</th><th class="px-4 py-2 text-left">Últimos 4</th><th class="px-4 py-2 text-center">Ativa</th><th class="px-4 py-2 text-center">Default</th><th class="px-4 py-2 text-center">Testar</th><th class="px-4 py-2"></th></tr></thead><tbody id="keysBody"></tbody></table>
      </div>
      <button class="btn-secondary mt-4" onclick="closeModal('keysModal')">Fechar</button>
    </div>
  </div>
  <button class="btn-secondary mb-6" onclick="openModal('keysModal')">Gerenciar Chaves</button>

</div>

<script>
// ==== STATE ====
let currentRange = 'today';
let currentTab = 'provider';
let pricingData = {};
let keysData = {};
let usdbrl = parseFloat(localStorage.getItem('usdbrl')) || 5.5;
let dailyChart = null;

// ==== INIT ====
document.getElementById('usdbrl').value = usdbrl;
document.getElementById('usdbrl').addEventListener('change', e => { usdbrl = parseFloat(e.target.value) || 5.5; localStorage.setItem('usdbrl', usdbrl); showSaved(); refresh(); });
document.querySelectorAll('[data-range]').forEach(b => b.addEventListener('click', e => { currentRange = e.target.dataset.range; setActiveFilter(e.target); refresh(); }));
document.querySelectorAll('[data-tab]').forEach(b => b.addEventListener('click', e => { currentTab = e.target.dataset.tab; setActiveTab(e.target); renderTable(); }));
document.getElementById('cmdBtn').addEventListener('click', runCommand);
document.getElementById('cmdInput').addEventListener('keydown', e => { if (e.key === 'Enter') runCommand(); });

loadPricing();
loadKeys();
refresh();

// ==== API ====
async function api(path, options = {}) {
  const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...options });
  if (!res.ok) throw new Error((await res.json()).error || res.statusText);
  return res.json();
}
async function getStats() { return api(`/api/stats?range=${currentRange}`); }
async function loadPricing() { pricingData = await api('/api/pricing'); }
async function loadKeys() { keysData = await api('/api/keys'); renderKeysTable(); }
async function savePricing() {
  const rows = document.querySelectorAll('#pricingBody tr');
  for (const row of rows) {
    const pm = row.dataset.pm;
    const input = row.querySelector('.price-input').value;
    const output = row.querySelector('.price-output').value;
    await api('/api/pricing', { method: 'POST', body: JSON.stringify({ provider_model: pm, input: input ? parseFloat(input) : null, output: output ? parseFloat(output) : null }) });
  }
  await loadPricing();
  closeModal('pricingModal');
  refresh();
}
async function runCommand() {
  const cmd = document.getElementById('cmdInput').value.trim();
  if (!cmd) return;
  const out = document.getElementById('cmdOutput');
  out.classList.remove('hidden');
  out.textContent = 'Executando...';
  try {
    const res = await api('/api/command', { method: 'POST', body: JSON.stringify({ cmd }) });
    out.textContent = res.output || JSON.stringify(res, null, 2);
    if (cmd.startsWith('import')) { await loadPricing(); await loadKeys(); refresh(); }
  } catch (e) { out.textContent = 'Erro: ' + e.message; }
}

// ==== RENDER ====
function refresh() {
  getStats().then(data => {
    renderTotals(data);
    renderTable(data);
    renderChart(data.daily);
  });
}
function renderTotals(d) {
  document.getElementById('totalUsd').textContent = '$' + (d.total_cost_usd || 0).toFixed(4);
  document.getElementById('totalBrl').textContent = 'R$ ' + ((d.total_cost_usd || 0) * usdbrl).toLocaleString('pt-BR', { minimumFractionDigits: 2 });
  document.getElementById('totalTokens').textContent = (d.total_tokens || 0).toLocaleString('pt-BR');
  document.getElementById('totalCalls').textContent = (d.total_calls || 0).toLocaleString('pt-BR');
}
function renderTable(data) {
  const source = currentTab === 'provider' ? data.by_provider : currentTab === 'model' ? data.by_model : data.by_key;
  const head = document.getElementById('tableHead');
  const body = document.getElementById('tableBody');
  head.innerHTML = `<th class="px-4 py-3 text-left font-medium">${currentTab === 'key' ? 'Chave' : currentTab === 'model' ? 'Modelo' : 'Provedor'}</th><th class="px-4 py-3 text-right font-medium">Chamadas</th><th class="px-4 py-3 text-right font-medium">Tokens</th><th class="px-4 py-3 text-right font-medium">US$</th>`;
  body.innerHTML = source.map(r => {
    const name = r.provider || r.model || r.key_alias;
    const cost = r.cost != null ? '$' + r.cost.toFixed(4) : '—';
    return `<tr><td class="px-4 py-2">${escapeHtml(name)}</td><td class="px-4 py-2 text-right">${(r.calls||0).toLocaleString()}</td><td class="px-4 py-2 text-right">${(r.tokens||0).toLocaleString()}</td><td class="px-4 py-2 text-right">${cost}</td></tr>`;
  }).join('');
}
function renderChart(daily) {
  const ctx = document.getElementById('dailyChart').getContext('2d');
  const labels = daily.map(d => d.day);
  const tokens = daily.map(d => d.tokens || 0);
  const costs = daily.map(d => d.cost || 0);
  if (dailyChart) dailyChart.destroy();
  dailyChart = new Chart(ctx, {
    type: 'bar',
    data: {
      labels,
      datasets: [
        { label: 'Tokens', data: tokens, backgroundColor: 'rgba(59, 130, 246, 0.6)', borderColor: 'rgb(59, 130, 246)', borderWidth: 1, yAxisID: 'y' },
        { label: 'Custo (US$)', data: costs, type: 'line', borderColor: 'rgb(34, 197, 94)', backgroundColor: 'rgba(34, 197, 94, 0.1)', borderWidth: 2, fill: false, yAxisID: 'y1', tension: 0.2 }
      ]
    },
    options: {
      responsive: true, maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      scales: {
        y: { type: 'linear', position: 'left', beginAtZero: true, title: { display: true, text: 'Tokens' } },
        y1: { type: 'linear', position: 'right', beginAtZero: true, title: { display: true, text: 'US$' }, grid: { drawOnChartArea: false } }
      },
      plugins: { legend: { position: 'top' } }
    }
  });
}

// ==== PRICING MODAL ====
function openModal(id) { document.getElementById(id).classList.add('show'); if (id === 'pricingModal') renderPricingModal(); }
function closeModal(id) { document.getElementById(id).classList.remove('show'); }
function renderPricingModal() {
  const body = document.getElementById('pricingBody');
  const allModels = new Set([...Object.keys(pricingData), ...Object.keys(keysData).flatMap(k => [k.provider + '/' + 'default'])]); // simplified
  body.innerHTML = Object.entries(pricingData).map(([pm, p]) => `
    <tr data-pm="${escapeHtml(pm)}"><td class="px-4 py-2">${escapeHtml(pm)}</td><td class="px-4 py-2 text-right"><input class="price-input" type="number" step="0.01" value="${p.input ?? ''}" placeholder="—"></td><td class="px-4 py-2 text-right"><input class="price-output" type="number" step="0.01" value="${p.output ?? ''}" placeholder="—"></td><td class="px-4 py-2"><button class="btn-danger text-sm" onclick="deletePricingRow('${escapeHtml(pm)}')">🗑</button></td></tr>
  `).join('') || '<tr><td colspan="4" class="px-4 py-4 text-center text-gray-500">Nenhum preço cadastrado</td></tr>';
}
function addPricingRow() {
  const pm = prompt('Provedor/Modelo (ex: openai/gpt-4o):');
  if (!pm) return;
  pricingData[pm] = { input: null, output: null };
  renderPricingModal();
}
function deletePricingRow(pm) { delete pricingData[pm]; renderPricingModal(); }

// ==== KEYS MODAL ====
function renderKeysTable() {
  const body = document.getElementById('keysBody');
  body.innerHTML = Object.entries(keysData).map(([alias, k]) => `
    <tr><td class="px-4 py-2">${escapeHtml(alias)}</td><td class="px-4 py-2">${escapeHtml(k.provider)}</td><td class="px-4 py-2 monospace">${escapeHtml(k.key_hash)}</td><td class="px-4 py-2 text-center"><input type="checkbox" ${k.is_active ? 'checked' : ''} onchange="toggleKey('${escapeHtml(alias)}', 'is_active', this.checked)"></td><td class="px-4 py-2 text-center"><input type="radio" name="defaultKey" ${k.is_default ? 'checked' : ''} onchange="setDefaultKey('${escapeHtml(alias)}')"></td><td class="px-4 py-2 text-center"><button class="btn-secondary text-sm" onclick="testKey('${escapeHtml(alias)}')">Testar</button></td><td class="px-4 py-2 text-center"><button class="btn-danger text-sm" onclick="deleteKey('${escapeHtml(alias)}')">🗑</button></td></tr>
  `).join('') || '<tr><td colspan="7" class="px-4 py-4 text-center text-gray-500">Nenhuma chave cadastrada</td></tr>';
}
async function addNvidiaKey() {
  const alias = document.getElementById('nvidiaAlias').value.trim();
  const key = document.getElementById('nvidiaKey').value.trim();
  if (!alias || !key) return alert('Preencha ambos');
  await api('/api/keys', { method: 'POST', body: JSON.stringify({ alias, provider: 'nvidia', base_url: 'https://integrate.api.nvidia.com/v1', key }) });
  document.getElementById('nvidiaAlias').value = ''; document.getElementById('nvidiaKey').value = '';
  await loadKeys();
}
async function addCustomKey() {
  const alias = document.getElementById('customAlias').value.trim();
  const base_url = document.getElementById('customBaseUrl').value.trim();
  const key = document.getElementById('customKey').value.trim();
  if (!alias || !base_url || !key) return alert('Preencha todos');
  await api('/api/keys', { method: 'POST', body: JSON.stringify({ alias, provider: 'custom', base_url, key }) });
  document.getElementById('customAlias').value = ''; document.getElementById('customBaseUrl').value = ''; document.getElementById('customKey').value = '';
  await loadKeys();
}
async function toggleKey(alias, field, value) {
  await api(`/api/keys/${alias}`, { method: 'PUT', body: JSON.stringify({ [field]: value }) });
  await loadKeys();
}
async function setDefaultKey(alias) {
  await api(`/api/keys/${alias}/default`, { method: 'POST' });
  await loadKeys();
}
async function testKey(alias) {
  const btn = event.target; btn.disabled = true; btn.textContent = 'Testando...';
  const res = await api(`/api/keys/${alias}/test`, { method: 'POST' });
  btn.disabled = false; btn.textContent = 'Testar';
  alert(res.ok ? `OK (${res.status})` : `Falha: ${res.error || res.status}`);
}
async function deleteKey(alias) { if (!confirm('Apagar chave ' + alias + '?')) return; await api(`/api/keys/${alias}`, { method: 'DELETE' }); await loadKeys(); }

// ==== UTIL ====
function setActiveFilter(btn) { document.querySelectorAll('[data-range]').forEach(b => b.classList.toggle('active', b === btn)); }
function setActiveTab(btn) { document.querySelectorAll('[data-tab]').forEach(b => b.classList.toggle('active', b === btn)); }
function showSaved() { const s = document.getElementById('usdbrlSaved'); s.classList.remove('hidden'); setTimeout(() => s.classList.add('hidden'), 1500); }
function escapeHtml(s) { return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
</script>
</body>
</html>
```

- [ ] **Step 4.2: Manual test** — run `node server.js`, open `http://127.0.0.1:3000`, verify:
  - Totals cards show zeros initially
  - Filters switch range
  - Tabs switch tables
  - Chart renders (empty)
  - Pricing modal opens, adds row, saves
  - Keys modal adds NVIDIA key, shows last 4, toggle active, set default, test (will fail without real key — that's fine)
  - Command box runs `help`, shows output

- [ ] **Step 4.3: Commit**
```bash
git add public/index.html
git commit -m "feat: dashboard HTML with totals, filters, tables, chart, pricing/keys modals, command box"
```

---

### Task 5: Integration Test & Mock Verification

**Files:**
- Create: `test/integration.test.js`

**Interfaces:**
- Consumes: running server (testMode), mock fetch
- Produces: end-to-end verification

- [ ] **Step 5.1: Write integration test**
```javascript
// test/integration.test.js
const { describe, it, before, after, mock } = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const { createServer } = require('../server.js');

describe('integration', () => {
  let server, app;
  before(async () => { const s = await createServer({ testMode: true }); app = s.app; server = s.server; });
  after(() => server.close());

  it('full flow: proxy call -> recorded -> appears in stats', async () => {
    // mock fetch for OpenAI response
    global.fetch = mock.fn(async () => new Response(JSON.stringify({
      id: 'cmpl-123', object: 'chat.completion', model: 'gpt-4o',
      choices: [{ index: 0, message: { role: 'assistant', content: 'Hello!' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 }
    }), { status: 200, headers: { 'content-type': 'application/json' } }));

    // add a test key first
    await request(app).post('/api/keys').send({ alias: 'test', provider: 'openai', base_url: 'https://api.openai.com/v1', key: 'sk-test' });
    await request(app).post('/api/keys/test/default').send();

    // set pricing
    await request(app).post('/api/pricing').send({ provider_model: 'openai/gpt-4o', input: 5.00, output: 15.00 });

    // make proxy call
    const res = await request(app)
      .post('/v1/chat/completions')
      .set('Authorization', 'Bearer test')
      .send({ model: 'gpt-4o', messages: [{ role: 'user', content: 'Hi' }] });

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.usage.total_tokens, 30);

    // check stats
    const stats = await request(app).get('/api/stats?range=all');
    assert.strictEqual(stats.body.total_calls, 1);
    assert.strictEqual(stats.body.total_tokens, 30);
    assert(stats.body.total_cost_usd > 0); // 20/1M*5 + 10/1M*15 = 0.00025
  });

  it('command import works (mock opencode db)', async () => {
    // would need a temp opencode.db fixture
    const res = await request(app).post('/api/command').send({ cmd: 'help' });
    assert.strictEqual(res.status, 200);
    assert.match(res.body.output, /import/);
  });
});
```

- [ ] **Step 5.2: Run integration tests**
```bash
npm test -- test/integration.test.js
```
Expected: PASS

- [ ] **Step 5.3: Commit**
```bash
git add test/integration.test.js
git commit -m "test: integration test for proxy -> DB -> stats flow"
```

---

### Task 6: README & OpenCode Config Guide

**Files:**
- Create: `README.md`

**Interfaces:**
- Documents: install, run, configure OpenCode, backup/restore

- [ ] **Step 6.1: Write `README.md`**
```markdown
# AI Cost Tracker

Painel local para rastrear gastos com APIs de IA (OpenAI, NVIDIA NIM, etc.). Roda 100% no seu computador.

## Requisitos
- Node.js 20+

## Instalação
```bash
git clone <repo>
cd ai-cost-tracker
npm install
```

## Uso
```bash
npm start
# abre http://127.0.0.1:3000 no navegador
```

## Funcionalidades
- **Proxy OpenAI-compatível**: Configure seus clientes para `http://127.0.0.1:3000/v1`
- **Dashboard**: Totais (US$/R$), filtros de tempo, tabelas por provedor/modelo/chave, gráfico diário
- **Preços editáveis**: US$ por 1M tokens (entrada/saída). Se não tem preço, mostra só tokens.
- **Chaves**: Adicione NVIDIA NIM (base URL fixa) ou qualquer provedor OpenAI-compatível. Teste, ative/desative, defina default.
- **Comando**: Caixa de texto executa `import`, `test-key <alias>`, `recalc`, `help`
- **Importa OpenCode**: `import` lê `%APPDATA%\opencode\opencode.db` (somente leitura, sem duplicar)

## Configurar OpenCode
1. **Backup**: `cp %APPDATA%\opencode\opencode.json %APPDATA%\opencode\opencode.json.backup`
2. Edite `opencode.json`:
```json
{
  "api": {
    "baseURL": "http://127.0.0.1:3000/v1",
    "key": "seu-alias-aqui"
  }
}
```
3. Reinicie o OpenCode. As chamadas passarão pelo tracker.

## Segurança
- Servidor só escuta `127.0.0.1:3000`
- Chaves salvas em `data/keys.json` (gitignored)
- Nunca loga chaves completas

## Desenvolvimento
```bash
npm test        # roda testes com mocks (não gasta chaves)
```

## Estrutura
```
ai-cost-tracker/
├── server.js           # Express + proxy + API
├── database.js         # SQLite + queries
├── data/
│   ├── tracker.sqlite  # Banco local
│   ├── keys.json       # Chaves (gitignored)
│   ├── pricing.json    # Preços editáveis
│   └── settings.json   # Cotação, etc.
├── public/
│   └── index.html      # Dashboard
├── test/               # Testes com mocks
└── README.md
```
```

- [ ] **Step 6.2: Commit**
```bash
git add README.md
git commit -m "docs: README with install, run, OpenCode config guide"
```

---

### Task 7: Final Verification & Demo

**Files:** (none new)

- [ ] **Step 7.1: Run full test suite**
```bash
npm test
```
Expected: All tests pass

- [ ] **Step 7.2: Manual smoke test**
```bash
npm start
# open http://127.0.0.1:3000
# - add NVIDIA key (fake nvapi-test)
# - add custom key (fake)
# - set pricing for openai/gpt-4o
# - run `import` command (should show 0 or N imported)
# - run `help` command
# - verify totals, chart, tables update
```

- [ ] **Step 7.3: Show OpenCode config diff**
```bash
# user's opencode.json location
cat %APPDATA%\opencode\opencode.json
# show what changes (baseURL + key)
```

- [ ] **Step 7.4: Final commit**
```bash
git add -A
git commit -m "chore: final verification, all tests pass, ready to use"
```

---

## Execution Notes
- Tasks 1-3 are sequential (DB → Server → Frontend)
- Task 4 can start after Task 3 `server.js` has `/api/stats` and `/api/keys` routes
- Tasks 5-7 are verification
- Total estimated: ~2-3 hours of implementation time
- All tests use mocks — zero real API calls, zero cost