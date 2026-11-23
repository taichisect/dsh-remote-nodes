// Minimal dependency-free WebSocket server (RFC 6455) used by the fake bridge
// for Chrome-extension E2E tests and by node:test unit tests.
//
// Only what the fake bridge needs: HTTP upgrade on one path with an optional
// token query parameter, text frames, ping/pong, close and fragmentation.
import http from 'node:http';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

export const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
export const MAX_FRAME_BYTES = 1024 * 1024;

export function acceptKey(clientKey) {
  return crypto.createHash('sha1').update(clientKey + WS_GUID).digest('base64');
}

/** Encode one WebSocket frame. Server frames are unmasked, client frames masked. */
export function encodeFrame(opcode, payload, masked = false) {
  let data = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : Buffer.from(payload);
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | (opcode & 0x0f);
  if (masked) {
    header[1] |= 0x80;
    const mask = crypto.randomBytes(4);
    const body = Buffer.alloc(len);
    for (let i = 0; i < len; i += 1) body[i] = data[i] ^ mask[i % 4];
    return Buffer.concat([header, mask, body]);
  }
  return Buffer.concat([header, data]);
}

/**
 * Parse zero or more frames out of a buffer.
 * Returns { frames: [{fin, opcode, payload}], rest }.
 */
export function decodeFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (buffer.length - offset >= 2) {
    const b0 = buffer[offset];
    const b1 = buffer[offset + 1];
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let pos = offset + 2;
    if (len === 126) {
      if (buffer.length - pos < 2) break;
      len = buffer.readUInt16BE(pos);
      pos += 2;
    } else if (len === 127) {
      if (buffer.length - pos < 8) break;
      const big = buffer.readBigUInt64BE(pos);
      if (big > BigInt(MAX_FRAME_BYTES)) throw new Error('frame too large');
      len = Number(big);
      pos += 8;
    }
    if (len > MAX_FRAME_BYTES) throw new Error('frame too large');
    const maskLen = masked ? 4 : 0;
    if (buffer.length - pos < maskLen + len) break;
    let payload;
    if (masked) {
      const mask = buffer.subarray(pos, pos + 4);
      pos += 4;
      payload = Buffer.alloc(len);
      for (let i = 0; i < len; i += 1) payload[i] = buffer[pos + i] ^ mask[i % 4];
    } else {
      payload = Buffer.from(buffer.subarray(pos, pos + len));
    }
    pos += len;
    frames.push({ fin, opcode, payload });
    offset = pos;
  }
  return { frames, rest: buffer.subarray(offset) };
}

function closePayload(code, reason) {
  const reasonBuf = Buffer.from(reason || '', 'utf8').subarray(0, 123);
  const buf = Buffer.alloc(2 + reasonBuf.length);
  buf.writeUInt16BE(code || 1000, 0);
  reasonBuf.copy(buf, 2);
  return buf;
}

export class WsConnection extends EventEmitter {
  constructor(socket, req, { log } = {}) {
    super();
    this.socket = socket;
    this.req = req;
    this.log = log || (() => {});
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentOpcode = 0;
    this.closed = false;
    this.lastRxAt = Date.now();
    this.remoteAddress = socket.remoteAddress;
    socket.on('data', (chunk) => {
      this.lastRxAt = Date.now();
      this.buffer = Buffer.concat([this.buffer, chunk]);
      try {
        this.#drain();
      } catch (err) {
        this.log('frame-error', String(err && err.message));
        this.close(1009, 'frame error');
      }
    });
    socket.on('error', (err) => {
      this.log('socket-error', String(err && err.message));
    });
    socket.on('close', () => {
      if (!this.closed) {
        this.closed = true;
        this.emit('close', 1006, '');
      }
    });
  }

  get readyState() {
    return this.closed ? 3 : 1;
  }

  #drain() {
    const { frames, rest } = decodeFrames(this.buffer);
    this.buffer = rest;
    for (const frame of frames) this.#onFrame(frame);
  }

  #onFrame({ fin, opcode, payload }) {
    if (opcode === 0x8) {
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
      this.#markClosed(code);
      try {
        this.socket.write(encodeFrame(0x8, payload.length >= 2 ? payload.subarray(0, 2) : Buffer.alloc(0)));
      } catch { /* ignore */ }
      this.socket.end();
      return;
    }
    if (opcode === 0x9) {
      this.socket.write(encodeFrame(0xa, payload));
      return;
    }
    if (opcode === 0xa) {
      this.emit('pong', payload.toString('utf8'));
      return;
    }
    if (opcode === 0x0) {
      if (!this.fragmentOpcode) return;
      this.fragments.push(payload);
      if (fin) {
        const full = Buffer.concat(this.fragments);
        const op = this.fragmentOpcode;
        this.fragments = [];
        this.fragmentOpcode = 0;
        this.#deliver(op, full);
      }
      return;
    }
    if (opcode === 0x1 || opcode === 0x2) {
      if (!fin) {
        this.fragmentOpcode = opcode;
        this.fragments = [payload];
        return;
      }
      this.#deliver(opcode, payload);
    }
  }

  #deliver(opcode, payload) {
    if (opcode === 0x1) {
      const text = payload.toString('utf8');
      this.emit('message', text);
    } else {
      this.emit('binary', payload);
    }
  }

  #markClosed(code) {
    if (this.closed) return;
    this.closed = true;
    this.emit('close', code, '');
  }

  sendText(text) {
    if (this.closed) return false;
    try {
      this.socket.write(encodeFrame(0x1, text));
      return true;
    } catch {
      return false;
    }
  }

  sendJson(obj) {
    return this.sendText(JSON.stringify(obj));
  }

  ping(payload = '') {
    if (this.closed) return;
    try {
      this.socket.write(encodeFrame(0x9, payload));
    } catch { /* ignore */ }
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    this.#markClosed(code);
    try {
      this.socket.write(encodeFrame(0x8, closePayload(code, reason)));
    } catch { /* ignore */ }
    try {
      this.socket.end();
    } catch { /* ignore */ }
  }

  destroy() {
    this.closed = true;
    try {
      this.socket.destroy();
    } catch { /* ignore */ }
  }
}

export class WsServer extends EventEmitter {
  constructor({ host = '0.0.0.0', port = 0, path = '/extension', token = '', log, requestHandler } = {}) {
    super();
    this.host = host;
    this.port = port;
    this.path = path;
    this.token = token;
    this.log = log || (() => {});
    this.requestHandler = requestHandler || null;
    this.connections = new Set();
    this.server = null;
    this.rejected = [];
  }

  listen() {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => {
        if (this.requestHandler) {
          this.requestHandler(req, res);
          return;
        }
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('not found');
      });
      this.server.on('upgrade', (req, socket) => this.#onUpgrade(req, socket));
      this.server.on('error', reject);
      this.server.listen(this.port, this.host, () => {
        this.port = this.server.address().port;
        resolve(this);
      });
    });
  }

  #reject(socket, status = 400) {
    try {
      socket.write(`HTTP/1.1 ${status} Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
    } catch { /* ignore */ }
  }

  #onUpgrade(req, socket) {
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      this.#reject(socket);
      return;
    }
    const key = req.headers['sec-websocket-key'];
    const upgrade = String(req.headers.upgrade || '').toLowerCase();
    if (upgrade !== 'websocket' || !key) {
      this.rejected.push({ reason: 'bad_upgrade', url: req.url });
      this.#reject(socket);
      return;
    }
    if (url.pathname !== this.path) {
      this.rejected.push({ reason: 'bad_path', url: req.url });
      this.#reject(socket, 404);
      return;
    }
    if (this.token && url.searchParams.get('token') !== this.token) {
      this.rejected.push({ reason: 'bad_token', url: req.url });
      this.#reject(socket, 401);
      return;
    }
    const headers = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${acceptKey(key)}`,
    ];
    socket.write(headers.join('\r\n') + '\r\n\r\n');
    const conn = new WsConnection(socket, req, { log: this.log });
    this.connections.add(conn);
    conn.on('close', (code) => {
      this.connections.delete(conn);
      this.emit('disconnect', conn, code);
    });
    conn.on('message', (text) => this.emit('message', text, conn));
    this.emit('connection', conn);
  }

  close() {
    return new Promise((resolve) => {
      for (const conn of this.connections) conn.destroy();
      this.connections.clear();
      if (!this.server) {
        resolve();
        return;
      }
      this.server.close(() => resolve());
      if (typeof this.server.closeAllConnections === 'function') this.server.closeAllConnections();
      this.server = null;
    });
  }
}
