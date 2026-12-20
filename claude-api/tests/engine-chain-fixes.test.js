import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import {
  runCmdEngine,
  engineEnv,
  buildArgs,
  buildCmdArgs,
  buildOpencodeArgs,
  buildDshArgs,
  createLineDecoder,
  streamFailureReason,
} from '../src/routes/prompt.js';

function restoreEnv(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

test('runCmdEngine kills the process group and rejects within 3s on timeout', { timeout: 5000 }, async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'engine-timeout-test-'));
  const bin = path.join(dir, 'fake-cmd');
  await fsp.writeFile(bin, '#!/bin/sh\nsleep 30 & sleep 30\n');
  await fsp.chmod(bin, 0o755);

  const prevBin = process.env.CMD_BIN;
  const prevTimeout = process.env.ENGINE_TIMEOUT_MS;
  process.env.CMD_BIN = bin;
  process.env.ENGINE_TIMEOUT_MS = '500';

  const startedAt = Date.now();
  try {
    await assert.rejects(
      runCmdEngine({ prompt: 'hi', sessionId: 'timeout-test', requestId: 'timeout-test' }),
      /timed out after 500ms/,
    );
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed < 3000, `took ${elapsed}ms, expected under 3000ms`);
  } finally {
    restoreEnv('CMD_BIN', prevBin);
    restoreEnv('ENGINE_TIMEOUT_MS', prevTimeout);
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('engineEnv is a least-privilege allowlist per engine', () => {
  const keys = [
    'API_SECRET', 'NODE_OPTIONS', 'DEEPSEEK_API_KEY', 'GEMINI_API_KEY',
    'ANTHROPIC_API_KEY', 'CLAUDE_CONFIG_DIR', 'CMD_ZDR', 'DO_NOT_TRACK',
  ];
  const saved = {};
  for (const key of keys) saved[key] = process.env[key];

  process.env.API_SECRET = 'server-secret';
  process.env.NODE_OPTIONS = '--max-old-space-size=1';
  process.env.DEEPSEEK_API_KEY = 'deepseek-key';
  process.env.GEMINI_API_KEY = 'gemini-key';
  process.env.ANTHROPIC_API_KEY = 'anthropic-key';
  process.env.CLAUDE_CONFIG_DIR = '/should-not-leak';

  try {
    const cl = engineEnv('cl');
    assert.equal(cl.CLAUDE_CONFIG_DIR, undefined);
    assert.equal(cl.API_SECRET, undefined);
    assert.equal(cl.NODE_OPTIONS, undefined);
    assert.equal(cl.DEEPSEEK_API_KEY, undefined);
    assert.equal(cl.ANTHROPIC_API_KEY, undefined);
    assert.equal(cl.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1');
    if (process.env.PATH) assert.equal(cl.PATH, process.env.PATH);

    const cls = engineEnv('cls');
    assert.equal(cls.CLAUDE_CONFIG_DIR, '/home/claude/.claude-sub');
    assert.equal(cls.API_SECRET, undefined);
    assert.equal(cls.DEEPSEEK_API_KEY, undefined);

    const agy = engineEnv('agy');
    assert.equal(agy.GEMINI_API_KEY, 'gemini-key');
    assert.equal(agy.API_SECRET, undefined);
    assert.equal(agy.DEEPSEEK_API_KEY, undefined);

    const cmd = engineEnv('cmd');
    assert.equal(cmd.CMD_ZDR, '1');
    assert.equal(cmd.DO_NOT_TRACK, '1');
    assert.equal(cmd.API_SECRET, undefined);
    assert.equal(cmd.NODE_OPTIONS, undefined);
    assert.equal(cmd.DEEPSEEK_API_KEY, undefined);

    const opencode = engineEnv('opencode');
    assert.equal(opencode.API_SECRET, undefined);
    assert.equal(opencode.NODE_OPTIONS, undefined);
    assert.equal(opencode.DEEPSEEK_API_KEY, undefined);

    const dsh = engineEnv('dsh');
    assert.equal(dsh.DSH_TELEMETRY_MODE, 'DISABLED');
    assert.equal(dsh.DSH_HOME, '/home/claude/.local/share/dsh-home');
    assert.equal(dsh.NARB_DISABLE_NATIVE_CACHE, '1');
    assert.equal(dsh.DEEPSEEK_API_KEY, 'deepseek-key');
    assert.equal(dsh.API_SECRET, undefined);
    assert.equal(dsh.NODE_OPTIONS, undefined);
  } finally {
    for (const key of keys) restoreEnv(key, saved[key]);
  }
});

test('argv builders keep a flag-like prompt out of option parsing', () => {
  const prompt = '--help';

  const claude = buildArgs({ prompt, model: 'sonnet', maxTurns: 2, outputFormat: 'json', allowedTools: ['Bash'] });
  assert.equal(claude.includes('--dangerously-skip-permissions'), false);
  assert.equal(claude[claude.indexOf('--tools') + 1], 'WebSearch');
  assert.equal(claude[claude.indexOf('--setting-sources') + 1], '');
  assert.ok(claude.includes('--strict-mcp-config'));
  assert.equal(claude.includes('Bash'), false);
  const claudeDash = claude.indexOf('--');
  assert.ok(claudeDash >= 0, 'claude argv should contain --');
  assert.equal(claude[claudeDash + 1], prompt);
  assert.equal(claude.filter((arg) => arg === prompt).length, 1);

  const opencode = buildOpencodeArgs(prompt);
  assert.equal(opencode[opencode.length - 1], prompt);
  assert.equal(opencode[opencode.length - 2], '--');

  const dsh = buildDshArgs(prompt);
  assert.equal(dsh[dsh.length - 1], prompt);
  assert.equal(dsh[dsh.length - 2], '--');

  // Command Code's -p/--print has an OPTIONAL value and does not consume a
  // leading-dash value, so the builder forces it with --print=<prompt>.
  const cmd = buildCmdArgs(prompt);
  assert.equal(cmd[0], `--print=${prompt}`);
  assert.equal(cmd.filter((arg) => arg === prompt).length, 0);
});

test('createLineDecoder joins split chunks and flushes the tail', () => {
  const decoder = createLineDecoder();
  const lines = [
    ...decoder.push('{"a":'),
    ...decoder.push('1}\n{"b"'),
    ...decoder.push(':2}\n'),
  ];
  assert.deepEqual(lines, ['{"a":1}', '{"b":2}']);

  assert.deepEqual(decoder.push('{"c":3}'), []);
  assert.deepEqual(decoder.end(), ['{"c":3}']);
});

test('createLineDecoder keeps a multibyte character split across buffers intact', () => {
  const decoder = createLineDecoder();
  const buffer = Buffer.from('héllo\n', 'utf8');
  // Split in the middle of the two-byte é.
  const lines = [
    ...decoder.push(buffer.subarray(0, 2)),
    ...decoder.push(buffer.subarray(2)),
  ];
  assert.deepEqual(lines, ['héllo']);
});

test('streamFailureReason reads quota from the result line, not just the exit code', () => {
  const quota = streamFailureReason({
    lines: [
      '{"type":"assistant","message":"partial"}',
      '{"type":"result","is_error":true,"api_error_status":429}',
    ],
    stderr: '',
    code: 1,
  });
  assert.equal(quota.quota, true);
  assert.equal(quota.reason, 'api_429');

  const textQuota = streamFailureReason({
    lines: ['{"type":"result","is_error":true,"result":"You\'ve hit your limit"}'],
    stderr: '',
    code: 1,
  });
  assert.equal(textQuota.quota, true);
  assert.equal(textQuota.reason, 'quota_limit');

  const plain = streamFailureReason({
    lines: ['{"type":"result","is_error":true,"result":"something else"}'],
    stderr: '',
    code: 1,
  });
  assert.equal(plain.quota, false);
  assert.equal(plain.reason, 'exited with code 1');
});

test('cmd finalText mentioning a rate limit is not a quota failure', { timeout: 5000 }, async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'engine-quota-false-positive-'));
  const bin = path.join(dir, 'fake-cmd');
  await fsp.writeFile(bin, [
    '#!/usr/bin/env node',
    "console.log(JSON.stringify({ type: 'result', subtype: 'error', finalText: 'rate limit', error: '' }));",
    "console.error('parse error');",
  ].join('\n'));
  await fsp.chmod(bin, 0o755);

  const prevBin = process.env.CMD_BIN;
  const prevTimeout = process.env.ENGINE_TIMEOUT_MS;
  process.env.CMD_BIN = bin;
  process.env.ENGINE_TIMEOUT_MS = '5000';

  try {
    const err = await runCmdEngine({ prompt: 'hi', sessionId: 'quota-test', requestId: 'quota-test' })
      .then(() => null, (e) => e);
    assert.ok(err, 'cmd should have failed');
    assert.equal(err.quota, false, 'model finalText must not mark the engine as quota-limited');
    assert.match(err.message, /parse error/);
  } finally {
    restoreEnv('CMD_BIN', prevBin);
    restoreEnv('ENGINE_TIMEOUT_MS', prevTimeout);
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('runCmdEngine returns an answer even when a background tool holds stdout after exit', { timeout: 8000 }, async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'engine-exit-grace-test-'));
  const bin = path.join(dir, 'fake-cmd');
  // Prints a finished result, leaves a background child on the inherited pipe, exits 0.
  await fsp.writeFile(bin, '#!/bin/sh\necho \'{"type":"result","subtype":"success","finalText":"ok"}\'\nsleep 30 &\nexit 0\n');
  await fsp.chmod(bin, 0o755);

  const prevBin = process.env.CMD_BIN;
  const prevTimeout = process.env.ENGINE_TIMEOUT_MS;
  process.env.CMD_BIN = bin;
  process.env.ENGINE_TIMEOUT_MS = '60000';
  const startedAt = Date.now();
  try {
    const result = await runCmdEngine({ prompt: 'hi', sessionId: 'grace-test', requestId: 'grace-test' });
    assert.equal(result.result, 'ok');
    assert.ok(Date.now() - startedAt < 6000, 'settled shortly after exit, not at the timeout');
  } finally {
    restoreEnv('CMD_BIN', prevBin);
    restoreEnv('ENGINE_TIMEOUT_MS', prevTimeout);
    await fsp.rm(dir, { recursive: true, force: true });
  }
});
