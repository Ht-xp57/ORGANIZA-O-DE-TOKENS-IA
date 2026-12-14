const { describe, it, before, after, mock } = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const { createServer } = require('../server.js');

function getRandomPort() {
  return Math.floor(Math.random() * 10000) + 40000;
}

describe('proxy server', () => {
  let app, server;
  const testPort = getRandomPort();
  before(async () => {
    const { app: a, server: s } = await createServer({ testMode: true, port: testPort });
    app = a; server = s;
  });
  after(async () => await server.close());

  it('proxies chat/completions and records call', async () => {
    // mock fetch to return fake OpenAI response with usage
    global.fetch = mock.fn(async () => new Response(JSON.stringify({
      id: 'test', object: 'chat.completion', model: 'gpt-4o',
      choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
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
    assert.strictEqual(res.body.usage.total_tokens, 15);
  });

  it('rejects unknown command in /api/command', async () => {
    const res = await request(app).post('/api/command').send({ cmd: 'rm -rf /' });
    assert.strictEqual(res.status, 400);
    assert.match(res.body.error, /unknown command/i);
  });

  it('records error when upstream fails', async () => {
    global.fetch = mock.fn(async () => new Response('Internal Server Error', { status: 500 }));

    await request(app).post('/api/keys').send({ alias: 'test3', provider: 'openai', base_url: 'https://api.openai.com/v1', key: 'sk-test3' });
    await request(app).post('/api/keys/test3/default').send();

    const res = await request(app)
      .post('/v1/chat/completions')
      .set('Authorization', 'Bearer test3')
      .send({ model: 'gpt-4o', messages: [{ role: 'user', content: 'Hi' }] });

    assert.strictEqual(res.status, 500);
  });
});