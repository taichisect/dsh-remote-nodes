import test from 'node:test';
import assert from 'node:assert/strict';
import { acceptKey, decodeFrames, encodeFrame } from '../lib/ws-server.mjs';

test('acceptKey matches RFC 6455 example', () => {
  // From RFC 6455 §1.3.
  assert.equal(acceptKey('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
});

test('encodeFrame/decodeFrames round-trip small text frames', () => {
  const payload = '{"v":1,"type":"ping"}';
  const encoded = encodeFrame(0x1, payload, true);
  const { frames, rest } = decodeFrames(encoded);
  assert.equal(rest.length, 0);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].fin, true);
  assert.equal(frames[0].opcode, 0x1);
  assert.equal(frames[0].payload.toString('utf8'), payload);
});

test('encodeFrame uses the 16-bit length form and unmasks server frames', () => {
  const payload = 'x'.repeat(300);
  const encoded = encodeFrame(0x1, payload, false);
  assert.equal(encoded[1] & 0x80, 0); // not masked
  assert.equal(encoded[1] & 0x7f, 126);
  const { frames } = decodeFrames(encoded);
  assert.equal(frames[0].payload.toString('utf8'), payload);
});

test('decodeFrames handles partial frames and multiple frames per chunk', () => {
  const a = encodeFrame(0x1, 'one', true);
  const b = encodeFrame(0x9, 'ping', true);
  const split = Buffer.concat([a, b]).subarray(0, a.length + 2);
  const first = decodeFrames(split);
  assert.equal(first.frames.length, 1);
  assert.equal(first.frames[0].payload.toString('utf8'), 'one');

  const combined = Buffer.concat([a, b]);
  const second = decodeFrames(combined);
  assert.equal(second.frames.length, 2);
  assert.equal(second.frames[1].opcode, 0x9);
});

test('decodeFrames unmasks client frames correctly', () => {
  const encoded = encodeFrame(0x1, 'hello world', true);
  const { frames } = decodeFrames(encoded);
  assert.equal(frames[0].payload.toString('utf8'), 'hello world');
});

test('decodeFrames rejects frames over the 1 MiB limit', () => {
  const header = Buffer.from([0x81, 0x7f, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x01]); // > 1 MiB
  assert.throws(() => decodeFrames(header));
});
