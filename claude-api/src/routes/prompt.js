import { Router } from 'express';
import { spawn } from 'child_process';
import { randomUUID } from 'crypto';
import { StringDecoder } from 'string_decoder';
import fs from 'fs';
import fsp from 'fs/promises';
import os from 'os';
import path from 'path';

const router = Router();

// Track active sessions for concurrency limiting
const activeSessions = new Map();
const MAX_CONCURRENT = parseInt(process.env.MAX_CONCURRENT || '3', 10);

// Engine chain, in order. Each engine gets its own quota cooldown so a limit on
// one subscription/host does not park every other engine behind the 6-14s CLI
// boot penalty.
// Only the engines that buildArgs limits to web search. The others need their own
// login mounted and ENGINE_CHAIN set.
const DEFAULT_ENGINE_CHAIN = ['cl', 'cls'];
const KNOWN_ENGINES = new Set(['cl', 'cls', 'agy', 'cmd', 'opencode', 'dsh']);
const SUB_CLAUDE_CONFIG_DIR = '/home/claude/.claude-sub';

const CMD_MODEL = 'z-ai/glm-5.3-flash';
const OPENCODE_MODEL = 'opencode-go/mimo-v2.6-pro';
const DSH_MODEL = 'deepseek-flash';

let engineCooldowns = new Map(); // engine -> epoch ms
const QUOTA_COOLDOWN_MS = parseInt(process.env.LIMIT_COOLDOWN_MS || '300000', 10); // 5 min default

// Missing binaries are skipped. Log each one once per process, not on every
// request, so a container without (say) Command Code does not flood the log.
const unavailableLogged = new Set();

export function resetQuotaCooldown() {
  engineCooldowns = new Map();
}

/**
 * Highest cooldown timestamp, for diagnostics. With an engine argument, that
 * engine's cooldown only.
 */
export function getQuotaCooldownUntil(engine) {
  if (engine) return engineCooldowns.get(engine) || 0;
  let max = 0;
  for (const until of engineCooldowns.values()) {
    if (until > max) max = until;
  }
  return max;
}

/**
 * Parses ENGINE_CHAIN into known engine names. Unknown names are dropped and
 * an empty result falls back to the default chain.
 */
export function parseEngineChain(str) {
  const names = String(str || '')
    .split(',')
    .map(name => name.trim().toLowerCase())
    .filter(Boolean);

  const chain = [];
  for (const name of names) {
    if (KNOWN_ENGINES.has(name) && !chain.includes(name)) chain.push(name);
  }
  return chain.length ? chain : [...DEFAULT_ENGINE_CHAIN];
}

/**
 * The chain minus engines whose cooldown is still in the future. A cooldown
 * timestamp equal to `now` is already expired.
 */
export function nextEngines(chain, cooldowns, now = Date.now()) {
  const map = cooldowns instanceof Map ? cooldowns : new Map(Object.entries(cooldowns || {}));
  return (Array.isArray(chain) ? chain : []).filter((engine) => {
    const until = map.get(engine);
    return !(typeof until === 'number' && until > now);
  });
}

/**
 * POST /api/prompt
 * Send a prompt to the engine chain and get a JSON response.
 *
 * Body: { prompt: string, systemPrompt?: string, model?: string, effort?: string, maxTurns?: number,
 *         image?: { media_type: string, data: string (base64) } }
 * Response: { id, result, duration_ms }
 */
router.post('/', async (req, res) => {
  const { prompt, systemPrompt, model, effort, maxTurns, image } = req.body;

  if (!prompt || typeof prompt !== 'string') {
    return res.status(400).json({ error: 'prompt is required and must be a string' });
  }

  if (image !== undefined && !isValidImage(image)) {
    return res.status(400).json({ error: 'image must be { media_type: image/jpeg|png|gif|webp, data: base64 }' });
  }

  if (activeSessions.size >= MAX_CONCURRENT) {
    log('warn', { event: 'rejected', reason: 'max_concurrent', active: activeSessions.size, max: MAX_CONCURRENT, request_id: req.id });
    return res.status(429).json({ error: 'Too many concurrent requests. Try again later.' });
  }

  const sessionId = randomUUID();
  activeSessions.set(sessionId, Date.now());

  try {
    const result = await runEngineChain({ prompt, systemPrompt, model, effort, maxTurns, image, sessionId, requestId: req.id });
    res.json({ id: sessionId, result, duration_ms: Date.now() - activeSessions.get(sessionId) });
  } catch (err) {
    res.status(500).json({ id: sessionId, error: err.message });
  } finally {
    activeSessions.delete(sessionId);
  }
});

/**
 * POST /api/prompt/stream
 * Send a prompt to the engine chain and stream the response as SSE.
 *
 * Body: { prompt: string, systemPrompt?: string, model?: string, effort?: string, maxTurns?: number }
 */
router.post('/stream', async (req, res) => {
  const { prompt, systemPrompt, model, effort, maxTurns } = req.body;

  if (!prompt || typeof prompt !== 'string') {
    return res.status(400).json({ error: 'prompt is required and must be a string' });
  }

  if (req.body.image !== undefined) {
    return res.status(400).json({ error: 'image is not supported when streaming; use POST /api/prompt' });
  }

  if (activeSessions.size >= MAX_CONCURRENT) {
    log('warn', { event: 'rejected', reason: 'max_concurrent', active: activeSessions.size, max: MAX_CONCURRENT, request_id: req.id });
    return res.status(429).json({ error: 'Too many concurrent requests. Try again later.' });
  }

  const sessionId = randomUUID();
  const startedAt = Date.now();
  activeSessions.set(sessionId, startedAt);

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Session-Id': sessionId,
  });

  let currentProc = null;
  let aborted = false;
  let finished = false;

  const writeEvent = (obj) => {
    if (res.writableEnded) return;
    res.write(`data: ${JSON.stringify(obj)}\n\n`);
  };

  const finish = (code) => {
    if (finished) return;
    finished = true;
    writeEvent({ type: 'done', exit_code: code });
    if (!res.writableEnded) res.end();
    activeSessions.delete(sessionId);
  };

  res.write(`data: ${JSON.stringify({ type: 'start', id: sessionId })}\n\n`);

  res.on('close', () => {
    if (res.writableEnded) return;
    aborted = true;
    if (currentProc) {
      killTree(currentProc);
      currentProc = null;
    }
    log('warn', { event: 'stream_aborted', session_id: sessionId, request_id: req.id, duration_ms: Date.now() - startedAt });
    activeSessions.delete(sessionId);
    finished = true;
  });

  const chain = parseEngineChain(process.env.ENGINE_CHAIN);
  const runnable = new Set(nextEngines(chain, engineCooldowns, Date.now()));
  const failures = [];

  try {
    for (const engine of chain) {
      if (aborted) return;

      if (!runnable.has(engine)) {
        failures.push({ engine, reason: 'quota_cooldown' });
        log('info', { event: 'quota_cooldown_active', engine, session_id: sessionId, request_id: req.id });
        continue;
      }

      if (!resolveEngineBin(engine)) {
        logEngineUnavailable(engine);
        failures.push({ engine, reason: 'unavailable' });
        continue;
      }

      // Once a streaming engine has answered visibly, it owns the response: a
      // mid-answer failure must not be replaced by another engine's answer.
      let live = false;

      try {
        if (engine === 'cl' || engine === 'cls') {
          // Hold this engine's events until it produces a real answer: a
          // login that fails (429, expired auth) still streams an assistant
          // event carrying `error` and a `result`, which must not reach the
          // client before the next engine answers.
          const held = [];
          const engineLines = [];
          const send = (data) => { if (!res.writableEnded) res.write(`data: ${data}\n\n`); };
          const goLive = () => { live = true; held.splice(0).forEach(send); };
          const { code, stderr } = await streamClaudeEngine(engine, {
            prompt, systemPrompt, model, effort, maxTurns, sessionId, requestId: req.id,
          }, {
            writeLine: (line) => {
              engineLines.push(line);
              if (live) return send(line);
              let obj = null;
              try { obj = JSON.parse(line); } catch { /* not JSON: hold it */ }
              held.push(line);
              if (obj?.type === 'assistant' && !obj.error) goLive();
            },
            writeEvent: (event) => (live ? writeEvent(event) : held.push(JSON.stringify(event))),
          }, (proc) => { currentProc = proc; });
          currentProc = null;
          if (aborted) return;

          if (code === 0) {
            if (!live) goLive();
            log('info', { event: 'cli_done', mode: 'stream', engine, session_id: sessionId, request_id: req.id, duration_ms: Date.now() - startedAt, exit_code: code });
            return finish(0);
          }

          const { reason, quota } = streamFailureReason({ lines: engineLines, stderr, code });
          if (quota) {
            setEngineCooldown(engine);
            log('warn', { event: 'engine_quota_cooldown', engine, session_id: sessionId, request_id: req.id, reason });
          }
          log('warn', { event: 'engine_failed', mode: 'stream', engine, reason, session_id: sessionId, request_id: req.id, exit_code: code });
          if (live) {
            // The client already has part of this answer. Switching engines now
            // would splice two answers together, so end the stream instead.
            writeEvent({ type: 'error', message: `${engine} failed mid-answer: ${shortReason(reason)}` });
            return finish(1);
          }
          failures.push({ engine, reason: shortReason(reason) });
          continue;
        }

        const result = await runExternalEngine(engine, {
          prompt, systemPrompt, model, effort, maxTurns, sessionId, requestId: req.id,
        }, failures[0]?.reason, (proc) => { currentProc = proc; });
        currentProc = null;
        if (aborted) return;
        writeEvent(decorateResult(engine, result, failures));
        return finish(0);
      } catch (err) {
        if (aborted) return;
        const quota = isEngineQuotaError(err);
        if (quota) {
          setEngineCooldown(engine);
          log('warn', { event: 'engine_quota_cooldown', engine, session_id: sessionId, request_id: req.id, reason: err.reason || err.message });
        }
        log('warn', {
          event: 'engine_failed',
          mode: 'stream',
          engine,
          reason: shortReason(err.reason || err.message),
          session_id: sessionId,
          request_id: req.id,
          error: err.message,
        });
        if (live) {
          writeEvent({ type: 'error', message: `${engine} failed mid-answer: ${shortReason(err.reason || err.message)}` });
          return finish(1);
        }
        failures.push({ engine, reason: shortReason(err.reason || err.message) });
      }
    }

    const message = allEnginesFailedMessage(failures);
    writeEvent({ type: 'error', message });
    finish(1);
  } catch (err) {
    log('error', { event: 'stream_spawn_failed', session_id: sessionId, request_id: req.id, error: err.message });
    writeEvent({ type: 'error', message: err.message });
    finish(1);
  } finally {
    activeSessions.delete(sessionId);
  }
});

/**
 * GET /api/prompt/active
 * Returns count of active sessions.
 */
router.get('/active', (req, res) => {
  res.json({
    active: activeSessions.size,
    max: MAX_CONCURRENT,
  });
});

function log(level, fields) {
  const line = JSON.stringify({ ts: new Date().toISOString(), level, svc: 'claude-api', ...fields });
  if (level === 'error') console.error(line);
  else console.log(line);
}

function resolveModel(model) {
  return model || process.env.CLAUDE_MODEL || null;
}

function resolveMaxTurns(maxTurns) {
  return maxTurns || parseInt(process.env.MAX_TURNS || '10', 10);
}

/**
 * The CLI prints advisory lines (e.g. the claude.ai connectors notice) to stderr
 * on every single run, successes included. Treating stderr as the failure detail
 * therefore masked the real cause of every failure, so drop advisories and keep
 * only genuine stderr output.
 */
function stripAdvisories(stderr) {
  return (stderr || '')
    .split('\n')
    .filter(line => line.trim() && !line.trimStart().startsWith('⚠'))
    .join('\n')
    .trim();
}

function advisoryLines(stderr) {
  const lines = (stderr || '')
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.startsWith('⚠'));
  return lines.length ? lines : null;
}

/**
 * Incremental NDJSON/line splitter for streamed stdout/stderr. A chunk can end
 * mid-line or even mid-UTF-8 character, so decode with StringDecoder and carry
 * the trailing partial line to the next chunk. `end()` flushes it.
 */
export function createLineDecoder() {
  const decoder = new StringDecoder('utf8');
  let buffer = '';

  const take = (flush) => {
    const lines = buffer.split('\n');
    buffer = lines.pop();
    if (flush && buffer) {
      lines.push(buffer);
      buffer = '';
    }
    return lines;
  };

  return {
    push(chunk) {
      buffer += decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      return take(false);
    },
    end() {
      buffer += decoder.end();
      return take(true);
    },
  };
}

/**
 * Classifies a failed streaming Claude answer from the JSON lines it emitted.
 * A quota failure often arrives only in the `result` event; stderr frequently
 * says nothing more than "exited with code 1".
 */
export function streamFailureReason({ lines = [], stderr = '', code } = {}) {
  let parsed = null;
  for (const line of lines) {
    if (typeof line !== 'string' || !line.trim().startsWith('{')) continue;
    try {
      const obj = JSON.parse(line);
      if (obj?.type === 'result') parsed = obj;
    } catch {
      // Not JSON (or a partial line); the result event is all we need.
    }
  }

  const reason = shouldFallbackToAgy({ parsed, stderr, code }) || `exited with code ${code}`;
  return { reason, quota: isQuotaReason(reason) || isQuotaText(reason) };
}

/**
 * Children get a least-privilege environment, never a copy of the server's.
 * API_SECRET, NODE_OPTIONS, ANTHROPIC_API_KEY, GH_TOKEN and friends stay in the
 * server process. `cl`/`cls` config dirs and the DeepSeek key are added per
 * engine below.
 */
const CHILD_ENV_KEYS = ['PATH', 'HOME', 'TZ', 'LANG', 'TERM'];

/**
 * Long-lived token (`claude setup-token`) of one login, mounted read-only.
 * Empty when the file is missing: the CLI then fails auth and the chain moves on.
 */
export function claudeToken(engine) {
  const dir = process.env.CLAUDE_TOKEN_DIR || '/run/claude-tokens';
  try {
    return fs.readFileSync(path.join(dir, engine), 'utf8').trim();
  } catch {
    return '';
  }
}

function baseEnv() {
  const env = { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
  for (const key of CHILD_ENV_KEYS) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

/**
 * The exact environment one engine needs.
 *  - cl: its long-lived token (and no CLAUDE_CONFIG_DIR)
 *  - cls: the second account's token and config dir
 *  - agy: its mounted state dir; GEMINI_API_KEY only when the operator uses one
 *  - cmd: Command Code's non-interactive/no-telemetry switches
 *  - opencode: nothing extra (HOME covers its data/config paths)
 *  - dsh: its state dir, no telemetry, no native cache, and its own API key
 */
export function engineEnv(engine) {
  const env = baseEnv();
  switch (engine) {
    case 'cl':
      env.CLAUDE_CODE_OAUTH_TOKEN = claudeToken('cl');
      break;
    case 'cls':
      env.CLAUDE_CONFIG_DIR = SUB_CLAUDE_CONFIG_DIR;
      env.CLAUDE_CODE_OAUTH_TOKEN = claudeToken('cls');
      break;
    case 'agy':
      if (process.env.GEMINI_API_KEY) env.GEMINI_API_KEY = process.env.GEMINI_API_KEY;
      break;
    case 'cmd':
      env.CMD_ZDR = '1';
      env.DO_NOT_TRACK = '1';
      break;
    case 'opencode':
      break;
    case 'dsh':
      env.DSH_TELEMETRY_MODE = 'DISABLED';
      env.DSH_HOME = '/home/claude/.local/share/dsh-home';
      // dsh's native-addon loader copies its .node into os.tmpdir() and loads
      // it from there; /tmp is a noexec tmpfs here ("failed to map segment").
      // Load it in place from the image instead.
      env.NARB_DISABLE_NATIVE_CACHE = '1';
      if (process.env.DEEPSEEK_API_KEY) env.DEEPSEEK_API_KEY = process.env.DEEPSEEK_API_KEY;
      break;
    default:
      throw new Error(`Unknown engine: ${engine}`);
  }
  return env;
}

/**
 * Build a human-readable failure reason from the CLI's own JSON output, which is
 * where the cause actually lives. `error_max_turns` in particular carries no
 * `result` text, so it needs spelling out.
 */
function describeFailure({ parsed, stderr, code, maxTurns }) {
  const subtype = parsed?.subtype;

  if (subtype === 'error_max_turns') {
    return `hit the ${maxTurns}-turn limit without answering (stop_reason: ${parsed?.stop_reason || 'unknown'}). Raise maxTurns so tool calls can finish.`;
  }

  const real = stripAdvisories(stderr);
  if (real) return real;
  if (parsed?.result) return String(parsed.result);
  if (subtype) return `CLI reported ${subtype}`;
  return `exited with code ${code}`;
}

const IMAGE_TIMEOUT_MS = 60_000;
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);

export function isValidImage(image) {
  return Boolean(image) && IMAGE_TYPES.has(image.media_type)
    && typeof image.data === 'string' && /^[A-Za-z0-9+/]+={0,2}$/.test(image.data);
}

/** The stdin line that carries a prompt with a picture (`--input-format stream-json`). */
export function imageInput({ prompt, image }) {
  return `${JSON.stringify({
    type: 'user',
    message: {
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: image.media_type, data: image.data } },
        { type: 'text', text: prompt },
      ],
    },
  })}\n`;
}

/** The `result` event of stream-json output: the same object `--output-format json` prints. */
export function resultEvent(stdout) {
  for (const line of stdout.split('\n').reverse()) {
    try {
      const event = JSON.parse(line);
      if (event?.type === 'result') return event;
    } catch { /* not JSON */ }
  }
  return null;
}

export function buildArgs({ prompt, systemPrompt, model, effort, maxTurns, outputFormat = 'json', image = null }) {
  // -p/--print is a boolean in Claude Code; the prompt is positional. Put it
  // last behind `--` so a prompt that starts with a dash is never a flag.
  //
  // Web search is the only tool: no shell, files, MCP servers or user settings.
  // The caller cannot widen this.
  // A picture can only go in over stdin, and gets no tools at all: reading it needs none.
  if (image) outputFormat = 'stream-json';
  const args = [
    '-p', '--output-format', outputFormat,
    ...(image
      ? ['--input-format', 'stream-json', '--tools', '']
      : ['--tools', 'WebSearch', '--allowedTools', 'WebSearch']),
    '--strict-mcp-config',
    '--setting-sources', '',
    '--no-session-persistence',
  ];

  // The CLI rejects stream-json without --verbose ("When using --print,
  // --output-format=stream-json requires --verbose"), so /api/prompt/stream
  // failed on every call until the new diagnostics surfaced it.
  if (outputFormat === 'stream-json') {
    args.push('--verbose');
  }

  if (systemPrompt) {
    args.push('--system-prompt', systemPrompt);
  }

  const resolvedModel = resolveModel(model);
  if (resolvedModel) {
    args.push('--model', resolvedModel);
  }

  const resolvedEffort = effort || process.env.DEFAULT_EFFORT || 'high';
  if (resolvedEffort) {
    args.push('--effort', resolvedEffort);
  }

  args.push('--max-turns', String(resolveMaxTurns(maxTurns)));

  if (!image) args.push('--', prompt);
  return args;
}

// ---------------------------------------------------------------------------
// Engine chain plumbing
// ---------------------------------------------------------------------------

class EngineError extends Error {
  constructor(message, { engine, reason, quota = false, unavailable = false } = {}) {
    super(message);
    this.name = 'EngineError';
    this.engine = engine;
    this.reason = reason || message;
    this.quota = quota;
    this.unavailable = unavailable;
  }
}

const QUOTA_TEXT_RE = /\b(hit your (?:weekly |session |5-hour )?limit|weekly limit|session limit|usage limit|rate[_ -]?limit|too many requests|quota|resource[_ -]?exhausted|status[": ]+429|429 too many)\b/i;

function isQuotaText(text) {
  return QUOTA_TEXT_RE.test(String(text || ''));
}

function isEngineQuotaError(err) {
  // Every runner that can fail on quota sets this explicitly from structured
  // error fields. Do not re-test the message: it can contain model output.
  return err?.quota === true;
}

function shortReason(reason, max = 200) {
  const text = String(reason || 'unknown').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function setEngineCooldown(engine) {
  engineCooldowns.set(engine, Date.now() + QUOTA_COOLDOWN_MS);
}

function allEnginesFailedMessage(failures) {
  if (!failures.length) return 'All engines failed (no engine attempted)';
  return `All engines failed: ${failures.map(f => `${f.engine} (${f.reason})`).join('; ')}`;
}

function defaultBin(engine) {
  switch (engine) {
    case 'cl':
    case 'cls':
      return process.env.CLAUDE_BIN || 'claude';
    case 'agy':
      return process.env.AGY_BIN || 'agy';
    case 'cmd':
      return process.env.CMD_BIN || '/usr/local/bin/cmd';
    case 'opencode':
      return process.env.OPENCODE_BIN || '/usr/local/bin/opencode';
    case 'dsh':
      return process.env.DSH_BIN || '/usr/local/bin/dsh';
    default:
      return null;
  }
}

function isExecutable(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves an engine's binary, or null when it is missing / not executable.
 * Bare names are looked up on PATH.
 */
function resolveEngineBin(engine) {
  const bin = defaultBin(engine);
  if (!bin) return null;
  if (bin.includes('/')) return isExecutable(bin) ? bin : null;
  for (const dir of String(process.env.PATH || '').split(':')) {
    if (!dir) continue;
    const candidate = path.join(dir, bin);
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

function logEngineUnavailable(engine) {
  if (unavailableLogged.has(engine)) return;
  unavailableLogged.add(engine);
  log('warn', { event: 'engine_unavailable', engine, bin: defaultBin(engine) });
}

/**
 * Walks the chain in order and returns the first engine's result. Failures are
 * collected into one error so the caller can see why every engine gave up.
 */
async function runEngineChain({ prompt, systemPrompt, model, effort, maxTurns, image, sessionId, requestId }) {
  const chain = parseEngineChain(process.env.ENGINE_CHAIN);
  const runnable = new Set(nextEngines(chain, engineCooldowns, Date.now()));
  const failures = [];

  for (const engine of chain) {
    // A cooled engine is not spawned, but it still counts as the first failed
    // engine so callers keep getting a meaningful fallback_reason.
    if (!runnable.has(engine)) {
      failures.push({ engine, reason: 'quota_cooldown' });
      log('info', { event: 'quota_cooldown_active', engine, session_id: sessionId, request_id: requestId });
      continue;
    }

    // Only Claude Code gets the picture; another engine would answer without having seen it.
    if (image && engine !== 'cl' && engine !== 'cls') {
      failures.push({ engine, reason: 'no_image_support' });
      continue;
    }

    if (!resolveEngineBin(engine)) {
      logEngineUnavailable(engine);
      failures.push({ engine, reason: 'unavailable' });
      continue;
    }

    try {
      const result = engine === 'cl' || engine === 'cls'
        ? await runClaudeEngine(engine, { prompt, systemPrompt, model, effort, maxTurns, image, sessionId, requestId })
        : await runExternalEngine(engine, { prompt, systemPrompt, model, effort, maxTurns, sessionId, requestId }, failures[0]?.reason);
      return decorateResult(engine, result, failures);
    } catch (err) {
      const quota = isEngineQuotaError(err);
      if (quota) {
        setEngineCooldown(engine);
        log('warn', {
          event: 'engine_quota_cooldown',
          engine,
          reason: err.reason || err.message,
          cooldown_ms: QUOTA_COOLDOWN_MS,
          session_id: sessionId,
          request_id: requestId,
        });
      }
      log('warn', {
        event: 'engine_failed',
        engine,
        reason: shortReason(err.reason || err.message),
        quota,
        session_id: sessionId,
        request_id: requestId,
        error: err.message,
      });
      failures.push({ engine, reason: shortReason(err.reason || err.message) });
    }
  }

  throw new Error(allEnginesFailedMessage(failures));
}

/**
 * Adds the fallback metadata every non-primary engine's answer needs. Success
 * from `cl` is unchanged, so existing callers keep their old response shape.
 */
function decorateResult(engine, result, failures) {
  if (engine === 'cl') return result;

  const firstFailure = failures.length ? failures[0].reason : null;
  const via = engine === 'agy' ? 'agy-fallback' : `${engine}-fallback`;

  if (result && typeof result === 'object') {
    return {
      ...result,
      fallback: true,
      fallback_reason: firstFailure ?? result.fallback_reason ?? null,
      via,
    };
  }

  return {
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: result,
    fallback: true,
    fallback_reason: firstFailure,
    via,
  };
}

/**
 * Dispatches a non-Claude engine. `agy` is the existing runner, unchanged.
 */
function runExternalEngine(engine, params, reason, onSpawn = null) {
  switch (engine) {
    case 'agy':
      return runAgyFallback({
        prompt: params.prompt,
        systemPrompt: params.systemPrompt,
        effort: params.effort,
        sessionId: params.sessionId,
        requestId: params.requestId,
        reason,
        onSpawn,
      });
    case 'cmd':
      return runCmdEngine(params, onSpawn);
    case 'opencode':
      return runOpencodeEngine(params, onSpawn);
    case 'dsh':
      return runDshEngine(params, onSpawn);
    default:
      return Promise.reject(new EngineError(`Unknown engine: ${engine}`, { engine, reason: 'unknown engine' }));
  }
}

/**
 * Runs `cl` or `cls` in JSON mode. The two engines share the code; only the
 * child environment differs.
 */
function runClaudeEngine(engine, { prompt, systemPrompt, model, effort, maxTurns, image, sessionId, requestId }, onSpawn = null) {
  return new Promise((resolve, reject) => {
    const resolvedEffort = effort || process.env.DEFAULT_EFFORT || 'high';
    const startedAt = Date.now();
    const resolvedModel = resolveModel(model);
    const resolvedMaxTurns = resolveMaxTurns(maxTurns);
    const args = buildArgs({ prompt, systemPrompt, model, effort: resolvedEffort, maxTurns, image });
    const bin = resolveEngineBin(engine) || defaultBin(engine);

    log('info', { event: 'cli_start', engine, mode: 'json', session_id: sessionId, request_id: requestId, model: resolvedModel, max_turns: resolvedMaxTurns, prompt_chars: prompt.length });

    const proc = spawn(bin, args, {
      detached: true,
      env: engineEnv(engine),
      cwd: '/tmp',
      // Close stdin — the CLI otherwise prints a "no stdin data received in 3s"
      // warning to stderr and adds a 3s startup delay.
      stdio: [image ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    if (onSpawn) onSpawn(proc);
    if (image) {
      // A CLI that exits before reading everything closes the pipe; its exit code says why.
      proc.stdin.on('error', () => {});
      proc.stdin.end(imageInput({ prompt, image }));
    }

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let graceTimer = null;
    const timeoutMs = claudeTimeoutMs(image);
    let clearTimer = () => {};

    const settle = (fn) => {
      if (settled) return false;
      settled = true;
      clearTimer();
      if (graceTimer) clearTimeout(graceTimer);
      fn();
      return true;
    };
    const failTimeout = () => settle(() => {
      log('error', { event: 'cli_timeout', engine, session_id: sessionId, request_id: requestId, timeout_ms: timeoutMs });
      reject(new EngineError(`Claude CLI (${engine}) timed out after ${timeoutMs}ms`, {
        engine,
        reason: `timed out after ${timeoutMs}ms`,
      }));
    });

    clearTimer = armTimeout(proc, () => {
      timedOut = true;
      graceTimer = setTimeout(failTimeout, 2000);
    }, timeoutMs).clear;

    proc.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    proc.stderr.on('data', (chunk) => { stderr += chunk.toString(); });

    proc.on('close', (code) => {
      if (settled) return;
      if (timedOut) return failTimeout();
      settle(() => {
      const duration = Date.now() - startedAt;
      let parsed = null;
      if (image) parsed = resultEvent(stdout);
      else try { parsed = JSON.parse(stdout); } catch { /* not JSON */ }

      const diagnostics = {
        engine,
        session_id: sessionId,
        request_id: requestId,
        exit_code: code,
        signal: proc.signalCode || null,
        duration_ms: duration,
        model: resolvedModel,
        max_turns: resolvedMaxTurns,
        prompt_chars: prompt.length,
        subtype: parsed?.subtype || null,
        stop_reason: parsed?.stop_reason || null,
        terminal_reason: parsed?.terminal_reason || null,
        api_error_status: parsed?.api_error_status || null,
        api_error: parsed?.api_error || null,
        num_turns: parsed?.num_turns ?? null,
        stdout_bytes: stdout.length,
        stdout_parsed: parsed !== null,
        stderr: stripAdvisories(stderr) || null,
        advisories: advisoryLines(stderr),
      };

      const fallbackReason = shouldFallbackToAgy({ parsed, stderr, code });
      if (fallbackReason) {
        log('warn', { event: 'cli_fallback', reason: fallbackReason, ...diagnostics });
        return reject(new EngineError(`Claude CLI (${engine}) failed: ${fallbackReason}`, {
          engine,
          reason: fallbackReason,
          quota: isQuotaReason(fallbackReason),
        }));
      }

      if (code !== 0) {
        const detail = describeFailure({ parsed, stderr, code, maxTurns: resolvedMaxTurns });
        const statusTag = parsed?.api_error_status ? ` (api ${parsed.api_error_status})` : '';
        log('error', { event: 'cli_failed', detail, ...diagnostics });
        return reject(new EngineError(`Claude CLI (${engine}) failed${statusTag}: ${detail}`, {
          engine,
          reason: detail,
          quota: isQuotaText(detail),
        }));
      }

      // Without a good result line there is no answer: stdout is only the stream's own
      // events, or an API error that a caller looking for JSON would take as its data.
      if (image && (!parsed?.result || parsed.is_error)) {
        const detail = parsed ? shortReason(parsed.result || parsed.subtype) : 'no result event';
        log('error', { event: 'cli_failed', detail, ...diagnostics });
        return reject(new EngineError(`Claude CLI (${engine}) failed: ${detail}`, { engine, reason: detail }));
      }

      log('info', { event: 'cli_done', engine, session_id: sessionId, request_id: requestId, duration_ms: duration, model: resolvedModel, num_turns: parsed?.num_turns ?? null, cost_usd: parsed?.total_cost_usd ?? null });
      if (parsed && resolvedEffort) parsed.effort = resolvedEffort;
      resolve(parsed ?? stdout.trim());
      });
    });

    proc.on('exit', (code) => {
      if (timedOut) failTimeout();
    });

    proc.on('error', (err) => {
      const unavailable = err.code === 'ENOENT' || err.code === 'EACCES';
      log('error', { event: 'cli_spawn_failed', engine, session_id: sessionId, request_id: requestId, error: err.message });
      settle(() => reject(new EngineError(err.message, { engine, reason: unavailable ? 'unavailable' : err.message, unavailable })));
    });
  });
}

/**
 * Streaming variant for `cl`/`cls`: forwards raw stream-json lines and resolves
 * with the exit code so the caller can walk to the next engine. Non-Claude
 * engines are non-streaming runners; their result is emitted as one SSE event.
 */
function streamClaudeEngine(engine, { prompt, systemPrompt, model, effort, maxTurns, sessionId, requestId }, { writeLine, writeEvent }, onSpawn) {
  return new Promise((resolve, reject) => {
    const resolvedModel = resolveModel(model);
    const resolvedMaxTurns = resolveMaxTurns(maxTurns);
    const args = buildArgs({ prompt, systemPrompt, model, effort, maxTurns, outputFormat: 'stream-json' });
    const bin = resolveEngineBin(engine) || defaultBin(engine);
    log('info', { event: 'cli_start', mode: 'stream', engine, session_id: sessionId, request_id: requestId, model: resolvedModel, max_turns: resolvedMaxTurns, prompt_chars: prompt.length });

    let proc;
    try {
      proc = spawn(bin, args, {
        detached: true,
        env: engineEnv(engine),
        cwd: '/tmp',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      return reject(new EngineError(err.message, { engine, reason: err.message }));
    }
    if (onSpawn) onSpawn(proc);

    let stderr = '';
    let timedOut = false;
    let settled = false;
    let graceTimer = null;
    const timeoutMs = claudeTimeoutMs();
    let clearTimer = () => {};

    const settle = (fn) => {
      if (settled) return false;
      settled = true;
      clearTimer();
      if (graceTimer) clearTimeout(graceTimer);
      fn();
      return true;
    };
    const failTimeout = () => settle(() => {
      log('error', { event: 'cli_timeout', mode: 'stream', engine, session_id: sessionId, request_id: requestId, timeout_ms: timeoutMs });
      reject(new EngineError(`Claude CLI (${engine}) timed out after ${timeoutMs}ms`, {
        engine,
        reason: `timed out after ${timeoutMs}ms`,
      }));
    });

    clearTimer = armTimeout(proc, () => {
      timedOut = true;
      graceTimer = setTimeout(failTimeout, 2000);
    }, timeoutMs).clear;

    const stdoutLines = createLineDecoder();
    const stderrLines = createLineDecoder();

    const handleStdoutLine = (line) => {
      if (line) writeLine(line);
    };
    const handleStderrLine = (line) => {
      if (!line) return;
      stderr += `${line}\n`;
      // Advisory lines are noise on every run; don't surface them as errors.
      const real = stripAdvisories(line);
      if (real) writeEvent({ type: 'error', message: real });
    };

    proc.stdout.on('data', (chunk) => {
      for (const line of stdoutLines.push(chunk)) handleStdoutLine(line);
    });

    proc.stderr.on('data', (chunk) => {
      for (const line of stderrLines.push(chunk)) handleStderrLine(line);
    });

    proc.on('exit', () => { if (timedOut) failTimeout(); });
    proc.on('close', (code) => {
      if (settled) return;
      if (timedOut) return failTimeout();
      // A chunk can end mid-line; the final partial line still belongs to the
      // stream and may be the result event we need for quota detection.
      for (const line of stdoutLines.end()) handleStdoutLine(line);
      for (const line of stderrLines.end()) handleStderrLine(line);
      settle(() => resolve({ code, stderr }));
    });
    proc.on('error', (err) => {
      const unavailable = err.code === 'ENOENT' || err.code === 'EACCES';
      settle(() => reject(new EngineError(err.message, { engine, reason: unavailable ? 'unavailable' : err.message, unavailable })));
    });
  });
}

// ---------------------------------------------------------------------------
// External engines: shared helpers
// ---------------------------------------------------------------------------

function engineTimeoutMs() {
  const parsed = parseInt(process.env.ENGINE_TIMEOUT_MS || '120000', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 120000;
}

// cl/cls run agentic requests (allowedTools, several turns) that legitimately
// take minutes: their cap is separate and longer than the fallbacks' 2 min.
// ponytail: total wall-clock cap, not an idle timeout; make the stream one
// idle-based if a long live answer ever gets cut.
export function claudeTimeoutMs(image = null) {
  const parsed = parseInt(process.env.CLAUDE_TIMEOUT_MS || '600000', 10);
  const ms = Number.isFinite(parsed) && parsed > 0 ? parsed : 600000;
  // Someone waits for a picture's answer, and the next login still needs its turn.
  return image ? Math.min(IMAGE_TIMEOUT_MS, ms) : ms;
}

/**
 * Children are spawned detached (their own process group), so a timeout kills
 * the CLI and anything it forked. A plain proc.kill() leaves grandchildren
 * alive holding the stdout pipe, which keeps `close` from ever firing.
 */
export function killTree(proc) {
  if (!proc || !proc.pid) return;
  try { process.kill(-proc.pid, 'SIGKILL'); } catch {}
}

/**
 * Arms an engine's hard timeout. On expiry it kills the whole process group and
 * calls onExpire exactly once. Returns the timeout and a clear() to disarm.
 */
function armTimeout(proc, onExpire, timeoutMs = engineTimeoutMs()) {
  const timer = setTimeout(() => {
    killTree(proc);
    onExpire(timeoutMs);
  }, timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();
  return { timeoutMs, clear: () => clearTimeout(timer) };
}

function systemPrompted(systemPrompt, prompt) {
  return systemPrompt ? `System instructions: ${systemPrompt}\n\n${prompt}` : prompt;
}

async function withTempDir(engine, fn) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), `claude-api-${engine}-`));
  try {
    return await fn(dir);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Runs one child process to completion. Stdin is /dev/null, output is captured,
 * and the whole process group is SIGKILLed when the engine timeout expires.
 */
function runChildProcess({ engine, bin, args, env, cwd, sessionId, requestId, onSpawn }) {
  return new Promise((resolve, reject) => {
    const timeoutMs = engineTimeoutMs();
    let proc;
    try {
      proc = spawn(bin, args, { detached: true, env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      return reject(toEngineError(engine, err));
    }
    if (onSpawn) onSpawn(proc);

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let graceTimer = null;
    let clearTimer = () => {};

    const snapshot = () => ({
      code: proc.exitCode,
      signal: proc.signalCode || null,
      stdout,
      stderr,
      timedOut,
      timeoutMs,
    });
    const settle = (fn) => {
      if (settled) return;
      settled = true;
      clearTimer();
      if (graceTimer) clearTimeout(graceTimer);
      fn();
    };
    const resolveNow = () => settle(() => resolve(snapshot()));

    clearTimer = armTimeout(proc, () => {
      timedOut = true;
      // The group is dead. Do not wait on `close`: a stray grandchild holding
      // the stdout pipe can keep it from firing forever.
      graceTimer = setTimeout(resolveNow, 2000);
    }, timeoutMs).clear;

    proc.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    proc.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    proc.on('error', (err) => settle(() => reject(toEngineError(engine, err))));
    proc.on('exit', () => {
      if (timedOut) return resolveNow();
      // A finished engine whose background tool still holds stdout would keep
      // 'close' from firing until the timeout: settle shortly after exit and
      // reap whatever is left in its group.
      graceTimer = setTimeout(() => { killTree(proc); resolveNow(); }, 2000);
    });
    proc.on('close', () => { killTree(proc); resolveNow(); });
  });
}

function toEngineError(engine, err) {
  if (err instanceof EngineError) return err;
  const unavailable = err?.code === 'ENOENT' || err?.code === 'EACCES';
  return new EngineError(err?.message || String(err), {
    engine,
    reason: unavailable ? 'unavailable' : (err?.message || String(err)),
    unavailable,
    quota: !unavailable && isQuotaText(err?.message),
  });
}

function count(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/**
 * Normalises the camelCase token counters the external CLIs print.
 */
function tokenCounts(tokens = {}) {
  return {
    input: count(tokens.inputTokens ?? tokens.input_tokens ?? tokens.input),
    output: count(tokens.outputTokens ?? tokens.output_tokens ?? tokens.output),
    cacheRead: count(tokens.cacheReadTokens ?? tokens.cache_read_input_tokens ?? tokens.cacheRead ?? tokens.cache?.read),
    cacheWrite: count(tokens.cacheWriteTokens ?? tokens.cache_creation_input_tokens ?? tokens.cacheWrite ?? tokens.cache?.write),
  };
}

function addCounts(a, b) {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
  };
}

function zeroCounts() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

/**
 * The response object shape runAgyFallback returns, keyed by the model that
 * actually answered.
 */
function externalEngineResult(engine, model, text, counts) {
  return {
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: text,
    fallback: true,
    fallback_reason: null,
    via: `${engine}-fallback`,
    effort: null,
    usage: {
      input_tokens: counts.input,
      output_tokens: counts.output,
      cache_read_input_tokens: counts.cacheRead,
      cache_creation_input_tokens: counts.cacheWrite,
    },
    modelUsage: {
      [model]: {
        inputTokens: counts.input,
        outputTokens: counts.output,
        cacheReadInputTokens: counts.cacheRead,
        cacheCreationInputTokens: counts.cacheWrite,
        costUSD: null,
      },
    },
  };
}

function noTextError(engine, label, { stderr, code, quotaText = '' }) {
  const cleanStderr = stripAdvisories(stderr);
  const detail = cleanStderr || `exited with code ${code}`;
  return new EngineError(`${label} produced no text: ${shortReason(detail)}`, {
    engine,
    reason: detail,
    // Never test the model's own stdout here; structured error text only.
    quota: isQuotaText(`${quotaText}\n${cleanStderr}`),
  });
}

// ---------------------------------------------------------------------------
// Engine: cmd (Command Code)
// ---------------------------------------------------------------------------

/**
 * Command Code prints a single `{"type":"result",...}` line at the end, after
 * any event lines. Scans backwards so tool notices before it do not matter.
 */
export function parseCmdOutput(stdout) {
  const lines = String(stdout || '').trim().split('\n').map(line => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].startsWith('{')) continue;
    try {
      const parsed = JSON.parse(lines[i]);
      if (parsed && parsed.type === 'result') return parsed;
    } catch {
      // keep looking
    }
  }
  return null;
}

/**
 * Command Code's `-p/--print [query]` takes an OPTIONAL query: a value that
 * starts with a dash is NOT consumed as the value (verified with the real
 * 1.91.1 CLI: `cmd -p --version` printed the version). The `=` form forces the
 * whole prompt to be the value, even when it starts with `-`.
 */
export function buildCmdArgs(prompt) {
  return [
    `--print=${prompt}`,
    '--output-format', 'json',
    '--model', CMD_MODEL,
    '--skip-onboarding',
    '--no-auto-update',
    '--max-turns', '1',
  ];
}

export async function runCmdEngine({ prompt, systemPrompt, sessionId, requestId }, onSpawn = null) {
  const fullPrompt = systemPrompted(systemPrompt, prompt);
  const startedAt = Date.now();

  return withTempDir('cmd', async (cwd) => {
    const bin = resolveEngineBin('cmd') || defaultBin('cmd');
    const args = buildCmdArgs(fullPrompt);
    const env = engineEnv('cmd');

    log('info', { event: 'cmd_start', session_id: sessionId, request_id: requestId, model: CMD_MODEL, prompt_chars: fullPrompt.length });
    const { code, stdout, stderr, timedOut, timeoutMs } = await runChildProcess({ engine: 'cmd', bin, args, env, cwd, sessionId, requestId, onSpawn });

    if (timedOut) {
      throw new EngineError(`Command Code timed out after ${timeoutMs}ms`, { engine: 'cmd', reason: `timed out after ${timeoutMs}ms` });
    }

    const parsed = parseCmdOutput(stdout);
    if (!parsed || parsed.subtype !== 'success') {
      const cleanStderr = stripAdvisories(stderr);
      const detail = parsed?.error || cleanStderr || parsed?.finalText || `exited with code ${code}`;
      throw new EngineError(`Command Code failed: ${shortReason(detail)}`, {
        engine: 'cmd',
        reason: detail,
        // Structured error field + stderr only. finalText is model output and
        // must not be able to park the engine on a false quota match.
        quota: isQuotaText([parsed?.error, cleanStderr].filter(Boolean).join('\n')),
      });
    }

    const text = typeof parsed.finalText === 'string' ? parsed.finalText.trim() : '';
    if (!text) throw noTextError('cmd', 'Command Code', { stderr, code, quotaText: parsed?.error || '' });

    const counts = tokenCounts(parsed.usage || {});
    log('info', {
      event: 'cmd_done',
      session_id: sessionId,
      request_id: requestId,
      duration_ms: Date.now() - startedAt,
      model: CMD_MODEL,
      tokens_in: counts.input,
      tokens_out: counts.output,
    });
    return externalEngineResult('cmd', CMD_MODEL, text, counts);
  });
}

// ---------------------------------------------------------------------------
// Engine: opencode
// ---------------------------------------------------------------------------

/**
 * OpenCode's `run --format json` emits one JSON event per line. Assistant text
 * lives in `part.text` on `{"type":"text",...}` events (verified against a real
 * v2.0.26 stream); thinking events are ignored. Token counters, when present,
 * are accumulated.
 */
export function parseOpencodeEvents(stdout) {
  const events = [];
  for (const line of String(stdout || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try { events.push(JSON.parse(trimmed)); } catch { /* ignore partial/garbage lines */ }
  }

  let text = '';
  let counts = zeroCounts();
  let error = null;
  let errorText = '';

  for (const event of events) {
    const part = event?.part;
    if (event?.type === 'text' || part?.type === 'text') {
      if (typeof part?.text === 'string') text += part.text;
      else if (typeof event?.text === 'string') text += event.text;
    }
    if (event?.type === 'error') {
      const err = event?.error ?? event?.message;
      error = err?.message || err?.type || (typeof err === 'string' ? err : error);
      // Structured error only; the model's text parts are never quota evidence.
      if (err !== undefined) errorText += `${typeof err === 'string' ? err : JSON.stringify(err)}\n`;
    }
    const tokens = part?.tokens || event?.tokens || event?.usage;
    if (tokens && typeof tokens === 'object') counts = addCounts(counts, tokenCounts(tokens));
  }

  return { text: text.trim(), counts, error, errorText, events };
}

export function buildOpencodeArgs(prompt) {
  // `--` ends option parsing so a prompt starting with `-` stays positional.
  return ['run', '--standalone', '--format', 'json', '-m', OPENCODE_MODEL, '--', prompt];
}

async function runOpencodeEngine({ prompt, systemPrompt, sessionId, requestId }, onSpawn = null) {
  const fullPrompt = systemPrompted(systemPrompt, prompt);
  const startedAt = Date.now();

  return withTempDir('opencode', async (cwd) => {
    const bin = resolveEngineBin('opencode') || defaultBin('opencode');
    const args = buildOpencodeArgs(fullPrompt);

    log('info', { event: 'opencode_start', session_id: sessionId, request_id: requestId, model: OPENCODE_MODEL, prompt_chars: fullPrompt.length });
    const { code, stdout, stderr, timedOut, timeoutMs } = await runChildProcess({
      engine: 'opencode', bin, args, env: engineEnv('opencode'), cwd, sessionId, requestId, onSpawn,
    });

    if (timedOut) {
      throw new EngineError(`OpenCode timed out after ${timeoutMs}ms`, { engine: 'opencode', reason: `timed out after ${timeoutMs}ms` });
    }

    const parsed = parseOpencodeEvents(stdout);
    if (!parsed.text) {
      const detail = parsed.error || stripAdvisories(stderr) || `exited with code ${code}`;
      throw new EngineError(`OpenCode produced no text: ${shortReason(detail)}`, {
        engine: 'opencode',
        reason: detail,
        // type:"error" event's error object + stderr, never the text parts.
        quota: isQuotaText([parsed.errorText, stripAdvisories(stderr)].filter(Boolean).join('\n')),
      });
    }

    log('info', {
      event: 'opencode_done',
      session_id: sessionId,
      request_id: requestId,
      duration_ms: Date.now() - startedAt,
      model: OPENCODE_MODEL,
      tokens_in: parsed.counts.input,
      tokens_out: parsed.counts.output,
    });
    return externalEngineResult('opencode', OPENCODE_MODEL, parsed.text, parsed.counts);
  });
}

// ---------------------------------------------------------------------------
// Engine: dsh (DeepSeek Harness)
// ---------------------------------------------------------------------------

/**
 * The headless profile's `--json` stream ends with
 * `{"type":"final",...,"reason":{"kind":"completed"},"text":"..."}`. Per-step
 * usage is reported on `status`/`step_end` events.
 */
export function parseDshOutput(stdout) {
  const events = [];
  for (const line of String(stdout || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try { events.push(JSON.parse(trimmed)); } catch { /* ignore partial/garbage lines */ }
  }

  let final = null;
  let counts = zeroCounts();
  let error = null;

  for (const event of events) {
    if (event?.type === 'final') final = event;
    else if (event?.type === 'status' && event?.phase === 'step_end' && event?.usage) {
      counts = addCounts(counts, tokenCounts(event.usage));
    } else if (event?.type === 'error') {
      error = event?.error?.message || event?.message || error;
    }
  }

  return { final, counts, error, events };
}

export function buildDshArgs(prompt) {
  return [
    '--profile', 'headless',
    '--json',
    // The headless profile configures the workspace-write and
    // danger-full-access presets; read-only is a sandbox mode, not a preset.
    // The throwaway temp cwd below is the workspace either way.
    '--permission-mode', 'workspace-write',
    '--approval-policy', 'never',
    // `--` keeps a prompt that starts with `-` positional.
    '--',
    prompt,
  ];
}

async function runDshEngine({ prompt, systemPrompt, sessionId, requestId }, onSpawn = null) {
  const fullPrompt = systemPrompted(systemPrompt, prompt);
  const startedAt = Date.now();

  return withTempDir('dsh', async (cwd) => {
    const bin = resolveEngineBin('dsh') || defaultBin('dsh');
    const args = buildDshArgs(fullPrompt);
    const env = engineEnv('dsh');

    log('info', { event: 'dsh_start', session_id: sessionId, request_id: requestId, model: DSH_MODEL, prompt_chars: fullPrompt.length });
    const { code, stdout, stderr, timedOut, timeoutMs } = await runChildProcess({ engine: 'dsh', bin, args, env, cwd, sessionId, requestId, onSpawn });

    if (timedOut) {
      throw new EngineError(`DeepSeek Harness timed out after ${timeoutMs}ms`, { engine: 'dsh', reason: `timed out after ${timeoutMs}ms` });
    }

    const parsed = parseDshOutput(stdout);
    const reason = parsed.final?.reason?.kind;
    if (!parsed.final || reason !== 'completed') {
      const detail = reason || parsed.error || stripAdvisories(stderr) || `exited with code ${code}`;
      throw new EngineError(`DeepSeek Harness failed: ${shortReason(detail)}`, {
        engine: 'dsh',
        reason: detail,
        // Structured error event / final reason + stderr, never final.text.
        quota: isQuotaText([
          parsed.error,
          parsed.final?.reason ? JSON.stringify(parsed.final.reason) : '',
          stripAdvisories(stderr),
        ].filter(Boolean).join('\n')),
      });
    }

    const text = typeof parsed.final.text === 'string' ? parsed.final.text.trim() : '';
    if (!text) throw noTextError('dsh', 'DeepSeek Harness', { stderr, code, quotaText: [parsed.error, parsed.final?.reason?.kind].filter(Boolean).join('\n') });

    log('info', {
      event: 'dsh_done',
      session_id: sessionId,
      request_id: requestId,
      duration_ms: Date.now() - startedAt,
      model: DSH_MODEL,
      tokens_in: parsed.counts.input,
      tokens_out: parsed.counts.output,
    });
    return externalEngineResult('dsh', DSH_MODEL, text, parsed.counts);
  });
}

// ---------------------------------------------------------------------------
// Existing Antigravity (agy) fallback
// ---------------------------------------------------------------------------

/**
 * Determines whether a failed Claude CLI call should move to the next engine.
 * Covers:
 *  - 429: rate limits, session limits, weekly limits
 *  - 401/403: OAuth expired / unauthorized
 *  - 404: model not found
 *  - 529: Anthropic overloaded
 *  - Text match on stderr / result: "You've hit your weekly limit", "usage limit reached", etc.
 */
export function shouldFallbackToAgy({ parsed, stderr, code }) {
  const status = parsed?.api_error_status;
  if (status === 429) return 'api_429';
  if ([401, 403, 404, 529].includes(status)) return `api_${status}`;

  if (parsed?.api_error === 'usage_limit_reached' || parsed?.subtype === 'usage_limit_reached') {
    return 'quota_limit';
  }

  if (parsed?.is_error || code !== 0) {
    const combined = `${parsed?.result || ''}\n${parsed?.error || ''}\n${stripAdvisories(stderr)}`;
    if (/\b(hit your (?:weekly |session )?limit|weekly limit|session limit|usage limit|rate[_ -]?limit|too many requests)\b/i.test(combined)) {
      return 'quota_limit';
    }
  }

  return null;
}

export function isQuotaReason(reason) {
  return reason === 'api_429' || reason === 'quota_limit' || reason === 'quota_cooldown';
}

/**
 * Resolves the Antigravity model and effort tier.
 * Effort defaults to 'high' as configured.
 */
export function resolveFallbackModel(effort) {
  const base = process.env.FALLBACK_MODEL || 'gemini-4-hydrogen';
  const rawEffort = String(effort || process.env.DEFAULT_EFFORT || 'high').toLowerCase();
  const tier = ['low', 'medium', 'high'].includes(rawEffort)
    ? rawEffort
    : (['xhigh', 'max'].includes(rawEffort) ? 'high' : 'high');

  // If base already carries a tier suffix (e.g. gpt-oss-120b-medium), preserve it
  const match = base.match(/^(.+)-(low|medium|high)$/);
  if (match) {
    return {
      agyModel: base,
      canonicalModel: match[1],
      effort: match[2],
    };
  }

  return {
    agyModel: `${base}-${tier}`,
    canonicalModel: base,
    effort: tier,
  };
}

/**
 * Safely parses the output from `agy -p ... --output-format json`.
 * Scans the lines in reverse to find the JSON object line even if preceding lines
 * contain tool denial notices or other output.
 */
export function parseAgyJson(stdout) {
  const trimmed = (stdout || '').trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // fall through
  }

  const lines = trimmed.split('\n').map(l => l.trim()).filter(l => l.startsWith('{') && l.endsWith('}'));
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      return JSON.parse(lines[i]);
    } catch {
      // keep looking
    }
  }
  return null;
}

/**
 * Invokes the Antigravity CLI as a fallback engine using Gemini.
 * Enables browsing and web grounding via --dangerously-skip-permissions.
 */
export function runAgyFallback({ prompt, systemPrompt, effort, sessionId, requestId, reason, onSpawn = null }) {
  return new Promise((resolve, reject) => {
    const { agyModel, canonicalModel, effort: resolvedEffort } = resolveFallbackModel(effort);
    const agyBin = process.env.AGY_BIN || 'agy';
    const fullPrompt = systemPrompt ? `System instructions: ${systemPrompt}\n\n${prompt}` : prompt;

    // --dangerously-skip-permissions allows tools like search_web, read_url_content, and curl
    // to execute in headless mode without prompting for approvals.
    const args = [
      // A prompt starting with '-' would be read as an agy flag; a leading
      // space is invisible to the model.
      '-p', fullPrompt.startsWith('-') ? ` ${fullPrompt}` : fullPrompt,
      '--model', agyModel,
      '--output-format', 'json',
      '--disable-slash-commands',
      '--dangerously-skip-permissions',
      '--print-timeout', '120s',
    ];

    const startedAt = Date.now();
    log('info', {
      event: 'agy_start',
      session_id: sessionId,
      request_id: requestId,
      model: agyModel,
      effort: resolvedEffort,
      reason,
      prompt_chars: fullPrompt.length,
    });

    const proc = spawn(agyBin, args, {
      detached: true,
      env: engineEnv('agy'),
      cwd: '/tmp',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (onSpawn) onSpawn(proc);

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let graceTimer = null;
    const timeoutMs = engineTimeoutMs();
    let clearTimer = () => {};

    const settle = (fn) => {
      if (settled) return false;
      settled = true;
      clearTimer();
      if (graceTimer) clearTimeout(graceTimer);
      fn();
      return true;
    };
    const failTimeout = () => settle(() => {
      log('error', { event: 'agy_timeout', session_id: sessionId, request_id: requestId, timeout_ms: timeoutMs });
      reject(new EngineError(`Antigravity fallback timed out after ${timeoutMs}ms`, {
        engine: 'agy',
        reason: `timed out after ${timeoutMs}ms`,
      }));
    });

    clearTimer = armTimeout(proc, () => {
      timedOut = true;
      graceTimer = setTimeout(failTimeout, 2000);
    }, timeoutMs).clear;

    proc.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    proc.stderr.on('data', (chunk) => { stderr += chunk.toString(); });

    proc.on('close', (code) => {
      if (settled) return;
      if (timedOut) return failTimeout();
      settle(() => {
      const duration = Date.now() - startedAt;
      const parsed = parseAgyJson(stdout);

      if (code !== 0 || !parsed || parsed.status !== 'SUCCESS') {
        const errorDetail = parsed?.error || stripAdvisories(stderr) || (parsed ? `status ${parsed.status}` : `exited with code ${code}`);
        log('error', {
          event: 'agy_failed',
          session_id: sessionId,
          request_id: requestId,
          exit_code: code,
          duration_ms: duration,
          model: agyModel,
          detail: errorDetail,
        });
        return reject(new EngineError(`Antigravity fallback failed: ${errorDetail}`, {
          engine: 'agy',
          reason: errorDetail,
          quota: isQuotaText(`${stdout}\n${stderr}`),
        }));
      }

      const text = typeof parsed.response === 'string' ? parsed.response.trim() : '';
      if (!text) {
        const denied = Array.isArray(parsed.denied_actions) && parsed.denied_actions.length
          ? ` (denied actions: ${parsed.denied_actions.map(d => d.action).join(', ')})`
          : '';
        return reject(new EngineError(`Antigravity fallback produced no text${denied}`, {
          engine: 'agy',
          reason: `produced no text${denied}`,
        }));
      }

      const usage = parsed.usage || {};
      const inputTokens = typeof usage.input_tokens === 'number' ? usage.input_tokens : 0;
      const outputTokens = (typeof usage.output_tokens === 'number' ? usage.output_tokens : 0) +
                           (typeof usage.thinking_tokens === 'number' ? usage.thinking_tokens : 0);
      const cacheReadTokens = typeof usage.cache_read_tokens === 'number' ? usage.cache_read_tokens : 0;

      log('info', {
        event: 'agy_done',
        session_id: sessionId,
        request_id: requestId,
        duration_ms: duration,
        model: canonicalModel,
        effort: resolvedEffort,
        tokens_in: inputTokens,
        tokens_out: outputTokens,
      });

      resolve({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: text,
        fallback: true,
        fallback_reason: reason,
        via: 'agy-fallback',
        effort: resolvedEffort,
        conversation_id: parsed.conversation_id || null,
        usage: {
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          cache_read_input_tokens: cacheReadTokens,
          cache_creation_input_tokens: 0,
        },
        modelUsage: {
          [canonicalModel]: {
            inputTokens,
            outputTokens,
            cacheReadInputTokens: cacheReadTokens,
            cacheCreationInputTokens: 0,
            costUSD: null,
          },
        },
      });
      });
    });

    proc.on('exit', (code) => {
      if (timedOut) failTimeout();
    });

    proc.on('error', (err) => {
      const unavailable = err.code === 'ENOENT' || err.code === 'EACCES';
      log('error', {
        event: 'agy_spawn_failed',
        session_id: sessionId,
        request_id: requestId,
        error: err.message,
      });
      settle(() => reject(new EngineError(err.message, { engine: 'agy', reason: unavailable ? 'unavailable' : err.message, unavailable })));
    });
  });
}

export default router;
