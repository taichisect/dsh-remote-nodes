import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_FRAME_BYTES,
  PROTOCOL_VERSION,
  envelope,
  makeBrowserEvent,
  makeCommandResult,
  makeLogFrame,
  makePing,
  makePong,
  makeRegisterFrame,
  mapChromeError,
  normalizeError,
  parseFrame,
  validateCommand,
  valueType,
} from '../../src/lib/protocol.js';

test('parseFrame accepts valid protocol-v1 envelopes', () => {
  const parsed = parseFrame(JSON.stringify({ v: 1, type: 'register_ok', heartbeat_ms: 20000 }));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.msg.type, 'register_ok');
  assert.equal(PROTOCOL_VERSION, 1);
});

test('parseFrame rejects malformed frames', () => {
  assert.equal(parseFrame('not json').ok, false);
  assert.equal(parseFrame('null').ok, false);
  assert.equal(parseFrame('[]').ok, false);
  assert.equal(parseFrame(JSON.stringify({ type: 'ping' })).reason, 'bad_version');
  assert.equal(parseFrame(JSON.stringify({ v: 2, type: 'ping' })).reason, 'unsupported_version');
  assert.equal(parseFrame(JSON.stringify({ v: 1 })).reason, 'bad_type');
  assert.equal(parseFrame(JSON.stringify({ v: 1, type: '' })).reason, 'bad_type');
  assert.equal(parseFrame(123).ok, false);
  assert.equal(parseFrame('{}'.repeat(MAX_FRAME_BYTES)).reason, 'too_large');
});

test('parseFrame keeps unknown types for forward compatibility', () => {
  const parsed = parseFrame(JSON.stringify({ v: 1, type: 'something_new', extra: 1 }));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.msg.type, 'something_new');
});

test('makeRegisterFrame carries the protocol fields', () => {
  const frame = makeRegisterFrame({
    browserId: 'br_1',
    browserName: 'Chrome',
    browserVersion: '158.0.8127.37',
    extensionVersion: '1.0.0',
    tabs: [
      { tab_id: 12, title: 'Example', url: 'https://example.com', ignored: true },
      { tab_id: 13 },
    ],
  });
  assert.equal(frame.v, 1);
  assert.equal(frame.type, 'register');
  assert.equal(frame.browser_id, 'br_1');
  assert.equal(frame.browser_name, 'Chrome');
  assert.equal(frame.browser_version, '158.0.8127.37');
  assert.equal(frame.extension_version, '1.0.0');
  assert.deepEqual(frame.tabs, [
    { tab_id: 12, title: 'Example', url: 'https://example.com' },
    { tab_id: 13, title: '', url: '' },
  ]);
});

test('makeCommandResult builds ok/error frames', () => {
  const ok = makeCommandResult('cmd_1', true, { value: 1 });
  assert.deepEqual(ok, { v: 1, type: 'command_result', command_id: 'cmd_1', ok: true, result: { value: 1 } });
  const err = makeCommandResult('cmd_2', false, { code: 'tab_not_found', message: 'gone' });
  assert.deepEqual(err, {
    v: 1,
    type: 'command_result',
    command_id: 'cmd_2',
    ok: false,
    error: { code: 'tab_not_found', message: 'gone' },
  });
  assert.deepEqual(makeCommandResult('cmd_3', false, null).error.code, 'internal');
});

test('validateCommand accepts and normalizes commands', () => {
  const result = validateCommand({ v: 1, type: 'command', command_id: 'cmd_1', op: ' tab.list ', params: { a: 1 } });
  assert.equal(result.ok, true);
  assert.deepEqual(result.command, { command_id: 'cmd_1', op: 'tab.list', params: { a: 1 } });
  const noParams = validateCommand({ v: 1, type: 'command', command_id: 'cmd_1', op: 'browser.info' });
  assert.deepEqual(noParams.command.params, {});
});

test('validateCommand rejects bad commands but preserves command_id', () => {
  const noId = validateCommand({ v: 1, type: 'command', op: 'tab.list' });
  assert.equal(noId.ok, false);
  assert.equal(noId.error.code, 'bad_request');

  const badOp = validateCommand({ v: 1, type: 'command', command_id: 'cmd_9', op: '' });
  assert.equal(badOp.ok, false);
  assert.equal(badOp.commandId, 'cmd_9');

  const badParams = validateCommand({ v: 1, type: 'command', command_id: 'cmd_9', op: 'tab.list', params: [1, 2] });
  assert.equal(badParams.ok, false);
  assert.equal(badParams.error.code, 'bad_request');

  assert.equal(validateCommand({ v: 1, type: 'ping' }).ok, false);
});

test('ping/pong/event frames match docs/protocol.md §7', () => {
  assert.deepEqual(makePing('123'), { v: 1, type: 'ping', nonce: '123' });
  assert.deepEqual(makePong(456), { v: 1, type: 'pong', nonce: '456' });
  const event = makeBrowserEvent('tab_removed', { tab_id: 3 });
  assert.equal(event.v, 1);
  assert.equal(event.type, 'browser_event');
  assert.equal(event.event, 'tab_removed');
  assert.equal(event.tab_id, 3);
  assert.equal(typeof event.ts_ms, 'number');
  const log = makeLogFrame('info', 'hello', { a: 1 });
  assert.equal(log.type, 'log');
  assert.deepEqual(log.data, { a: 1 });
});

test('normalizeError keeps protocol codes', () => {
  const withCode = new Error('boom');
  withCode.code = 'unknown_op';
  assert.deepEqual(normalizeError(withCode), { code: 'unknown_op', message: 'boom' });
  assert.deepEqual(normalizeError({ code: 'bad_request', message: 'x' }), { code: 'bad_request', message: 'x' });
  assert.deepEqual(normalizeError('plain'), { code: 'internal', message: 'plain' });
  assert.deepEqual(normalizeError(null), { code: 'internal', message: 'unknown error' });
});

test('mapChromeError maps chrome failures to PROTOCOL §4.6 codes', () => {
  assert.equal(mapChromeError(new Error('No tab with id: 42')).code, 'tab_not_found');
  assert.equal(mapChromeError('Invalid tab ID: 7').code, 'tab_not_found');
  assert.equal(mapChromeError(new Error('Cannot access contents of url "chrome://version/"')).code, 'access_denied');
  assert.equal(mapChromeError(new Error('Cannot attach to this target')).code, 'access_denied');
  assert.equal(mapChromeError(new Error('Another debugger is already attached to the tab')).code, 'access_denied');
  assert.equal(mapChromeError(new Error('No current window')).code, 'browser_unavailable');
  assert.equal(mapChromeError(new Error('Timeout waiting for tab')).code, 'timeout');
  assert.equal(mapChromeError(new Error('weird failure')).code, 'internal');
  assert.equal(envelope('x').v, 1);
});

test('valueType labels JSON-safe values', () => {
  assert.equal(valueType(null), 'null');
  assert.equal(valueType([]), 'array');
  assert.equal(valueType({}), 'object');
  assert.equal(valueType('s'), 'string');
  assert.equal(valueType(3), 'number');
  assert.equal(valueType(false), 'boolean');
});
