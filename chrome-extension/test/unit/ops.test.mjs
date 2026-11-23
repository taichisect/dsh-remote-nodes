import test from 'node:test';
import assert from 'node:assert/strict';
import { OP_NAMES, OpError, _test, executeOp } from '../../src/lib/ops.js';

test('all docs/protocol.md §7 extension ops are registered', () => {
  assert.deepEqual([...OP_NAMES].sort(), [
    'browser.info',
    'page.click',
    'page.eval',
    'page.key',
    'page.type',
    'tab.close',
    'tab.list',
    'tab.navigate',
    'tab.open',
    'tab.screenshot',
    'tab.snapshot',
    'tab.wait',
  ]);
});

test('executeOp rejects unknown ops with PROTOCOL code unknown_op', async () => {
  await assert.rejects(
    () => executeOp('does.not.exist', {}),
    (err) => err instanceof OpError && err.code === 'unknown_op' && /does\.not\.exist/.test(err.message),
  );
});

test('tab ops validate tab_id before touching chrome.*', async () => {
  for (const op of ['tab.close', 'tab.navigate', 'tab.snapshot', 'page.click', 'page.type', 'page.key', 'page.eval', 'tab.screenshot', 'tab.wait']) {
    await assert.rejects(
      () => executeOp(op, {}),
      (err) => err instanceof OpError && err.code === 'bad_request',
      `expected ${op} to require tab_id`,
    );
  }
});

test('tab op with non-integer tab_id is rejected', async () => {
  await assert.rejects(
    () => executeOp('tab.close', { tab_id: '3' }),
    (err) => err instanceof OpError && err.code === 'bad_request',
  );
});

test('argument validation runs before any chrome.* call', async () => {
  await assert.rejects(
    () => executeOp('tab.navigate', { tab_id: 1 }),
    (err) => err instanceof OpError && err.code === 'bad_request' && /url/.test(err.message),
  );
  await assert.rejects(
    () => executeOp('page.eval', { tab_id: 1 }),
    (err) => err instanceof OpError && err.code === 'bad_request' && /expression/.test(err.message),
  );
});

test('_test.clampInt bounds values', () => {
  assert.equal(_test.clampInt(undefined, 5, 1, 10), 5);
  assert.equal(_test.clampInt(0, 5, 1, 10), 1);
  assert.equal(_test.clampInt(99, 5, 1, 10), 10);
  assert.equal(_test.clampInt('7', 5, 1, 10), 7);
  assert.equal(_test.clampInt(3.9, 5, 1, 10), 3);
});

test('_test.boundEvalResult bounds large and undefined values', () => {
  assert.deepEqual(_test.boundEvalResult({ type: 'undefined' }), { value: null, type: 'undefined' });
  assert.deepEqual(_test.boundEvalResult({ type: 'number', value: 42 }), { value: 42, type: 'number' });
  assert.deepEqual(_test.boundEvalResult({ type: 'object', subtype: 'null', value: null }), {
    value: null,
    type: 'null',
  });
  assert.deepEqual(_test.boundEvalResult({ type: 'object', subtype: 'array', value: [1, 2] }), {
    value: [1, 2],
    type: 'array',
  });

  const big = 'x'.repeat(300000);
  const bounded = _test.boundEvalResult({ type: 'string', value: big });
  assert.equal(bounded.truncated, true);
  assert.ok(bounded.value.length < big.length);
  assert.ok(bounded.value.endsWith('…[truncated]'));

  const bigObject = _test.boundEvalResult({ type: 'object', value: { data: 'y'.repeat(300000) } });
  assert.equal(bigObject.truncated, true);
  assert.equal(bigObject.value.truncated, true);
  assert.ok(bigObject.value.bytes > 200000);

  const node = _test.boundEvalResult({ type: 'object', subtype: 'node', description: 'div#app' });
  assert.equal(node.value, null);
  assert.equal(node.type, 'node');
  assert.equal(node.preview, 'div#app');
});
