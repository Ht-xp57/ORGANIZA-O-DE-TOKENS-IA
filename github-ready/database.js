const sqlite3 = require('sqlite3').verbose();
const fs = require('fs');
const path = require('path');

class TrackerDB {
  constructor(dbPath = 'data/tracker.sqlite') {
    this.dbPath = dbPath;
    this.db = new sqlite3.Database(dbPath);
  }

  init() {
    return new Promise((resolve, reject) => {
      this.db.serialize(() => {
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
        `, (err) => {
          if (err) return reject(err);
          this._loadPricingFromJSON().then(resolve).catch(reject);
        });
      });
    });
  }

  _loadPricingFromJSON() {
    return new Promise((resolve, reject) => {
      const pricingPath = path.join(__dirname, 'data', 'pricing.json');
      if (fs.existsSync(pricingPath)) {
        const data = JSON.parse(fs.readFileSync(pricingPath, 'utf8'));
        const stmt = this.db.prepare('INSERT OR REPLACE INTO pricing (provider_model, input_usd_per_1m, output_usd_per_1m, updated_at) VALUES (?, ?, ?, ?)');
        const now = Date.now();
        for (const [pm, prices] of Object.entries(data)) {
          stmt.run(pm, prices.input ?? null, prices.output ?? null, now);
        }
        stmt.finalize();
      }
      resolve();
    });
  }

  recordCall(call) {
    return new Promise((resolve, reject) => {
      const stmt = this.db.prepare(`
        INSERT OR IGNORE INTO calls (ts, provider, model, key_alias, input_tokens, output_tokens, total_tokens, cost_usd, error, raw_request, raw_response)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      stmt.run(
        call.ts, call.provider, call.model, call.key_alias,
        call.input_tokens, call.output_tokens, call.total_tokens,
        call.cost_usd, call.error, call.raw_request, call.raw_response,
        function(err) {
          if (err) return reject(err);
          resolve(this.lastID);
        }
      );
      stmt.finalize();
    });
  }

  getCalls(filter = {}) {
    return new Promise((resolve, reject) => {
      let sql = 'SELECT * FROM calls WHERE 1=1';
      const params = [];
      if (filter.since) { sql += ' AND ts >= ?'; params.push(filter.since); }
      if (filter.until) { sql += ' AND ts <= ?'; params.push(filter.until); }
      if (filter.provider) { sql += ' AND provider = ?'; params.push(filter.provider); }
      if (filter.model) { sql += ' AND model = ?'; params.push(filter.model); }
      if (filter.key_alias) { sql += ' AND key_alias = ?'; params.push(filter.key_alias); }
      sql += ' ORDER BY ts DESC';
      if (filter.limit) { sql += ' LIMIT ?'; params.push(filter.limit); }
      this.db.all(sql, params, (err, rows) => {
        if (err) return reject(err);
        resolve(rows);
      });
    });
  }

  getAggregations(filter = {}) {
    return new Promise((resolve, reject) => {
      let where = 'WHERE 1=1';
      const params = [];
      if (filter.since) { where += ' AND ts >= ?'; params.push(filter.since); }
      if (filter.until) { where += ' AND ts <= ?'; params.push(filter.until); }

      const queries = [
        `SELECT COUNT(*) as total_calls, SUM(total_tokens) as total_tokens, SUM(cost_usd) as total_cost_usd FROM calls ${where}`,
        `SELECT provider, COUNT(*) as calls, SUM(total_tokens) as tokens, SUM(cost_usd) as cost FROM calls ${where} GROUP BY provider`,
        `SELECT model, COUNT(*) as calls, SUM(total_tokens) as tokens, SUM(cost_usd) as cost FROM calls ${where} GROUP BY model`,
        `SELECT key_alias, COUNT(*) as calls, SUM(total_tokens) as tokens, SUM(cost_usd) as cost FROM calls ${where} GROUP BY key_alias`,
        `SELECT date(ts/1000, 'unixepoch') as day, SUM(total_tokens) as tokens, SUM(cost_usd) as cost FROM calls ${where} GROUP BY day ORDER BY day`
      ];

      Promise.all(queries.map(q => new Promise((res, rej) => {
        this.db.all(q, params, (err, rows) => err ? rej(err) : res(rows));
      }))).then(([total, byProvider, byModel, byKey, daily]) => {
        resolve({
          total_calls: total[0]?.total_calls || 0,
          total_tokens: total[0]?.total_tokens || 0,
          total_cost_usd: total[0]?.total_cost_usd || 0,
          by_provider: byProvider,
          by_model: byModel,
          by_key: byKey,
          daily: daily
        });
      }).catch(reject);
    });
  }

  upsertKey(key) {
    return new Promise((resolve, reject) => {
      const stmt = this.db.prepare(`
        INSERT INTO api_keys (alias, provider, base_url, key_hash, key_encrypted, is_active, is_default, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(alias) DO UPDATE SET
          provider=excluded.provider, base_url=excluded.base_url, key_hash=excluded.key_hash,
          key_encrypted=excluded.key_encrypted, is_active=excluded.is_active, is_default=excluded.is_default
      `);
      stmt.run(
        key.alias, key.provider, key.base_url, key.key_hash,
        key.key_encrypted, key.is_active ? 1 : 0, key.is_default ? 1 : 0, key.created_at,
        (err) => err ? reject(err) : resolve()
      );
      stmt.finalize();
    });
  }

  getKeys() {
    return new Promise((resolve, reject) => {
      this.db.all('SELECT alias, provider, base_url, key_hash, is_active, is_default, created_at FROM api_keys ORDER BY created_at', (err, rows) => {
        if (err) return reject(err);
        resolve(rows);
      });
    });
  }

  setDefaultKey(alias) {
    return new Promise((resolve, reject) => {
      this.db.serialize(() => {
        this.db.run('UPDATE api_keys SET is_default = 0');
        this.db.run('UPDATE api_keys SET is_default = 1 WHERE alias = ?', [alias], (err) => {
          if (err) return reject(err);
          resolve();
        });
      });
    });
  }

  deleteKey(alias) {
    return new Promise((resolve, reject) => {
      this.db.run('DELETE FROM api_keys WHERE alias = ?', [alias], (err) => {
        if (err) return reject(err);
        resolve();
      });
    });
  }

  upsertPricing(providerModel, input, output) {
    return new Promise((resolve, reject) => {
      const stmt = this.db.prepare('INSERT OR REPLACE INTO pricing (provider_model, input_usd_per_1m, output_usd_per_1m, updated_at) VALUES (?, ?, ?, ?)');
      stmt.run(providerModel, input, output, Date.now(), (err) => {
        if (err) return reject(err);
        this._syncPricingToJSON().then(resolve).catch(reject);
      });
      stmt.finalize();
    });
  }

  getPricing(providerModel) {
    return new Promise((resolve, reject) => {
      this.db.get('SELECT input_usd_per_1m, output_usd_per_1m FROM pricing WHERE provider_model = ?', [providerModel], (err, row) => {
        if (err) return reject(err);
        resolve(row || null);
      });
    });
  }

  getAllPricing() {
    return new Promise((resolve, reject) => {
      this.db.all('SELECT provider_model, input_usd_per_1m, output_usd_per_1m FROM pricing', (err, rows) => {
        if (err) return reject(err);
        resolve(rows);
      });
    });
  }

  _syncPricingToJSON() {
    return new Promise((resolve, reject) => {
      this.db.all('SELECT provider_model, input_usd_per_1m, output_usd_per_1m FROM pricing', (err, rows) => {
        if (err) return reject(err);
        const obj = {};
        for (const r of rows) obj[r.provider_model] = { input: r.input_usd_per_1m, output: r.output_usd_per_1m };
        fs.writeFileSync(path.join(__dirname, 'data', 'pricing.json'), JSON.stringify(obj, null, 2));
        resolve();
      });
    });
  }

  importOpencode(opencodeDbPath) {
    return new Promise((resolve, reject) => {
      if (!fs.existsSync(opencodeDbPath)) return reject(new Error('opencode.db not found: ' + opencodeDbPath));
      
      const srcDb = new sqlite3.Database(opencodeDbPath, sqlite3.OPEN_READONLY);
      
      srcDb.all("SELECT name FROM sqlite_master WHERE type='table'", [], (err, tables) => {
        if (err) { srcDb.close(); return reject(err); }
        
        const tableNames = tables.map(t => t.name);
        const usageTable = tableNames.find(t => t.includes('usage') || t.includes('call')) || tableNames[0];
        
        if (!usageTable) { srcDb.close(); return resolve(0); }

        srcDb.all(`SELECT * FROM ${usageTable}`, [], (err, rows) => {
          srcDb.close();
          if (err) return reject(err);

          let imported = 0;
          const insert = this.db.prepare(`
            INSERT OR IGNORE INTO calls (ts, provider, model, key_alias, input_tokens, output_tokens, total_tokens, cost_usd, error, raw_request, raw_response)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `);

          const processRow = (r) => {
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
            
            return new Promise((res, rej) => {
              insert.run(ts, provider, model, key_alias, input_tokens, output_tokens, total_tokens, cost_usd, error, raw_request, raw_response, function(err) {
                if (err) return rej(err);
                if (this.changes > 0) imported++;
                res();
              });
            });
          };

          Promise.all(rows.map(processRow)).then(() => {
            insert.finalize();
            resolve(imported);
          }).catch(reject);
        });
      });
    });
  }

  close() {
    return new Promise((resolve) => {
      this.db.close(() => resolve());
    });
  }
}

module.exports = TrackerDB;