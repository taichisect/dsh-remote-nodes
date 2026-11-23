import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CONFIG_FILE_NAME,
  DEFAULT_BRIDGE,
  bridgeUrl,
  isUsableStoredBridge,
  normalizeBridge,
  normalizePort,
  redactBridgeUrl,
  resolveBridgeConfig,
  sameBridgeConfig,
  validateOptionsInput,
} from '../../src/lib/config.js';

test('normalizePort accepts valid ports and rejects junk', () => {
  assert.equal(normalizePort(47831), 47831);
  assert.equal(normalizePort('47831'), 47831);
  assert.equal(normalizePort(80), 80);
  assert.equal(normalizePort(65535), 65535);
  assert.equal(normalizePort(2.9), 2);
  assert.equal(normalizePort(0), null);
  assert.equal(normalizePort(-1), null);
  assert.equal(normalizePort(65536), null);
  assert.equal(normalizePort('abc'), null);
  assert.equal(normalizePort(null), null);
  assert.equal(normalizePort(undefined), null);
});

test('normalizeBridge fills defaults and trims values', () => {
  assert.equal(normalizeBridge(null), null);
  assert.equal(normalizeBridge('nope'), null);
  assert.equal(normalizeBridge([]), null);
  assert.deepEqual(normalizeBridge({}), DEFAULT_BRIDGE);
  assert.deepEqual(normalizeBridge({ host: ' 192.0.2.10 ', port: '1234', token: ' abc ' }), {
    host: '192.0.2.10',
    port: 1234,
    token: 'abc',
  });
  assert.deepEqual(normalizeBridge({ host: 'x', port: 99999 }), { host: 'x', port: 47831, token: '' });
  assert.deepEqual(normalizeBridge({ port: null, token: null }), DEFAULT_BRIDGE);
});

test('isUsableStoredBridge requires a plain object', () => {
  assert.equal(isUsableStoredBridge({ host: 'x' }), true);
  assert.equal(isUsableStoredBridge(null), false);
  assert.equal(isUsableStoredBridge(undefined), false);
  assert.equal(isUsableStoredBridge('nope'), false);
  assert.equal(isUsableStoredBridge([]), false);
});

test('resolveBridgeConfig priority: storage > config file > defaults', () => {
  const stored = { host: '10.0.0.5', port: 5000, token: 'stored-token' };
  const file = { host: '192.0.2.10', port: 47831, token: 'file-token' };

  const fromStorage = resolveBridgeConfig(stored, file);
  assert.equal(fromStorage.source, 'storage');
  assert.deepEqual(fromStorage.config, stored);
  assert.equal(fromStorage.fileTestMode, false);

  const fromFile = resolveBridgeConfig(undefined, file);
  assert.equal(fromFile.source, 'config-file');
  assert.deepEqual(fromFile.config, file);
  assert.equal(fromFile.fileTestMode, false);

  const testFile = resolveBridgeConfig(undefined, Object.assign({ test_mode: true }, file));
  assert.equal(testFile.fileTestMode, true);
  assert.equal(testFile.config.test_mode, undefined);

  const fromDefaults = resolveBridgeConfig(undefined, undefined);
  assert.equal(fromDefaults.source, 'defaults');
  assert.deepEqual(fromDefaults.config, DEFAULT_BRIDGE);
});

test('bridgeUrl builds a ws URL with an encoded token and IPv6 brackets', () => {
  assert.equal(
    bridgeUrl({ host: '127.0.0.1', port: 47831, token: 'abc' }),
    'ws://127.0.0.1:47831/extension?token=abc',
  );
  assert.equal(
    bridgeUrl({ host: '192.0.2.10', port: 5000, token: 'a b/c+d=' }),
    'ws://192.0.2.10:5000/extension?token=a%20b%2Fc%2Bd%3D',
  );
  assert.equal(
    bridgeUrl({ host: '::1', port: 47831, token: 't' }),
    'ws://[::1]:47831/extension?token=t',
  );
});

test('redactBridgeUrl hides the token', () => {
  const url = bridgeUrl({ host: '127.0.0.1', port: 47831, token: 'secret-token' });
  const redacted = redactBridgeUrl(url);
  assert.equal(redacted.includes('secret-token'), false);
  assert.match(redacted, /token=\*\*\*/);
  assert.equal(redactBridgeUrl('ws://h:1/extension'), 'ws://h:1/extension');
});

test('sameBridgeConfig compares all connection fields', () => {
  assert.equal(sameBridgeConfig({ host: 'a', port: 1, token: 't' }, { host: 'a', port: 1, token: 't' }), true);
  assert.equal(sameBridgeConfig({ host: 'a', port: 1, token: 't' }, { host: 'a', port: 1, token: 'u' }), false);
  assert.equal(sameBridgeConfig(null, { host: 'a', port: 1, token: 't' }), false);
});

test('validateOptionsInput validates the options form', () => {
  const ok = validateOptionsInput({ host: '127.0.0.1', port: '47831', token: 'abc' });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.config, { host: '127.0.0.1', port: 47831, token: 'abc' });

  assert.equal(validateOptionsInput({ host: '', port: '47831', token: 'abc' }).ok, false);
  assert.equal(validateOptionsInput({ host: '127.0.0.1', port: '0', token: 'abc' }).ok, false);
  assert.equal(validateOptionsInput({ host: '127.0.0.1', port: '47831', token: '' }).ok, false);
  assert.equal(validateOptionsInput({ host: 'bad host', port: '47831', token: 'abc' }).ok, false);
  assert.equal(validateOptionsInput({ host: '127.0.0.1', port: '47831', token: 'has space' }).ok, false);
  assert.equal(validateOptionsInput(null).ok, false);
});

test('config file name matches the managed-mode integration contract', () => {
  assert.equal(CONFIG_FILE_NAME, 'bridge-config.json');
});
