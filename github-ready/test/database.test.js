const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const TrackerDB = require('../database.js');

describe('database', () => {
  let db;
  before(async () => { db = new TrackerDB(':memory:'); await db.init(); });
  after(async () => await db.close());

  it('records a call and retrieves it', async () => {
    await db.recordCall({ ts: Date.now(), provider: 'openai', model: 'gpt-4o', key_alias: 'main', input_tokens: 10, output_tokens: 20, total_tokens: 30, cost_usd: 0.001, error: null });
    const calls = await db.getCalls({});
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].model, 'gpt-4o');
  });

  it('aggregates totals correctly', async () => {
    await db.recordCall({ ts: Date.now(), provider: 'openai', model: 'gpt-4o', key_alias: 'main', input_tokens: 100, output_tokens: 50, total_tokens: 150, cost_usd: 0.01, error: null });
    const agg = await db.getAggregations({});
    assert.strictEqual(agg.total_tokens, 180); // 30 + 150
    assert.strictEqual(agg.total_calls, 2);
  });

  it('imports opencode without duplicates', async () => {
    // mock opencode db with 2 rows
    const imported = await db.importOpencode('test/fixtures/opencode.db');
    assert.strictEqual(imported, 2);
    // run again
    const imported2 = await db.importOpencode('test/fixtures/opencode.db');
    assert.strictEqual(imported2, 0); // no duplicates
  });

  it('pricing fallback returns null cost', async () => {
    await db.upsertPricing('openai/gpt-4o', 5.00, 15.00);
    const price = await db.getPricing('openai/unknown-model');
    assert.strictEqual(price, null);
  });
});