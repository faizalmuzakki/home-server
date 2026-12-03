import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseEngineChain,
  nextEngines,
  parseCmdOutput,
  parseOpencodeEvents,
  parseDshOutput,
} from '../src/routes/prompt.js';

const DEFAULT_CHAIN = ['cl', 'cls', 'agy', 'cmd', 'opencode', 'dsh'];

test('parseEngineChain defaults when the env var is unset or empty', () => {
  assert.deepEqual(parseEngineChain(undefined), DEFAULT_CHAIN);
  assert.deepEqual(parseEngineChain(''), DEFAULT_CHAIN);
  assert.deepEqual(parseEngineChain('   '), DEFAULT_CHAIN);
});

test('parseEngineChain keeps known names in order, trims, and drops unknown names', () => {
  assert.deepEqual(
    parseEngineChain(' cl , cls,AGY, nope, cmd ,opencode,dsh '),
    ['cl', 'cls', 'agy', 'cmd', 'opencode', 'dsh'],
  );
  assert.deepEqual(parseEngineChain('dsh,cl'), ['dsh', 'cl']);
});

test('parseEngineChain falls back to the default when nothing known remains', () => {
  assert.deepEqual(parseEngineChain('bogus,missing'), DEFAULT_CHAIN);
});

test('parseEngineChain does not duplicate an engine', () => {
  assert.deepEqual(parseEngineChain('cl,cl,agy'), ['cl', 'agy']);
});

test('nextEngines skips a cooldown in the future and keeps a past one', () => {
  const now = 1_000_000;
  const cooldowns = {
    cl: now + 60_000, // in the future -> skip
    cls: now - 1, // already expired -> keep
    agy: now, // equal to now -> keep
  };
  assert.deepEqual(
    nextEngines(['cl', 'cls', 'agy', 'cmd'], cooldowns, now),
    ['cls', 'agy', 'cmd'],
  );
});

test('nextEngines accepts a Map and returns the whole chain with no cooldowns', () => {
  const now = 2_000_000;
  assert.deepEqual(nextEngines(DEFAULT_CHAIN, new Map(), now), DEFAULT_CHAIN);

  const map = new Map([['cmd', now + 1]]);
  assert.deepEqual(nextEngines(DEFAULT_CHAIN, map, now), ['cl', 'cls', 'agy', 'opencode', 'dsh']);
});

test('parseCmdOutput reads the final {"type":"result"} line', () => {
  const stdout = [
    '{"type":"event","event":{"type":"model_request_end"}}',
    '{"type":"result","subtype":"success","sessionId":"cmd-session","stopReason":"end_turn","usage":{"inputTokens":120,"outputTokens":8,"cacheReadTokens":40,"cacheWriteTokens":0},"durationMs":1234,"finalText":"OK"}',
  ].join('\n');

  const parsed = parseCmdOutput(stdout);
  assert.ok(parsed);
  assert.equal(parsed.type, 'result');
  assert.equal(parsed.subtype, 'success');
  assert.equal(parsed.finalText, 'OK');
  assert.equal(parsed.usage.inputTokens, 120);
});

test('parseCmdOutput reports the error result line and ignores garbage', () => {
  const stdout = 'not json\n{"type":"result","subtype":"error","usage":{"inputTokens":1,"outputTokens":0},"finalText":"","error":"You have reached your 5-hour usage limit"}';
  const parsed = parseCmdOutput(stdout);
  assert.equal(parsed.subtype, 'error');
  assert.match(parsed.error, /usage limit/);
});

test('parseCmdOutput returns null when there is no result line', () => {
  assert.equal(parseCmdOutput(''), null);
  assert.equal(parseCmdOutput('{"type":"event"}'), null);
});

test('parseOpencodeEvents collects assistant text parts from the real v2.0.26 stream', () => {
  const stdout = [
    '{"type":"step_start","timestamp":1796303871050,"sessionID":"ses_x","part":{"id":"prt_1","sessionID":"ses_x","messageID":"msg_1","type":"step-start"}}',
    '{"type":"text","timestamp":1796303871223,"sessionID":"ses_x","part":{"id":"prt_2","sessionID":"ses_x","messageID":"msg_1","type":"text","text":"OK","time":{"start":1796303865866,"end":1796303871223}}}',
    '{"type":"reasoning","timestamp":1796303871300,"sessionID":"ses_x","part":{"id":"prt_3","sessionID":"ses_x","messageID":"msg_1","type":"reasoning","text":"should not be included"}}',
    '{"type":"text","timestamp":1796303871400,"sessionID":"ses_x","part":{"id":"prt_4","sessionID":"ses_x","messageID":"msg_1","type":"text","text":" done"}}',
  ].join('\n');

  const parsed = parseOpencodeEvents(stdout);
  assert.equal(parsed.text, 'OK done');
  assert.equal(parsed.error, null);
  assert.equal(parsed.events.length, 4);
});

test('parseOpencodeEvents surfaces error events and ignores partial lines', () => {
  const stdout = [
    '{"type":"text","part":{"type":"text","text":"partial"',
    '{"type":"error","timestamp":1,"sessionID":"","error":{"type":"unknown","message":"UnexpectedStatus: 500"}}',
  ].join('\n');

  const parsed = parseOpencodeEvents(stdout);
  assert.equal(parsed.text, '');
  assert.equal(parsed.error, 'UnexpectedStatus: 500');
});

test('parseDshOutput reads the final completed line and step usage', () => {
  const stdout = [
    '{"type":"session","sessionId":"session-838c7165-4f62-4e44-8959-544f74dc82b2","cwd":"/tmp/dsh"}',
    '{"type":"status","phase":"step_end","turn":1,"step":1,"usage":{"inputTokens":1313,"outputTokens":20,"cacheReadTokens":5504,"cacheWriteTokens":0,"totalTokens":6837}}',
    '{"type":"final","sessionId":"session-838c7165-4f62-4e44-8959-544f74dc82b2","reason":{"kind":"completed"},"text":"OK"}',
  ].join('\n');

  const parsed = parseDshOutput(stdout);
  assert.ok(parsed.final);
  assert.equal(parsed.final.reason.kind, 'completed');
  assert.equal(parsed.final.text, 'OK');
  assert.equal(parsed.counts.input, 1313);
  assert.equal(parsed.counts.output, 20);
  assert.equal(parsed.counts.cacheRead, 5504);
});

test('parseDshOutput keeps a non-completed final for the runner to reject', () => {
  const parsed = parseDshOutput('{"type":"final","sessionId":"s","reason":{"kind":"error"},"text":""}');
  assert.equal(parsed.final.reason.kind, 'error');
  assert.equal(parsed.final.text, '');
});
