import test from 'node:test';
import assert from 'node:assert/strict';
import { BridgeClient } from '../../src/lib/bridge.js';

const flush = async (times = 3) => {
  for (let i = 0; i < times; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

class FakeSocket {
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.sent = [];
    this.onopen = null;
    this.onmessage = null;
    this.onclose = null;
    this.onerror = null;
    this.closeCalls = [];
  }

  open() {
    this.readyState = 1;
    if (this.onopen) this.onopen();
  }

  send(data) {
    if (this.readyState !== 1) throw new Error('socket is not open');
    this.sent.push(JSON.parse(data));
  }

  close(code = 1000, reason = '') {
    this.closeCalls.push({ code, reason });
    this.readyState = 3;
  }

  /** Simulate the node closing the connection. */
  serverClose(code = 1006, reason = '') {
    this.readyState = 3;
    if (this.onclose) this.onclose({ code, reason });
  }

  receive(obj) {
    if (this.onmessage) this.onmessage({ data: JSON.stringify(obj) });
  }
}

function makeFakeTimers() {
  let now = 0;
  let nextId = 1;
  const timeouts = new Map();
  const intervals = new Map();
  return {
    now: () => now,
    setTimer(fn, ms) {
      const id = nextId;
      nextId += 1;
      timeouts.set(id, { fn, at: now + Math.max(0, ms || 0) });
      return id;
    },
    clearTimer(id) {
      timeouts.delete(id);
    },
    setIntervalFn(fn, ms) {
      const id = nextId;
      nextId += 1;
      const period = Math.max(1, ms || 1);
      intervals.set(id, { fn, period, at: now + period });
      return id;
    },
    clearIntervalFn(id) {
      intervals.delete(id);
    },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        let next = null;
        for (const [id, entry] of timeouts) {
          if (entry.at <= target && (!next || entry.at < next[1].at)) next = [id, entry];
        }
        if (!next) break;
        now = Math.max(now, next[1].at);
        timeouts.delete(next[0]);
        next[1].fn();
      }
      now = target;
    },
    fireIntervals() {
      for (const entry of intervals.values()) entry.fn();
    },
    pendingDelays() {
      return [...timeouts.values()].map((entry) => entry.at - now).sort((a, b) => a - b);
    },
    intervalCount() {
      return intervals.size;
    },
  };
}

function makeClient(overrides = {}) {
  const sockets = [];
  const timers = makeFakeTimers();
  const statuses = [];
  const client = new BridgeClient({
    createSocket: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    },
    now: timers.now,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
    getRegisterPayload: async () => ({
      browserId: 'br_test',
      browserName: 'Google Chrome',
      browserVersion: '158.0.8127.37',
      extensionVersion: '1.0.0',
      tabs: [{ tab_id: 5, title: 'Example', url: 'https://example.com' }],
    }),
    onStatus: (status) => statuses.push(status),
    ...overrides,
  });
  return { client, sockets, timers, statuses };
}

async function registeredClient(overrides = {}) {
  const ctx = makeClient(overrides);
  ctx.client.configure({ host: '127.0.0.1', port: 47831, token: 'tok' }, { source: 'storage' });
  const socket = ctx.sockets[0];
  socket.open();
  await flush();
  socket.receive({ v: 1, type: 'register_ok', heartbeat_ms: 20000 });
  assert.equal(ctx.client.registered, true);
  return { ...ctx, socket };
}

test('configure without a token stays unconfigured and does not connect', () => {
  const { client, sockets } = makeClient();
  client.configure({ host: '127.0.0.1', port: 47831, token: '' }, { source: 'defaults' });
  assert.equal(sockets.length, 0);
  assert.equal(client.state, 'unconfigured');
  assert.match(client.statusSnapshot().last_error, /token/i);
});

test('connect sends register as the first frame and handles register_ok', async () => {
  const { client, sockets, timers, statuses } = makeClient();
  client.configure({ host: '127.0.0.1', port: 47831, token: 'tok' }, { source: 'storage' });
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].url, 'ws://127.0.0.1:47831/extension?token=tok');
  assert.equal(client.state, 'connecting');

  sockets[0].open();
  await flush();
  assert.equal(sockets[0].sent.length, 1);
  const register = sockets[0].sent[0];
  assert.equal(register.v, 1);
  assert.equal(register.type, 'register');
  assert.equal(register.browser_id, 'br_test');
  assert.equal(register.browser_name, 'Google Chrome');
  assert.equal(register.browser_version, '158.0.8127.37');
  assert.equal(register.extension_version, '1.0.0');
  assert.deepEqual(register.tabs, [{ tab_id: 5, title: 'Example', url: 'https://example.com' }]);

  sockets[0].receive({ v: 1, type: 'register_ok', heartbeat_ms: 15000 });
  assert.equal(client.registered, true);
  assert.equal(client.state, 'registered');
  assert.equal(client.heartbeatMs, 15000);
  assert.deepEqual(timers.pendingDelays(), []);
  assert.equal(timers.intervalCount(), 1);
  assert.equal(statuses.some((status) => status.state === 'registered'), true);
  assert.match(client.statusSnapshot().bridge_url, /token=\*\*\*/);
});

test('reconnects with the documented exponential backoff ladder', async () => {
  const { client, sockets, timers } = await registeredClient();
  sockets[0].serverClose(1006, 'bridge restart');
  assert.equal(client.state, 'reconnecting');
  assert.equal(client.registered, false);

  const observed = [];
  for (let i = 0; i < 7; i += 1) {
    const pending = timers.pendingDelays();
    assert.equal(pending.length, 1);
    observed.push(pending[0]);
    const before = sockets.length;
    timers.advance(pending[0]);
    await flush();
    assert.equal(sockets.length, before + 1);
    const socket = sockets[sockets.length - 1];
    assert.equal(socket.url, 'ws://127.0.0.1:47831/extension?token=tok');
    socket.serverClose(1006, 'refused');
  }
  assert.deepEqual(observed, [1000, 2000, 4000, 8000, 16000, 30000, 30000]);
});

test('a successful reconnect resets the backoff counter', async () => {
  const { client, sockets, timers } = await registeredClient();
  sockets[0].serverClose(1006, 'first');
  timers.advance(1000);
  await flush();
  const second = sockets[1];
  second.open();
  await flush();
  second.receive({ v: 1, type: 'register_ok', heartbeat_ms: 20000 });
  assert.equal(client.registered, true);
  assert.equal(client.backoff.attempt, 0);
  second.serverClose(1006, 'second');
  assert.deepEqual(timers.pendingDelays(), [1000]);
});

test('commands run sequentially per tab and concurrently across tabs', async () => {
  const { client, socket, timers } = await registeredClient();
  const starts = [];
  const resolvers = [];
  client.commandHandler = (op, params) =>
    new Promise((resolve) => {
      starts.push({ op, tab: params.tab_id });
      resolvers.push(resolve);
    });

  socket.receive({ v: 1, type: 'command', command_id: 'cmd_1', op: 'tab.snapshot', params: { tab_id: 1 } });
  socket.receive({ v: 1, type: 'command', command_id: 'cmd_2', op: 'tab.snapshot', params: { tab_id: 1 } });
  socket.receive({ v: 1, type: 'command', command_id: 'cmd_3', op: 'tab.snapshot', params: { tab_id: 2 } });
  await flush();
  assert.deepEqual(starts.map((entry) => entry.tab), [1, 2]);

  resolvers[0]({ first: true });
  await flush();
  assert.deepEqual(starts.map((entry) => entry.tab), [1, 2, 1]);
  const results = socket.sent.filter((frame) => frame.type === 'command_result');
  assert.equal(results.length, 1);
  assert.deepEqual(results[0], {
    v: 1,
    type: 'command_result',
    command_id: 'cmd_1',
    ok: true,
    result: { first: true },
  });

  // resolvers[1] belongs to the tab-2 command (cmd_3), resolvers[2] to the
  // queued second command on tab 1 (cmd_2).
  resolvers[1]({ tab2: true });
  resolvers[2]({ second: true });
  await flush();
  const finalResults = socket.sent.filter((frame) => frame.type === 'command_result');
  assert.equal(finalResults.length, 3);
  assert.equal(finalResults.find((frame) => frame.command_id === 'cmd_2').result.second, true);
  assert.equal(finalResults.find((frame) => frame.command_id === 'cmd_3').result.tab2, true);
  assert.deepEqual(timers.pendingDelays(), []);
  assert.equal(client.inflight, 0);
});

test('a hanging command is answered with a timeout error after 30 s', async () => {
  const { client, socket, timers } = await registeredClient();
  let resolveLate = null;
  client.commandHandler = () => new Promise((resolve) => { resolveLate = resolve; });
  socket.receive({ v: 1, type: 'command', command_id: 'cmd_slow', op: 'tab.wait', params: { tab_id: 3 } });
  await flush();
  timers.advance(29999);
  assert.equal(socket.sent.filter((frame) => frame.type === 'command_result').length, 0);
  timers.advance(1);
  const results = socket.sent.filter((frame) => frame.type === 'command_result');
  assert.equal(results.length, 1);
  assert.equal(results[0].ok, false);
  assert.equal(results[0].command_id, 'cmd_slow');
  assert.equal(results[0].error.code, 'timeout');

  // A late resolution must not produce a second reply.
  resolveLate({ too: 'late' });
  await flush();
  assert.equal(socket.sent.filter((frame) => frame.type === 'command_result').length, 1);
});

test('handler errors are mapped to command_result errors', async () => {
  const { socket } = await registeredClient({
    commandHandler: async () => {
      const err = new Error('no such tab');
      err.code = 'tab_not_found';
      throw err;
    },
  });
  socket.receive({ v: 1, type: 'command', command_id: 'cmd_err', op: 'tab.snapshot', params: { tab_id: 9 } });
  await flush();
  const result = socket.sent.find((frame) => frame.command_id === 'cmd_err');
  assert.equal(result.ok, false);
  assert.deepEqual(result.error, { code: 'tab_not_found', message: 'no such tab' });
});

test('invalid commands with a command_id get a bad_request reply', async () => {
  const { socket } = await registeredClient();
  socket.receive({ v: 1, type: 'command', command_id: 'cmd_bad', op: 7 });
  await flush();
  const result = socket.sent.find((frame) => frame.command_id === 'cmd_bad');
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'bad_request');

  const sentBefore = socket.sent.length;
  socket.receive({ v: 1, type: 'command', op: 'tab.list' }); // no command_id: cannot reply
  await flush();
  assert.equal(socket.sent.length, sentBefore);
});

test('ping frames are answered with pong and unknown frames are ignored', async () => {
  const { socket } = await registeredClient();
  socket.receive({ v: 1, type: 'ping', nonce: 'abc' });
  socket.receive({ v: 1, type: 'something_unknown', payload: 1 });
  await flush();
  const pong = socket.sent.find((frame) => frame.type === 'pong');
  assert.deepEqual(pong, { v: 1, type: 'pong', nonce: 'abc' });
});

test('heartbeat sends pings and reconnects after 60 s of silence', async () => {
  const { client, sockets, timers } = await registeredClient();
  const socket = sockets[0];
  assert.equal(timers.intervalCount(), 1);

  timers.advance(20000);
  timers.fireIntervals();
  const ping = socket.sent.find((frame) => frame.type === 'ping');
  assert.equal(ping.nonce, '20000');

  timers.advance(40000);
  timers.fireIntervals();
  assert.equal(client.state, 'reconnecting');
  assert.equal(client.registered, false);
  assert.deepEqual(timers.pendingDelays(), [1000]);
});

test('browser events are only emitted after registration', async () => {
  const { client, sockets } = makeClient();
  client.configure({ host: '127.0.0.1', port: 47831, token: 'tok' }, { source: 'storage' });
  const socket = sockets[0];
  assert.equal(client.emitBrowserEvent('tab_created', { tab: { tab_id: 1 } }), false);
  socket.open();
  await flush();
  socket.receive({ v: 1, type: 'register_ok', heartbeat_ms: 20000 });
  assert.equal(client.emitBrowserEvent('tab_created', { tab: { tab_id: 1 } }), true);
  const event = socket.sent.find((frame) => frame.type === 'browser_event');
  assert.equal(event.event, 'tab_created');
  assert.equal(event.tab.tab_id, 1);
  assert.equal(event.browser_id, 'br_test');
});

test('test-mode log frames are only sent when enabled', async () => {
  const { client, socket } = await registeredClient();
  assert.equal(client.sendLog('info', 'hidden'), false);
  client.testMode = true;
  assert.equal(client.sendLog('info', 'visible', { a: 1 }), true);
  const log = socket.sent.find((frame) => frame.type === 'log');
  assert.equal(log.message, 'visible');
  assert.deepEqual(log.data, { a: 1 });
});

test('forceReconnect drops the socket and connects again immediately', async () => {
  const { client, sockets } = await registeredClient();
  client.forceReconnect();
  assert.equal(client.registered, false);
  assert.equal(sockets.length, 2);
  assert.equal(sockets[0].closeCalls.length, 1);
});

test('waitUntil resolves when the predicate becomes true', async () => {
  const { client, sockets, timers } = makeClient();
  client.configure({ host: '127.0.0.1', port: 47831, token: 'tok' }, { source: 'storage' });
  const socket = sockets[0];
  const waiting = client.waitUntil(() => client.registered, 2000);
  socket.open();
  await flush();
  socket.receive({ v: 1, type: 'register_ok', heartbeat_ms: 20000 });
  timers.advance(50);
  const result = await waiting;
  assert.equal(result.ok, true);
});

test('waitUntil resolves unsuccessfully on timeout', async () => {
  const { client, timers } = makeClient();
  client.configure({ host: '127.0.0.1', port: 47831, token: 'tok' }, { source: 'storage' });
  const waiting = client.waitUntil(() => client.registered, 300);
  timers.advance(350);
  const result = await waiting;
  assert.equal(result.ok, false);
});
