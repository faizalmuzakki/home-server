import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import express from 'express';
import promptRoutes, { buildArgs, imageInput, isValidImage, resultEvent, resetQuotaCooldown, getQuotaCooldownUntil, claudeTimeoutMs } from '../src/routes/prompt.js';

const image = { media_type: 'image/jpeg', data: '/9j/AAAA' };

const app = express();
app.use(express.json({ limit: '15mb' }));
app.use('/api/prompt', promptRoutes);
const server = app.listen(0);
after(() => server.close());

const post = (body) => fetch(`http://127.0.0.1:${server.address().port}/api/prompt`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

// A stand-in for the CLI: reports what it got on stdin and in argv.
async function withFakeClaude(script, chain, fn) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'fake-claude-'));
  const bin = path.join(dir, 'claude');
  await fsp.writeFile(bin, `#!/usr/bin/env node\n${script}`);
  await fsp.chmod(bin, 0o755);
  const saved = { CLAUDE_BIN: process.env.CLAUDE_BIN, ENGINE_CHAIN: process.env.ENGINE_CHAIN };
  Object.assign(process.env, { CLAUDE_BIN: bin, ENGINE_CHAIN: chain });
  resetQuotaCooldown();
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    resetQuotaCooldown();
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

const ECHO = `
let input = '';
process.stdin.on('data', (d) => { input += d; }).on('end', () => {
  console.log(JSON.stringify({ type: 'system' }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', result: JSON.stringify({ input: input && JSON.parse(input), args: process.argv.slice(2) }) }));
});`;

test('a prompt with a picture goes in over stdin and gets no tools', () => {
  const args = buildArgs({ prompt: 'read this', image, maxTurns: 1 });
  assert.equal(args[args.indexOf('--input-format') + 1], 'stream-json');
  assert.equal(args[args.indexOf('--output-format') + 1], 'stream-json');
  assert.ok(args.includes('--verbose'));
  assert.equal(args[args.indexOf('--tools') + 1], '');
  assert.equal(args.includes('--allowedTools'), false);
  assert.equal(args.includes('read this'), false);
});

test('isValidImage accepts only base64 of a known picture type', () => {
  assert.equal(isValidImage(image), true);
  for (const bad of [null, 'x', {}, { ...image, media_type: 'text/html' }, { ...image, data: '' }, { ...image, data: 'a b' }, { ...image, data: 5 }]) {
    assert.equal(isValidImage(bad), false);
  }
});

test('imageInput is one line; resultEvent takes the last result', () => {
  assert.equal(imageInput({ prompt: 'a\nb', image }).trimEnd().includes('\n'), false);
  assert.equal(resultEvent('{"type":"system"}\nnoise\n{"type":"result","result":"ok"}\n').result, 'ok');
  assert.equal(resultEvent('noise'), null);
});

test('POST hands the picture and the prompt to the CLI and returns its answer', async () => {
  await withFakeClaude(ECHO, 'cl', async () => {
    const res = await post({ prompt: 'read this', image, maxTurns: 1 });
    assert.equal(res.status, 200);
    const seen = JSON.parse((await res.json()).result.result);
    assert.deepEqual(seen.input.message.content, [
      { type: 'image', source: { type: 'base64', ...image } },
      { type: 'text', text: 'read this' },
    ]);
  });
});

test('a picture still moves on to the second login on a quota error', async () => {
  const script = `
if (!process.env.CLAUDE_CONFIG_DIR) {
  console.log(JSON.stringify({ type: 'result', is_error: true, api_error_status: 429, result: "You've hit your limit" }));
  process.exit(1);
}${ECHO}`;
  await withFakeClaude(script, 'cl,cls', async () => {
    const res = await post({ prompt: 'read this', image });
    assert.equal(res.status, 200);
    assert.match((await res.json()).result.result, /read this/);
    assert.ok(getQuotaCooldownUntil('cl') > Date.now());
  });
});

test('an engine that cannot see pictures is skipped, never asked', async () => {
  await withFakeClaude(ECHO, 'agy', async () => {
    const res = await post({ prompt: 'read this', image });
    assert.equal(res.status, 500);
    assert.match((await res.json()).error, /no_image_support/);
  });
});

test('a bad picture is refused', async () => {
  const res = await post({ prompt: 'read this', image: { media_type: 'text/html', data: 'AAAA' } });
  assert.equal(res.status, 400);
});

test('no result line is a failure, not an answer', async () => {
  await withFakeClaude(`console.log(JSON.stringify({ type: 'system' }));`, 'cl', async () => {
    const res = await post({ prompt: 'read this', image });
    assert.equal(res.status, 500);
    assert.match((await res.json()).error, /no result event/);
  });
});

test('a CLI that exits without reading a large picture reports its own error', async () => {
  await withFakeClaude(`console.error('boom'); process.exit(1);`, 'cl', async () => {
    const res = await post({ prompt: 'read this', image: { ...image, data: 'A'.repeat(4_000_000) } });
    assert.equal(res.status, 500);
    assert.match((await res.json()).error, /boom/);
  });
});

test('a CLI that hangs on a picture is stopped', { timeout: 10_000 }, async () => {
  const saved = process.env.CLAUDE_TIMEOUT_MS;
  process.env.CLAUDE_TIMEOUT_MS = '500';
  try {
    await withFakeClaude('setInterval(() => {}, 1000);', 'cl', async () => {
      const res = await post({ prompt: 'read this', image });
      assert.equal(res.status, 500);
      assert.match((await res.json()).error, /timed out/);
    });
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_TIMEOUT_MS;
    else process.env.CLAUDE_TIMEOUT_MS = saved;
  }
});

test('streaming refuses a picture instead of ignoring it', async () => {
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/prompt/stream`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: 'read this', image }),
  });
  assert.equal(res.status, 400);
});

test('an API error in the result line is a failure, even when the CLI exits 0', async () => {
  const script = `console.log(JSON.stringify({ type: 'result', is_error: true, result: 'API Error: 400 {"type":"error"}' }));`;
  await withFakeClaude(script, 'cl', async () => {
    const res = await post({ prompt: 'read this', image });
    assert.equal(res.status, 500);
    assert.match((await res.json()).error, /API Error: 400/);
  });
});

test('a picture gets 60 s per login, text keeps its 10 minutes', () => {
  assert.equal(claudeTimeoutMs(image), 60_000);
  assert.equal(claudeTimeoutMs(), 600_000);
});

test('a result line without an answer moves on to the second login', async () => {
  const script = `
if (!process.env.CLAUDE_CONFIG_DIR) {
  console.log(JSON.stringify({ type: 'result', subtype: 'error_max_turns' }));
  process.exit(0);
}${ECHO}`;
  await withFakeClaude(script, 'cl,cls', async () => {
    const res = await post({ prompt: 'read this', image });
    assert.equal(res.status, 200);
    assert.match((await res.json()).result.result, /read this/);
  });
});
