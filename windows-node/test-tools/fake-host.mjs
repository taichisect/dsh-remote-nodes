#!/usr/bin/env node
/**
 * Self-contained fake DSH Host for protocol tests of DshRemoteNode --test-headless.
 *
 * It runs a plain node:http server with an RFC6455 WebSocket upgrade on
 * /remote-nodes/channel (no external dependencies), accepts pair mode with a
 * fixed pairing code, issues node credentials, then reconnects with the node in
 * register mode and drives every shell/fs/desktop/node op required by the
 * contract, including a disconnect/reconnect probe replay round.
 *
 * Usage:
 *   node fake-host.mjs --port 47899 --pair-code ABCD-EFGH \
 *        --out build/e2e/windows-node/protocol-test \
 *        --win-workdir '<a writable Windows directory, e.g. C:\Temp\dsh-test\work>'
 *
 * Exit code 0 when every step passed, 1 otherwise. Writes <out>/result.json and
 * <out>/desktop.png (the screenshot captured by the node).
 */
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

// ---------------------------------------------------------------- args

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      out[key] = next;
      i++;
    } else {
      out[key] = true;
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const outDir = path.resolve(args.out || 'build/e2e/windows-node/protocol-test');
const port = Number(args.port || 47899);
const pairCode = String(args['pair-code'] || 'ABCD-EFGH').toUpperCase();
const winWorkDir = String(args['win-workdir'] || 'C:\\Temp\\dsh-test\\work');
const overallTimeoutMs = Number(args.timeout || 180000);

fs.mkdirSync(outDir, { recursive: true });

const instanceId = 'inst_' + crypto.randomBytes(8).toString('hex');
const nodeId = 'node_' + crypto.randomBytes(8).toString('hex');
const token = crypto.randomBytes(24).toString('base64url');
const sessionId = 'session_fake_' + crypto.randomBytes(6).toString('hex');

const steps = [];
const notifies = [];
const failures = [];

function check(name, condition, detail) {
  const ok = !!condition;
  const step = { name, ok, detail: detail === undefined ? null : detail };
  steps.push(step);
  if (!ok) {
    failures.push(step);
    console.error(`FAIL ${name}${detail !== undefined ? ' :: ' + JSON.stringify(detail) : ''}`);
  } else {
    console.log(`ok   ${name}`);
  }
  return ok;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- websocket server

function wsAccept(key) {
  return crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
}

function encodeFrame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

/** Parse one client frame; client frames are always masked. Returns null when incomplete. */
function decodeFrame(buf) {
  if (buf.length < 2) return null;
  const fin = (buf[0] & 0x80) !== 0;
  const opcode = buf[0] & 0x0f;
  const masked = (buf[1] & 0x80) !== 0;
  let len = buf[1] & 0x7f;
  let offset = 2;
  if (len === 126) {
    if (buf.length < 4) return null;
    len = buf.readUInt16BE(2);
    offset = 4;
  } else if (len === 127) {
    if (buf.length < 10) return null;
    len = Number(buf.readBigUInt64BE(2));
    offset = 10;
  }
  let mask = null;
  if (masked) {
    if (buf.length < offset + 4) return null;
    mask = buf.subarray(offset, offset + 4);
    offset += 4;
  }
  if (buf.length < offset + len) return null;
  let payload = Buffer.from(buf.subarray(offset, offset + len));
  if (mask) {
    for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
  }
  return { fin, opcode, payload, consumed: offset + len };
}

class Conn {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.messages = [];
    this.closed = false;
    this.onmessage = null;
    this.onclose = null;
    this.textFragments = [];
    socket.on('data', (d) => this._onData(d));
    socket.on('close', () => this._closed());
    socket.on('error', () => this._closed());
  }

  _closed() {
    if (this.closed) return;
    this.closed = true;
    try {
      this.onclose?.();
    } catch {
      /* ignore */
    }
  }

  _onData(data) {
    this.buffer = Buffer.concat([this.buffer, data]);
    for (;;) {
      const frame = decodeFrame(this.buffer);
      if (!frame) return;
      this.buffer = this.buffer.subarray(frame.consumed);
      if (frame.opcode === 0x8) {
        const code = frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : 1000;
        const reason = frame.payload.length > 2 ? frame.payload.subarray(2).toString('utf8') : '';
        this.closeCode = code;
        this.closeReason = reason;
        this._sendRaw(0x8, frame.payload.subarray(0, 2));
        this.socket.end();
        this._closed();
        return;
      }
      if (frame.opcode === 0x9) {
        this._sendRaw(0xa, frame.payload);
        continue;
      }
      if (frame.opcode === 0xa) continue;
      if (frame.opcode === 0x0 || frame.opcode === 0x1) {
        this.textFragments.push(frame.payload);
        if (!frame.fin) continue;
        const text = Buffer.concat(this.textFragments).toString('utf8');
        this.textFragments = [];
        let msg;
        try {
          msg = JSON.parse(text);
        } catch {
          continue;
        }
        this.onmessage?.(msg);
      }
    }
  }

  _sendRaw(opcode, payload) {
    try {
      this.socket.write(encodeFrame(opcode, payload));
    } catch {
      /* ignore */
    }
  }

  send(obj) {
    this._sendRaw(0x1, Buffer.from(JSON.stringify(obj), 'utf8'));
  }

  close(code = 1000, reason = '') {
    const payload = Buffer.alloc(2 + Buffer.byteLength(reason));
    payload.writeUInt16BE(code, 0);
    payload.write(reason, 2, 'utf8');
    this._sendRaw(0x8, payload);
    this.closeSent = true;
    setTimeout(() => {
      try {
        this.socket.end();
      } catch {
        /* ignore */
      }
      this._closed();
    }, 100);
  }
}

const connections = [];
const connWaiters = [];
let currentConn = null;
const waiters = [];

function onNewConnection(conn) {
  currentConn = conn;
  conn.onmessage = (msg) => dispatchMessage(msg);
  conn.onclose = () => {
    try {
      connClosed?.(conn);
    } catch {
      /* ignore */
    }
  };
  if (connWaiters.length > 0) connWaiters.shift()(conn);
  else connections.push(conn);
}

let connClosed = null;

function nextConnection(timeoutMs = 60000, label = 'connection') {
  if (connections.length > 0) return Promise.resolve(connections.shift());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${label}`)), timeoutMs);
    connWaiters.push((c) => {
      clearTimeout(timer);
      resolve(c);
    });
  });
}

function dispatchMessage(msg) {
  if (msg.type === 'notify') {
    notifies.push(msg);
    return;
  }
  if (!currentConn) return;
  currentConn.messages.push(msg);
  pump();
}

function pump() {
  if (!currentConn) return;
  for (let i = 0; i < waiters.length; i++) {
    const w = waiters[i];
    const idx = currentConn.messages.findIndex(w.predicate);
    if (idx >= 0) {
      const [msg] = currentConn.messages.splice(idx, 1);
      waiters.splice(i, 1);
      w.resolve(msg);
      return pump();
    }
  }
}

function waitFor(predicate, timeoutMs, label) {
  const onCurrent = currentConn ? currentConn.messages.findIndex(predicate) : -1;
  if (onCurrent >= 0) {
    return Promise.resolve(currentConn.messages.splice(onCurrent, 1)[0]);
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const idx = waiters.findIndex((w) => w.timer === timer);
      if (idx >= 0) waiters.splice(idx, 1);
      reject(new Error(`timeout waiting for ${label}`));
    }, timeoutMs);
    waiters.push({ predicate, resolve: (m) => { clearTimeout(timer); resolve(m); }, timer });
  });
}

const server = http.createServer((req, res) => {
  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('not found');
});

server.on('upgrade', (req, socket) => {
  if (!String(req.url || '').startsWith('/remote-nodes/channel')) {
    socket.destroy();
    return;
  }
  const key = req.headers['sec-websocket-key'];
  if (!key) {
    socket.destroy();
    return;
  }
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${wsAccept(key)}\r\n\r\n`,
  );
  onNewConnection(new Conn(socket));
});

// ---------------------------------------------------------------- protocol helpers

let seq = 0;

function sendProbe(requestIds) {
  currentConn.send({ v: 1, type: 'probe', request_ids: requestIds });
  return waitFor((m) => m.type === 'probe_result', 20000, 'probe_result');
}

function sendPing(nonce) {
  currentConn.send({ v: 1, type: 'ping', nonce });
  return waitFor((m) => m.type === 'pong' && m.nonce === nonce, 10000, 'pong');
}

async function request(op, params, opts = {}) {
  const requestId = opts.requestId || `req_test_${++seq}_${crypto.randomBytes(3).toString('hex')}`;
  const waiter = waitFor(
    (m) => m.type === 'result' && m.request_id === requestId,
    opts.timeoutMs || 90000,
    `${op} result`,
  );
  currentConn.send({
    v: 1,
    type: 'request',
    request_id: requestId,
    dsh_session_id: opts.sessionId || sessionId,
    op,
    params: params || {},
    deadline_ms: opts.deadlineMs || 120000,
  });
  const reply = await waiter;
  return { requestId, ok: reply.ok, result: reply.result, error: reply.error, raw: reply };
}

function okResult(reply, label) {
  if (!reply.ok) {
    check(label || 'op.ok', false, { error: reply.error, raw: reply.raw });
    return null;
  }
  return reply.result;
}

async function expectHello(conn, expectedMode) {
  const hello = await waitFor((m) => m.type === 'hello', 20000, 'hello');
  check(`hello.${expectedMode}.v`, hello.v === 1, hello.v);
  check(`hello.${expectedMode}.mode`, hello.mode === expectedMode, hello.mode);
  check(`hello.${expectedMode}.node_run_id`, typeof hello.node_run_id === 'string' && hello.node_run_id.startsWith('run_'), hello.node_run_id);
  check(`hello.${expectedMode}.app`, typeof hello.app === 'string' && hello.app.startsWith('DshRemoteNode/'), hello.app);
  check(`hello.${expectedMode}.os`, typeof hello.os === 'string' && hello.os.startsWith('Windows'), hello.os);
  check(`hello.${expectedMode}.name`, typeof hello.name === 'string' && hello.name.length > 0, hello.name);
  check(`hello.${expectedMode}.capabilities`,
    Array.isArray(hello.capabilities) &&
    ['shell', 'fs', 'browser', 'desktop'].every((c) => hello.capabilities.includes(c)),
    hello.capabilities);
  check(`hello.${expectedMode}.browser.bridge_port`,
    hello.browser && typeof hello.browser.bridge_port === 'number' && hello.browser.bridge_port > 0,
    hello.browser);
  check(`hello.${expectedMode}.elevated`, typeof hello.elevated === 'boolean', hello.elevated);
  return hello;
}

function helloOkPayload(includeToken) {
  const payload = {
    v: 1,
    type: 'hello_ok',
    instance_id: instanceId,
    node_id: nodeId,
    heartbeat_ms: 20000,
    new_run: true,
  };
  if (includeToken) payload.token = token;
  return payload;
}

async function closeAndWait(conn, code, reason) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 5000);
    conn.onclose = () => {
      clearTimeout(timer);
      resolve();
    };
    conn.close(code, reason);
  });
}

// ---------------------------------------------------------------- PNG analysis

function analyzePng(buf) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (buf.length < 8 || !buf.subarray(0, 8).equals(signature)) return { valid: false, reason: 'bad signature' };
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idat = [];
  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const data = buf.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === 'IDAT') {
      idat.push(Buffer.from(data));
    } else if (type === 'IEND') {
      break;
    }
    offset += 12 + length;
  }
  if (!width || !height) return { valid: false, reason: 'no IHDR' };
  const result = { valid: true, width, height, bitDepth, colorType, meanLuma: null, maxChannel: null, sampled: 0 };
  try {
    const bytesPerPixel = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 0 ? 1 : 0;
    if (bitDepth === 8 && bytesPerPixel > 0 && idat.length > 0) {
      const raw = zlib.inflateSync(Buffer.concat(idat));
      const rowLength = width * bytesPerPixel;
      const stride = rowLength + 1;
      const pixels = Buffer.alloc(height * rowLength);
      let prevRow = Buffer.alloc(rowLength);
      for (let y = 0; y < height; y++) {
        const filterType = raw[y * stride];
        const line = raw.subarray(y * stride + 1, y * stride + 1 + rowLength);
        const out = pixels.subarray(y * rowLength, (y + 1) * rowLength);
        for (let x = 0; x < rowLength; x++) {
          const left = x >= bytesPerPixel ? out[x - bytesPerPixel] : 0;
          const up = prevRow[x];
          const upLeft = x >= bytesPerPixel ? prevRow[x - bytesPerPixel] : 0;
          let value = line[x];
          if (filterType === 1) value = (value + left) & 0xff;
          else if (filterType === 2) value = (value + up) & 0xff;
          else if (filterType === 3) value = (value + ((left + up) >> 1)) & 0xff;
          else if (filterType === 4) {
            const p = left + up - upLeft;
            const pa = Math.abs(p - left);
            const pb = Math.abs(p - up);
            const pc = Math.abs(p - upLeft);
            const pred = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
            value = (value + pred) & 0xff;
          }
          out[x] = value;
        }
        prevRow = out;
      }
      let sum = 0;
      let count = 0;
      let max = 0;
      const stepY = Math.max(1, Math.floor(height / 200));
      const stepX = Math.max(1, Math.floor(width / 200));
      for (let y = 0; y < height; y += stepY) {
        for (let x = 0; x < width; x += stepX) {
          const p = (y * width + x) * bytesPerPixel;
          const r = pixels[p];
          const g = pixels[p + 1] ?? r;
          const b = pixels[p + 2] ?? r;
          sum += 0.2126 * r + 0.7152 * g + 0.0722 * b;
          max = Math.max(max, r, g, b);
          count++;
        }
      }
      result.meanLuma = count ? sum / count : 0;
      result.maxChannel = max;
      result.sampled = count;
    }
  } catch (err) {
    result.decodeError = String(err && err.message ? err.message : err);
  }
  return result;
}

// ---------------------------------------------------------------- test suite

function checkScreen(screenshot, label) {
  check(`${label}.data_b64`, typeof screenshot.data_b64 === 'string' && screenshot.data_b64.length > 1000,
    screenshot.data_b64 ? screenshot.data_b64.length : null);
  check(`${label}.media_type`, screenshot.media_type === 'image/png', screenshot.media_type);
  check(`${label}.dimensions`, typeof screenshot.width === 'number' && typeof screenshot.height === 'number' &&
    screenshot.width >= 1024 && screenshot.height >= 768, { w: screenshot.width, h: screenshot.height });
  if (typeof screenshot.data_b64 !== 'string') return null;
  const png = Buffer.from(screenshot.data_b64, 'base64');
  const pngPath = path.join(outDir, 'desktop.png');
  fs.writeFileSync(pngPath, png);
  const info = analyzePng(png);
  check(`${label}.png.valid`, info.valid, info);
  check(`${label}.png.size`, info.valid && info.width === screenshot.width && info.height === screenshot.height,
    info.valid ? { w: info.width, h: info.height, reported: [screenshot.width, screenshot.height] } : info);
  check(`${label}.png.non_black`, info.valid && info.meanLuma !== null && info.meanLuma > 3 && info.maxChannel > 32,
    info.valid ? { meanLuma: info.meanLuma, maxChannel: info.maxChannel } : info);
  return info;
}

async function runSuite(conn, hello) {
  // Give the node a moment; also exercise server-initiated heartbeat.
  const pingNonce = 'nonce-' + Date.now();
  const pong = await sendPing(pingNonce);
  check('ping.pong', pong.type === 'pong' && pong.nonce === pingNonce, pong.nonce);

  currentConn.send({ v: 1, type: 'host_state', pending_requests: 1, sessions: [sessionId], server_time_ms: Date.now() });

  // Make sure the Windows-side working directory exists (the fs pool creates it).
  await request('fs.mkdir', { path: winWorkDir, recursive: true });

  // ---- node.info
  let reply = await request('node.info', {});
  let info = okResult(reply, 'node.info.ok');
  if (info) {
    check('node.info.node_id', info.node_id === nodeId, info.node_id);
    check('node.info.node_run_id', info.node_run_id === hello.node_run_id, info.node_run_id);
    check('node.info.app_version', info.app_version === '1.0.0', info.app_version);
    check('node.info.capabilities',
      Array.isArray(info.capabilities) && info.capabilities.includes('shell') && info.capabilities.includes('desktop'),
      info.capabilities);
    check('node.info.browser', info.browser && typeof info.browser.extension_connected === 'boolean', info.browser);
    check('node.info.tray_state', typeof info.tray_state === 'string', info.tray_state);
    check('node.info.elevated', typeof info.elevated === 'boolean', info.elevated);
  }

  // ---- shell.open
  let openReply = await request('shell.open', { cwd: winWorkDir, title: 'fake-host shell' });
  let shell = okResult(openReply, 'shell.open.ok');
  let shellId = shell && shell.shell_id;
  if (shell) {
    check('shell.open.shell_id', typeof shell.shell_id === 'string' && /^sh_/.test(shell.shell_id), shell.shell_id);
    check('shell.open.shell_kind', shell.shell_kind === 'cmd', shell.shell_kind);
    check('shell.open.cwd', shell.cwd === winWorkDir, shell.cwd);
    check('shell.open.title', shell.title === 'fake-host shell', shell.title);
  }

  if (shellId) {
    // ---- shell.exec completed
    reply = await request('shell.exec', { shell_id: shellId, command: 'echo DSHNODE_FAKE_HELLO', wait_ms: 15000 });
    let exec = okResult(reply, 'shell.exec.echo.ok');
    if (exec) {
      check('shell.exec.echo.status', exec.status === 'completed', exec.status);
      check('shell.exec.echo.exit_code', exec.exit_code === 0, exec.exit_code);
      check('shell.exec.echo.output', typeof exec.output === 'string' && exec.output.includes('DSHNODE_FAKE_HELLO'),
        exec.output);
      check('shell.exec.echo.request_id', exec.request_id === reply.requestId, exec.request_id);
    }

    // ---- long-running command: exec returns running
    const longReply = await request('shell.exec', {
      shell_id: shellId,
      command: 'ping -n 8 127.0.0.1',
      wait_ms: 900,
    });
    const longExec = okResult(longReply, 'shell.exec.long.ok');
    let longRequestId = null;
    if (longExec) {
      check('shell.exec.long.status', longExec.status === 'running', longExec.status);
      longRequestId = longExec.request_id || longReply.requestId;
      check('shell.exec.long.request_id', !!longRequestId, longExec.request_id);
    }

    // shell.read while running: must not error and must report running
    reply = await request('shell.read', { shell_id: shellId, max_bytes: 65536 });
    const readRunning = okResult(reply, 'shell.read.running.ok');
    if (readRunning) {
      check('shell.read.running.status', readRunning.status === 'running', readRunning.status);
      check('shell.read.running.data', typeof readRunning.data === 'string', typeof readRunning.data);
      check('shell.read.running.unread_bytes', typeof readRunning.unread_bytes === 'number', readRunning.unread_bytes);
    }

    // shell.write to the running shell (stdin delivered, buffered by cmd.exe)
    reply = await request('shell.write', { shell_id: shellId, data: 'REM fake host stdin write', newline: true });
    const writeResult = okResult(reply, 'shell.write.ok');
    if (writeResult) check('shell.write.written', typeof writeResult.written === 'number' && writeResult.written > 0,
      writeResult.written);

    // shell.result until the long command completes
    let longDone = null;
    for (let i = 0; i < 80; i++) {
      reply = await request('shell.result', { shell_id: shellId });
      const res = okResult(reply, 'shell.result.poll.ok');
      if (res && res.status !== 'running') {
        longDone = res;
        break;
      }
      await sleep(400);
    }
    if (longDone) {
      check('shell.result.long.status', longDone.status === 'completed', longDone.status);
      check('shell.result.long.exit_code', longDone.exit_code === 0, longDone.exit_code);
      check('shell.result.long.request_id', longDone.request_id === longRequestId, longDone.request_id);
      check('shell.result.long.started_at', typeof longDone.started_at === 'string', longDone.started_at);
      check('shell.result.long.ended_at', typeof longDone.ended_at === 'string', longDone.ended_at);
    } else {
      check('shell.result.long.completed', false, 'long command did not complete in time');
    }

    // shell.read after completion returns remaining output
    reply = await request('shell.read', { shell_id: shellId, max_bytes: 65536 });
    const readAfter = okResult(reply, 'shell.read.after.ok');
    if (readAfter) check('shell.read.after.returns', typeof readAfter.data === 'string', readAfter.data);

    // ---- result cache + probe replay (single execution)
    const cacheFile = winWorkDir + '\\cache-test.txt';
    await request('fs.delete', { path: cacheFile }).catch(() => {});
    const cacheReply = await request('shell.exec', { shell_id: shellId, command: `echo CACHE >> "${cacheFile}"`, wait_ms: 15000 });
    const cacheExec = okResult(cacheReply, 'shell.exec.cache.ok');
    if (cacheExec) check('shell.exec.cache.status', cacheExec.status === 'completed', cacheExec.status);
    const cachedId = cacheReply.requestId;

    let probe = await sendProbe([cachedId, 'req_never_seen_1']);
    check('probe.results.cached', Array.isArray(probe.results) && probe.results.some((r) => r.request_id === cachedId && r.ok === true),
      probe.results);
    check('probe.unknown', Array.isArray(probe.unknown) && probe.unknown.includes('req_never_seen_1'), probe.unknown);

    // Replaying the same request_id must return the cache and not execute again.
    currentConn.send({
      v: 1,
      type: 'request',
      request_id: cachedId,
      dsh_session_id: sessionId,
      op: 'shell.exec',
      params: { shell_id: shellId, command: `echo CACHE >> "${cacheFile}"`, wait_ms: 15000 },
      deadline_ms: 120000,
    });
    const replay = await waitFor((m) => m.type === 'result' && m.request_id === cachedId, 20000, 'replayed result');
    check('replay.result.cached', replay.ok === true, replay.error);
    reply = await request('fs.read', { path: cacheFile });
    const cacheContent = okResult(reply, 'fs.read.cache.ok');
    if (cacheContent) {
      check('replay.no_reexecution', cacheContent.data.trim().split(/\r?\n/).length === 1, cacheContent.data);
    }

    // ---- fs.* operations
    const fsDir = winWorkDir;
    reply = await request('fs.write', {
      path: fsDir + '\\fs-test.txt',
      data: 'hello fs\nsecond line\n',
      create_dirs: true,
    });
    let fsWrite = okResult(reply, 'fs.write.ok');
    if (fsWrite) check('fs.write.bytes', fsWrite.bytes_written > 0, fsWrite.bytes_written);

    reply = await request('fs.read', { path: fsDir + '\\fs-test.txt' });
    let fsRead = okResult(reply, 'fs.read.ok');
    if (fsRead) {
      check('fs.read.data', fsRead.data === 'hello fs\nsecond line\n', fsRead.data);
      check('fs.read.eof', fsRead.eof === true, fsRead.eof);
      check('fs.read.size', fsRead.size === Buffer.byteLength('hello fs\nsecond line\n'), fsRead.size);
      check('fs.read.encoding', fsRead.encoding === 'utf-8', fsRead.encoding);
    }

    reply = await request('fs.write', { path: fsDir + '\\fs-test.txt', data: 'third line\n', append: true });
    fsWrite = okResult(reply, 'fs.write.append.ok');
    reply = await request('fs.read', { path: fsDir + '\\fs-test.txt', offset: 10, max_bytes: 8 });
    const partial = okResult(reply, 'fs.read.offset.ok');
    if (partial) check('fs.read.offset.data', typeof partial.data === 'string' && partial.data.length > 0, partial.data);

    reply = await request('fs.list', { path: fsDir });
    const fsList = okResult(reply, 'fs.list.ok');
    if (fsList) {
      check('fs.list.entries', Array.isArray(fsList.entries), typeof fsList.entries);
      const fileEntry = (fsList.entries || []).find((e) => e.name === 'fs-test.txt');
      check('fs.list.file_entry', !!fileEntry && fileEntry.type === 'file' && fileEntry.size > 0, fileEntry);
    }

    reply = await request('fs.stat', { path: fsDir + '\\fs-test.txt' });
    const fsStat = okResult(reply, 'fs.stat.ok');
    if (fsStat) {
      check('fs.stat.type', fsStat.type === 'file', fsStat.type);
      check('fs.stat.size', fsStat.size === Buffer.byteLength('hello fs\nsecond line\nthird line\n'), fsStat.size);
      check('fs.stat.mtime_ms', typeof fsStat.mtime_ms === 'number' && fsStat.mtime_ms > 0, fsStat.mtime_ms);
    }

    reply = await request('fs.mkdir', { path: fsDir + '\\subdir\\nested', recursive: true });
    const mkdir = okResult(reply, 'fs.mkdir.ok');
    if (mkdir) check('fs.mkdir.created', mkdir.created === true, mkdir.created);

    reply = await request('fs.write', { path: fsDir + '\\subdir\\search-me.txt', data: 'needle in haystack\n' });
    okResult(reply, 'fs.write.search.ok');
    reply = await request('fs.search', { path: fsDir, pattern: 'needle', glob: '*.txt' });
    const search = okResult(reply, 'fs.search.ok');
    if (search) {
      check('fs.search.matches', Array.isArray(search.matches) && search.matches.length >= 1, search.matches);
      if (Array.isArray(search.matches) && search.matches.length > 0) {
        check('fs.search.line', typeof search.matches[0].line === 'number', search.matches[0].line);
        check('fs.search.path', typeof search.matches[0].path === 'string', search.matches[0].path);
      }
    }

    reply = await request('fs.move', { from: fsDir + '\\subdir\\search-me.txt', to: fsDir + '\\moved.txt', overwrite: true });
    okResult(reply, 'fs.move.ok');
    reply = await request('fs.stat', { path: fsDir + '\\moved.txt' });
    const movedStat = okResult(reply, 'fs.stat.moved.ok');
    if (movedStat) check('fs.move.exists', movedStat.type === 'file', movedStat.type);

    reply = await request('fs.delete', { path: fsDir + '\\subdir', recursive: true });
    const deleted = okResult(reply, 'fs.delete.ok');
    if (deleted) check('fs.delete.deleted', deleted.deleted === true, deleted.deleted);
    reply = await request('fs.stat', { path: fsDir + '\\subdir' });
    check('fs.delete.gone', reply.ok === false && reply.error && ['not_found', 'io_error'].includes(reply.error.code),
      reply.error);

    // ---- desktop
    reply = await request('desktop.state', {});
    const dstate = okResult(reply, 'desktop.state.ok');
    if (dstate) {
      check('desktop.state.session_locked', typeof dstate.session_locked === 'boolean', dstate.session_locked);
      check('desktop.state.session_id', typeof dstate.session_id === 'number', dstate.session_id);
      check('desktop.state.dpi_scale', typeof dstate.dpi_scale === 'number' && dstate.dpi_scale > 0, dstate.dpi_scale);
    }

    reply = await request('desktop.windows', {});
    const windows = okResult(reply, 'desktop.windows.ok');
    if (windows) {
      check('desktop.windows.array', Array.isArray(windows.windows), typeof windows.windows);
      check('desktop.windows.count', windows.windows.length > 0, windows.windows.length);
      if (windows.windows.length > 0) {
        const first = windows.windows[0];
        check('desktop.windows.shape',
          typeof first.hwnd === 'number' && typeof first.title === 'string' && typeof first.class === 'string' &&
          first.rect && typeof first.rect.x === 'number', first);
      }
    }

    reply = await request('desktop.screenshot', { format: 'png' });
    const screenshot = okResult(reply, 'desktop.screenshot.ok');
    const pngInfo = screenshot ? checkScreen(screenshot, 'desktop.screenshot') : null;

    // A single pointer move exercises SendInput; no clicks/typing so the user's
    // desktop is not disturbed.
    reply = await request('desktop.move', { x: 640, y: 360 });
    const moved = okResult(reply, 'desktop.move.ok');
    if (moved) check('desktop.move.moved', moved.moved === true, moved.moved);

    // ---- browser (no extension expected)
    reply = await request('browser.status', {});
    const browserStatus = okResult(reply, 'browser.status.ok');
    if (browserStatus) {
      check('browser.status.extension_connected', typeof browserStatus.extension_connected === 'boolean',
        browserStatus.extension_connected);
      check('browser.status.browsers', Array.isArray(browserStatus.browsers), typeof browserStatus.browsers);
      check('browser.status.bridge_port', typeof browserStatus.bridge_port === 'number' && browserStatus.bridge_port > 0,
        browserStatus.bridge_port);
    }

    // ---- node.resources
    reply = await request('node.resources', {});
    const resources = okResult(reply, 'node.resources.ok');
    if (resources) {
      check('node.resources.shells', Array.isArray(resources.shells), typeof resources.shells);
      check('node.resources.desktop_lock', resources.desktop_lock && typeof resources.desktop_lock.held === 'boolean',
        resources.desktop_lock);
      check('node.resources.sessions', Array.isArray(resources.sessions), typeof resources.sessions);
    }

    // ---- shell.close
    reply = await request('shell.close', { shell_id: shellId });
    const closed = okResult(reply, 'shell.close.ok');
    if (closed) check('shell.close.closed', closed.closed === true, closed.closed);
    reply = await request('shell.read', { shell_id: shellId });
    check('shell.close.gone', reply.ok === false && reply.error && reply.error.code === 'shell_not_found', reply.error);

    // record data used by the reconnect phase
    return { cachedId, pngInfo };
  }
  return { cachedId: null, pngInfo: null };
}

// ---------------------------------------------------------------- main

let exiting = false;
function finish(code) {
  if (exiting) return;
  exiting = true;
  const ok = failures.length === 0 && code === 0;
  const report = {
    ok,
    server: { instance_id: instanceId, node_id: nodeId, port, pair_code: pairCode },
    started_at: new Date().toISOString(),
    finished_at: new Date().toISOString(),
    steps,
    failures,
    notifies: notifies.slice(0, 200),
    notify_kinds: [...new Set(notifies.map((n) => n.kind))],
  };
  fs.writeFileSync(path.join(outDir, 'result.json'), JSON.stringify(report, null, 2));
  console.log(`\n${ok ? 'PASS' : 'FAIL'}: ${steps.length - failures.length}/${steps.length} protocol steps passed`);
  if (failures.length > 0) console.error('failures:', failures.map((f) => f.name).join(', '));
  setTimeout(() => {
    try {
      server.close();
    } catch {
      /* ignore */
    }
    process.exit(ok ? 0 : 1);
  }, 200);
}

async function main() {
  const timer = setTimeout(() => {
    check('overall.timeout', false, `${overallTimeoutMs}ms`);
    finish(1);
  }, overallTimeoutMs);

  await new Promise((resolve) => server.listen(port, '0.0.0.0', resolve));
  console.log(`fake-host listening on 0.0.0.0:${port} (pair code ${pairCode}), out=${outDir}`);

  // 1. pair mode connection
  const pairConn = await nextConnection(60000, 'pair connection');
  const pairHello = await expectHello(pairConn, 'pair');
  check('pair.hello.pairing_code', pairHello.pairing_code === pairCode, pairHello.pairing_code);
  pairConn.send(helloOkPayload(true));
  await closeAndWait(pairConn, 1000, 'pair complete');
  check('pair.handshake.complete', true);

  // 2. register mode connection
  const regConn = await nextConnection(60000, 'register connection');
  const regHello = await expectHello(regConn, 'register');
  check('register.hello.node_id', regHello.node_id === nodeId, regHello.node_id);
  check('register.hello.token', regHello.token === token, 'token mismatch');
  check('register.hello.instance_id', regHello.instance_id === instanceId, regHello.instance_id);
  check('register.hello.node_run_id', regHello.node_run_id === pairHello.node_run_id, regHello.node_run_id);
  regConn.send(helloOkPayload(false));
  await sleep(100);

  const suiteData = await runSuite(regConn, regHello);

  // 3. disconnect/reconnect continuity
  await closeAndWait(regConn, 1000, 'simulate-disconnect');
  console.log('closed first register connection; waiting for node reconnect');
  const regConn2 = await nextConnection(60000, 'reconnect connection');
  const regHello2 = await expectHello(regConn2, 'register');
  check('reconnect.hello.node_run_id', regHello2.node_run_id === regHello.node_run_id, regHello2.node_run_id);
  regConn2.send(helloOkPayload(false));
  await sleep(100);

  if (suiteData.cachedId) {
    const probe = await sendProbe([suiteData.cachedId, 'req_never_seen_2']);
    check('reconnect.probe.cached', Array.isArray(probe.results) &&
      probe.results.some((r) => r.request_id === suiteData.cachedId && r.ok === true), probe.results);
    check('reconnect.probe.unknown', Array.isArray(probe.unknown) && probe.unknown.includes('req_never_seen_2'),
      probe.unknown);
  }
  // request replay after reconnect
  const replay2 = await request('node.info', {}, { requestId: 'req_after_reconnect' });
  check('reconnect.request.ok', replay2.ok === true, replay2.error);

  // shell still works after reconnect
  const reopen = await request('shell.open', { cwd: winWorkDir, title: 'after-reconnect' });
  const reopened = okResult(reopen, 'reconnect.shell.open.ok');
  if (reopened) {
    const exec2 = await request('shell.exec', { shell_id: reopened.shell_id, command: 'echo AFTER_RECONNECT', wait_ms: 15000 });
    const exec2Result = okResult(exec2, 'reconnect.shell.exec.ok');
    if (exec2Result) {
      check('reconnect.shell.exec.output',
        exec2Result.status === 'completed' && String(exec2Result.output || '').includes('AFTER_RECONNECT'),
        exec2Result);
    }
    const close2 = await request('shell.close', { shell_id: reopened.shell_id });
    check('reconnect.shell.close.ok', close2.ok === true, close2.error);
  }

  check('notify.received', notifies.length > 0, notifies.length);
  check('notify.state_changed', notifies.some((n) => n.kind === 'state_changed'), [...new Set(notifies.map((n) => n.kind))]);
  check('notify.shell_state', notifies.some((n) => n.kind === 'shell_state'), [...new Set(notifies.map((n) => n.kind))]);

  // 4. ask the node to exit by closing with the test-done reason
  regConn2.close(1000, 'test-done');
  await sleep(1500);
  clearTimeout(timer);
  finish(0);
}

main().catch((err) => {
  check('fake-host.exception', false, String(err && err.stack ? err.stack : err));
  finish(1);
});
