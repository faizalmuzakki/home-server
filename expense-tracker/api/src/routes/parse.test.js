import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

process.env.DB_PATH = ':memory:';
const { initDatabase } = await import('../db/init.js');
initDatabase();

// Both AI services are local stand-ins; no test here reaches the real ones.
let paid, subscription, calls;
const ai = express();
ai.use(express.json({ limit: '20mb' }));
ai.post('/v1/messages', (req, res) => { calls.push('paid'); res.status(paid.status).json(paid.body); });
ai.post('/api/prompt', (req, res) => { calls.push(req.body); res.status(subscription.status).json(subscription.body); });
const aiServer = ai.listen(0);
const aiUrl = `http://127.0.0.1:${aiServer.address().port}`;
Object.assign(process.env, { ANTHROPIC_BASE_URL: aiUrl, ANTHROPIC_API_KEY: 'test', CLAUDE_API_URL: aiUrl, CLAUDE_API_SECRET: 'test' });

const { default: parseRoutes } = await import('./parse.js');
const app = express();
app.use(express.json());
app.use('/api/parse', parseRoutes);
let server;
before(() => { server = app.listen(0); });
after(() => { server.close(); aiServer.close(); });

const LIMIT = 'You have reached your specified API usage limits.';
const receipt = JSON.stringify({ kind: 'expense', type: 'expense', amount: 38600, vendor: 'Toko' });
beforeEach(() => {
  calls = [];
  paid = { status: 200, body: { content: [{ type: 'text', text: receipt }], usage: { input_tokens: 10, output_tokens: 5 } } };
  subscription = { status: 200, body: { result: { result: receipt } } };
});

const parseImage = async () => {
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/parse/image`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ image: '/9j/AAAA' }),
  });
  return { status: res.status, body: await res.json() };
};

test('the API key answers: the subscription is not used', async () => {
  const { body } = await parseImage();
  assert.equal(body.amount, 38600);
  assert.deepEqual(body.usage, { input_tokens: 10, output_tokens: 5 });
  assert.deepEqual(calls, ['paid']);
});

test('usage limit on the API key: the subscription reads the same picture', async () => {
  paid = { status: 400, body: { type: 'error', error: { type: 'invalid_request_error', message: LIMIT } } };
  const { status, body } = await parseImage();
  assert.equal(status, 200);
  assert.equal(body.amount, 38600);
  assert.deepEqual(body.usage, { input_tokens: 0, output_tokens: 0 });
  assert.deepEqual(calls[1].image, { media_type: 'image/jpeg', data: '/9j/AAAA' });
  assert.match(calls[1].prompt, /First classify this image/);
});

test('both fail: the error names both reasons', async () => {
  paid = { status: 400, body: { type: 'error', error: { type: 'invalid_request_error', message: LIMIT } } };
  subscription = { status: 500, body: { error: 'All engines failed: cl (quota_limit)' } };
  const { status, body } = await parseImage();
  assert.equal(status, 500);
  assert.equal(body.error, `Could not read the image. API key: ${LIMIT}\nSubscription: All engines failed: cl (quota_limit)`);
});

test('an outage on the API key is not retried: the subscription is the second try', async () => {
  paid = { status: 529, body: { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } } };
  const { body } = await parseImage();
  assert.equal(body.amount, 38600);
  assert.equal(calls.length, 2);
});

test('an answer without usable data on the API key: the subscription gets its turn', async () => {
  for (const text of ['I cannot read this photo', '{"kind":"expense","items":["cut off']) {
    calls = [];
    paid = { status: 200, body: { content: [{ type: 'text', text }], usage: { input_tokens: 10, output_tokens: 5 } } };
    const { status, body } = await parseImage();
    assert.equal(status, 200);
    assert.equal(body.amount, 38600);
    assert.equal(calls.length, 2);
  }
});
