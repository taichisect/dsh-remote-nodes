import test from 'node:test';
import assert from 'node:assert/strict';
import { Backoff, backoffDelay, backoffSequence, MIN_BACKOFF_MS, MAX_BACKOFF_MS } from '../../src/lib/backoff.js';

test('backoffDelay follows the documented 1s -> 30s ladder', () => {
  assert.deepEqual(backoffSequence(8), [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
  assert.equal(MIN_BACKOFF_MS, 1000);
  assert.equal(MAX_BACKOFF_MS, 30000);
});

test('backoffDelay clamps invalid attempts to the first step', () => {
  assert.equal(backoffDelay(0), 1000);
  assert.equal(backoffDelay(-3), 1000);
  assert.equal(backoffDelay(NaN), 1000);
  assert.equal(backoffDelay(1.9), 1000);
  assert.equal(backoffDelay(5), 16000);
  assert.equal(backoffDelay(6), 30000);
  assert.equal(backoffDelay(60), 30000);
});

test('backoffDelay supports custom bounds', () => {
  assert.equal(backoffDelay(1, { min: 300, max: 1000 }), 300);
  assert.equal(backoffDelay(2, { min: 300, max: 1000 }), 600);
  assert.equal(backoffDelay(3, { min: 300, max: 1000 }), 1000);
  assert.equal(backoffDelay(4, { min: 300, max: 1000 }), 1000);
});

test('Backoff counts attempts and resets after success', () => {
  const backoff = new Backoff();
  assert.equal(backoff.attempt, 0);
  assert.equal(backoff.next(), 1000);
  assert.equal(backoff.next(), 2000);
  assert.equal(backoff.next(), 4000);
  assert.equal(backoff.attempt, 3);
  backoff.reset();
  assert.equal(backoff.attempt, 0);
  assert.equal(backoff.next(), 1000);
});
