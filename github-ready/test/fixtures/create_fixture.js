const sqlite3 = require('sqlite3').verbose();
const fs = require('fs');
const path = require('path');

const dbPath = path.join(__dirname, 'opencode.db');
if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);

const db = new sqlite3.Database(dbPath);

db.serialize(() => {
  db.run(`CREATE TABLE usage (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    timestamp INTEGER,
    provider TEXT,
    model TEXT,
    api_key TEXT,
    prompt_tokens INTEGER,
    completion_tokens INTEGER,
    total_tokens INTEGER,
    cost REAL,
    error TEXT,
    request TEXT,
    response TEXT
  )`);

  const stmt = db.prepare(`INSERT INTO usage (timestamp, provider, model, api_key, prompt_tokens, completion_tokens, total_tokens, cost, error, request, response) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  
  const now = Date.now();
  stmt.run(now - 100000, 'openai', 'gpt-4o', 'sk-test1', 100, 50, 150, 0.001, null, '{"model":"gpt-4o"}', '{"usage":{"prompt_tokens":100,"completion_tokens":50}}');
  stmt.run(now - 200000, 'nvidia', 'nemotron-3-ultra', 'nvapi-test2', 200, 100, 300, 0.002, null, '{"model":"nemotron-3-ultra"}', '{"usage":{"prompt_tokens":200,"completion_tokens":100}}');
  stmt.finalize();
});

db.close(() => {
  console.log('Fixture created at', dbPath);
});