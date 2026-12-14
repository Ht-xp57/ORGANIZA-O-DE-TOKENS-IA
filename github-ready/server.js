const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const TrackerDB = require('./database.js');

async function createServer({ testMode = false, port = 3000 } = {}) {
  const app = express();
  const db = new TrackerDB(testMode ? ':memory:' : 'data/tracker.sqlite');
  await db.init();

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

  const corsOrigin = testMode ? '*' : 'http://127.0.0.1:3000';
  app.use(cors({ origin: corsOrigin }));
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
      });

      if (!response.ok) {
        const errText = await response.text();
        await db.recordCall({ ts: start, provider: key.provider, model: req.body.model, key_alias: key.alias, input_tokens: null, output_tokens: null, total_tokens: null, cost_usd: null, error: `HTTP ${response.status}: ${errText}`, raw_request: JSON.stringify(req.body).slice(0,5000), raw_response: errText.slice(0,5000) });
        return res.status(response.status).send(errText);
      }

      if (isStream) {
        // streaming: pipe and accumulate usage
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let usage = null;
        let buffer = '';

        const stream = new ReadableStream({
          async pull(controller) {
            const { done, value } = await reader.read();
            if (done) { controller.close(); return; }
            controller.enqueue(value);
            // parse SSE for usage
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() || '';
            for (const line of lines) {
              if (line.startsWith('data: ') && line !== 'data: [DONE]') {
                try { const data = JSON.parse(line.slice(6)); if (data.usage) usage = data.usage; } catch {}
              }
            }
          },
          async cancel() {
            reader.cancel();
            // after stream ends, record call
            let cost_usd = null;
            if (usage) {
              const pricing = await db.getPricing(`${key.provider}/${req.body.model}`);
              if (pricing && pricing.input_usd_per_1m && pricing.output_usd_per_1m) {
                cost_usd = (usage.prompt_tokens / 1e6) * pricing.input_usd_per_1m + (usage.completion_tokens / 1e6) * pricing.output_usd_per_1m;
              }
            }
            await db.recordCall({
              ts: start, provider: key.provider, model: req.body.model, key_alias: key.alias,
              input_tokens: usage?.prompt_tokens, output_tokens: usage?.completion_tokens,
              total_tokens: usage?.total_tokens, cost_usd, error: null,
              raw_request: JSON.stringify(req.body).slice(0,5000),
              raw_response: '[streaming response]'
            });
          }
        });
        return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
      } else {
        const data = await response.json();
        const usage = data.usage;
        let cost_usd = null;
        if (usage) {
          const pricing = await db.getPricing(`${key.provider}/${req.body.model}`);
          if (pricing && pricing.input_usd_per_1m && pricing.output_usd_per_1m) {
            cost_usd = (usage.prompt_tokens / 1e6) * pricing.input_usd_per_1m + (usage.completion_tokens / 1e6) * pricing.output_usd_per_1m;
          }
        }
        await db.recordCall({
          ts: start, provider: key.provider, model: req.body.model, key_alias: key.alias,
          input_tokens: usage?.prompt_tokens, output_tokens: usage?.completion_tokens,
          total_tokens: usage?.total_tokens, cost_usd, error: null,
          raw_request: JSON.stringify(req.body).slice(0,5000),
          raw_response: JSON.stringify(data).slice(0,5000)
        });
        return res.json(data);
      }
    } catch (e) {
      await db.recordCall({ ts: start, provider: key.provider, model: req.body.model, key_alias: key.alias, input_tokens: null, output_tokens: null, total_tokens: null, cost_usd: null, error: e.message, raw_request: JSON.stringify(req.body).slice(0,5000), raw_response: null });
      return res.status(500).json({ error: e.message });
    }
  });

  // --- API Routes ---
  app.get('/api/stats', async (req, res) => {
    const { range } = req.query; // 'today' | '7d' | '30d' | 'all'
    const now = Date.now();
    let since = 0;
    if (range === 'today') since = new Date().setHours(0,0,0,0);
    else if (range === '7d') since = now - 7*24*60*60*1000;
    else if (range === '30d') since = now - 30*24*60*60*1000;
    const filter = since ? { since } : {};
    const stats = await db.getAggregations(filter);
    res.json(stats);
  });

  app.get('/api/keys', (req, res) => res.json(keys.keys));
  app.post('/api/keys', async (req, res) => {
    const { alias, provider, base_url, key } = req.body;
    if (!alias || !provider || !base_url || !key) return res.status(400).json({ error: 'Missing fields' });
    const key_hash = key.slice(-4);
    keys.keys[alias] = { alias, provider, base_url, key_hash, key_encrypted: key, is_active: true, is_default: false, created_at: Date.now() };
    saveKeys();
    await db.upsertKey(keys.keys[alias]);
    res.json({ ok: true });
  });
  app.put('/api/keys/:alias', async (req, res) => {
    const { alias } = req.params;
    const k = keys.keys[alias];
    if (!k) return res.status(404).json({ error: 'Not found' });
    Object.assign(k, req.body);
    saveKeys();
    await db.upsertKey(k);
    res.json({ ok: true });
  });
  app.delete('/api/keys/:alias', async (req, res) => {
    delete keys.keys[req.params.alias];
    saveKeys();
    await db.deleteKey(req.params.alias);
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
  app.post('/api/keys/:alias/default', async (req, res) => {
    keys.defaultKey = req.params.alias;
    saveKeys();
    await db.setDefaultKey(req.params.alias);
    res.json({ ok: true });
  });

  app.get('/api/pricing', async (req, res) => res.json(await db.getAllPricing()));
  app.post('/api/pricing', async (req, res) => {
    const { provider_model, input, output } = req.body;
    if (!provider_model) return res.status(400).json({ error: 'provider_model required' });
    await db.upsertPricing(provider_model, input, output);
    res.json({ ok: true });
  });

  app.post('/api/command', async (req, res) => {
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
          const n = await db.importOpencode(opencodePath);
          output = `Imported ${n} new calls from ${opencodePath}`;
          break;
        }
        case 'test-key': {
          const alias = args[0];
          const k = keys.keys[alias];
          if (!k) throw new Error('Key not found: ' + alias);
          output = `Testing ${alias}... (async, check logs)`;
          fetch(k.base_url.replace(/\/$/, '') + '/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${k.key_encrypted}` }, body: JSON.stringify({ model: 'gpt-3.5-turbo', messages: [{ role: 'user', content: 'test' }], max_tokens: 5 }) })
            .then(r => console.log(`[test-key ${alias}]`, r.status))
            .catch(e => console.error(`[test-key ${alias}]`, e));
          break;
        }
        case 'recalc': {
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

  const server = app.listen(port, '127.0.0.1', () => {
    if (!testMode) console.log(`AI Cost Tracker running at http://127.0.0.1:${port}`);
  });

  const close = () => new Promise((resolve) => {
    server.close(() => {
      db.close().then(resolve);
    });
  });

  return { app, server, db, close };
}

if (require.main === module) createServer();

module.exports = { createServer };