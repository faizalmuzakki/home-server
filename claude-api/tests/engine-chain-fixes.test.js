import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import { runCmdEngine } from '../src/routes/prompt.js';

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
