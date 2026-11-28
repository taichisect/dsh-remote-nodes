/**
 * Shared test helpers: a raw RFC 6455 client (to craft handshakes/frames by
 * hand), a protocol-level node client built on the built-in `WebSocket`, small
 * async utilities, and a fake Cordis context for full plugin tests.
 *
 * Nothing here is imported by the shipped bundle.
 */

import { EventEmitter, once } from 'node:events'
import { randomBytes } from 'node:crypto'
import net from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { encodeFrame, OPCODE } from '../../lib/ws.js'

export { OPCODE }

/** No-op logger matching the Cordis logger facade surface. */
export function silentLogger() {
  const noop = () => {}
  return { debug: noop, info: noop, warn: noop, error: noop }
}

/** Resolve after `ms` milliseconds. */
export function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** Poll `fn` until it returns truthy or the timeout elapses. */
export async function waitFor(fn, { timeoutMs = 5000, intervalMs = 10, label = 'condition' } = {}) {
  const startedAt = Date.now()
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() - startedAt > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await delay(intervalMs)
  }
}

/** Create a temporary directory under the OS temp dir; returns { dir, cleanup }. */
export async function makeTempDir(prefix = 'dsh-remote-nodes-test-') {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  return {
    dir,
    stateFile: path.join(dir, 'remote-nodes', 'state.json'),
    async cleanup() {
      await rm(dir, { recursive: true, force: true })
    },
  }
}

/** Minimal queue: pushes are buffered until a waiter consumes them. */
class AsyncQueue {
  constructor() {
    this.items = []
    this.waiters = []
    this.closed = false
    this.closedError = null
  }

  push(item) {
    const waiter = this.waiters.shift()
    if (waiter !== undefined) {
      clearTimeout(waiter.timer)
      waiter.resolve(item)
      return
    }
    this.items.push(item)
  }

  next(timeoutMs = 5000) {
    if (this.items.length > 0) return Promise.resolve(this.items.shift())
    if (this.closed) return Promise.reject(this.closedError ?? new Error('queue closed'))
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.waiters.findIndex(waiter => waiter.resolve === resolve)
        if (index >= 0) this.waiters.splice(index, 1)
        reject(new Error('timed out waiting for a message'))
      }, timeoutMs)
      timer.unref?.()
      this.waiters.push({ resolve, reject, timer })
    })
  }

  close(error) {
    this.closed = true
    this.closedError = error ?? new Error('queue closed')
    for (const waiter of this.waiters.splice(0)) {
      clearTimeout(waiter.timer)
      waiter.reject(this.closedError)
    }
  }
}

// ------------------------------------------------------------- raw WS client

/** Parse server-to-client (unmasked) frames incrementally. */
class ServerFrameParser {
  constructor() {
    this.buffer = Buffer.alloc(0)
  }

  push(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk])
    const frames = []
    while (this.buffer.length >= 2) {
      const byte0 = this.buffer[0]
      const byte1 = this.buffer[1]
      const fin = (byte0 & 0x80) !== 0
      const opcode = byte0 & 0x0f
      const masked = (byte1 & 0x80) !== 0
      let offset = 2
      let length = byte1 & 0x7f
      if (length === 126) {
        if (this.buffer.length < 4) break
        length = this.buffer.readUInt16BE(2)
        offset = 4
      } else if (length === 127) {
        if (this.buffer.length < 10) break
        length = Number(this.buffer.readBigUInt64BE(2))
        offset = 10
      }
      const maskLength = masked ? 4 : 0
      if (this.buffer.length < offset + maskLength + length) break
      let payload = this.buffer.subarray(offset + maskLength, offset + maskLength + length)
      if (masked) {
        const maskKey = this.buffer.subarray(offset, offset + 4)
        payload = Buffer.from(payload)
        for (let index = 0; index < payload.length; index += 1) payload[index] ^= maskKey[index & 3]
      }
      frames.push({ fin, opcode, payload: Buffer.from(payload) })
      this.buffer = this.buffer.subarray(offset + maskLength + length)
    }
    return frames
  }
}

/**
 * A hand-rolled WebSocket client: lets tests send exactly chosen frames
 * (unmasked frames, bad RSV bits, fragmentation, invalid UTF-8) and inspect the
 * raw server response.
 */
export class RawWebSocketClient {
  constructor(socket, handshakeRaw) {
    this.socket = socket
    this.handshakeRaw = handshakeRaw ?? ''
    this.parser = new ServerFrameParser()
    this.frames = new AsyncQueue()
    this.closed = false
    this.closeEvent = null
    this.raw = Buffer.alloc(0)
    this.socket.on('data', chunk => {
      this.raw = Buffer.concat([this.raw, chunk])
      if (this.handshakeDone) {
        for (const frame of this.parser.push(chunk)) this._emitFrame(frame)
      }
    })
    this.socket.on('close', () => {
      this.closed = true
      this.frames.close(new Error('socket closed'))
    })
    this.socket.on('error', () => {})
  }

  /**
   * Open a raw WebSocket connection.
   * @param {object} options
   * @param {number} options.port
   * @param {string} [options.path]
   * @param {object} [options.headers] - extra request headers
   * @param {Buffer} [options.firstFrame] - frame bytes sent immediately after the handshake (exercises `head`)
   * @param {string} [options.version] - Sec-WebSocket-Version value
   * @param {boolean} [options.omitUpgrade] - leave out the Upgrade/Connection headers
   * @param {boolean} [options.omitKey] - leave out Sec-WebSocket-Key
   */
  static async connect({
    port,
    path = '/socket',
    headers = {},
    firstFrame = null,
    version = '13',
    omitUpgrade = false,
    omitKey = false,
  }) {
    const socket = net.connect(port, '127.0.0.1')
    socket.setNoDelay(true)
    await once(socket, 'connect')
    const key = randomBytes(16).toString('base64')
    const lines = [`GET ${path} HTTP/1.1`, `Host: 127.0.0.1:${port}`]
    if (!omitUpgrade) {
      lines.push('Upgrade: websocket', 'Connection: Upgrade')
    }
    if (!omitKey) lines.push(`Sec-WebSocket-Key: ${key}`)
    lines.push(`Sec-WebSocket-Version: ${version}`)
    lines.push(...Object.entries(headers).map(([name, value]) => `${name}: ${value}`))
    lines.push('', '')
    const handshake = Buffer.concat([
      Buffer.from(lines.join('\r\n'), 'utf8'),
      firstFrame ?? Buffer.alloc(0),
    ])
    const client = new RawWebSocketClient(socket)
    client.key = key
    socket.write(handshake)
    await client._waitForHandshake()
    return client
  }

  async _waitForHandshake() {
    const startedAt = Date.now()
    while (!this.handshakeDone) {
      if (this.closed) return
      const index = this.raw.indexOf('\r\n\r\n')
      if (index >= 0) {
        this.handshakeRaw = this.raw.subarray(0, index).toString('utf8')
        const rest = this.raw.subarray(index + 4)
        this.raw = rest
        this.handshakeDone = true
        const frames = this.parser.push(rest)
        for (const frame of frames) this._emitFrame(frame)
        return
      }
      if (Date.now() - startedAt > 5000) throw new Error('handshake timeout')
      await delay(5)
    }
  }

  /** Parsed handshake status line and headers. */
  get handshake() {
    const [statusLine = '', ...headerLines] = this.handshakeRaw.split('\r\n')
    const headers = {}
    for (const line of headerLines) {
      const separator = line.indexOf(':')
      if (separator > 0) headers[line.slice(0, separator).trim().toLowerCase()] = line.slice(separator + 1).trim()
    }
    return { statusLine, headers, statusCode: Number((statusLine.match(/^HTTP\/1\.1 (\d+)/) ?? [])[1] ?? 0) }
  }

  _emitFrame(frame) {
    if (frame.opcode === OPCODE.CLOSE) {
      const code = frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : 1005
      this.closeEvent = { code, reason: frame.payload.subarray(2).toString('utf8') }
    }
    this.frames.push(frame)
  }

  /** Send a raw frame. */
  sendFrame(opcode, payload = Buffer.alloc(0), { fin = true, mask = true, maskKey } = {}) {
    this.socket.write(encodeFrame(opcode, payload, { fin, mask, maskKey }))
  }

  /** Send raw bytes (e.g. a frame with reserved bits set) without validation. */
  sendRaw(bytes) {
    this.socket.write(bytes)
  }

  /** Send a text frame (masked by default, as a browser/client must). */
  sendText(text, options = {}) {
    this.sendFrame(OPCODE.TEXT, Buffer.from(text, 'utf8'), options)
  }

  /** Send a JSON message as a text frame. */
  sendJson(value, options = {}) {
    this.sendText(JSON.stringify(value), options)
  }

  /** Resolve with the next server frame. */
  nextFrame(timeoutMs = 5000) {
    return this.frames.next(timeoutMs)
  }

  /** Read the next frame as UTF-8 text. */
  async nextText(timeoutMs = 5000) {
    const frame = await this.nextFrame(timeoutMs)
    return frame.payload.toString('utf8')
  }

  /** Send a close frame and wait briefly for the socket to end. */
  async close(code = 1000, reason = '') {
    if (this.closed) return
    const payload = Buffer.alloc(2 + Buffer.byteLength(reason))
    payload.writeUInt16BE(code, 0)
    payload.write(reason, 2)
    try {
      this.sendFrame(OPCODE.CLOSE, payload)
    } catch {
      // socket already gone
    }
    await delay(20)
    this.destroy()
  }

  /** Destroy the TCP socket without a closing handshake. */
  destroy() {
    if (!this.socket.destroyed) this.socket.destroy()
    this.closed = true
  }
}

// -------------------------------------------------------- protocol node client

/**
 * Protocol-level fake node on the built-in WebSocket client. Tests use it to
 * pair/register and to answer requests; it auto-answers ping and probe.
 */
export class TestNode {
  constructor(ws) {
    this.ws = ws
    this.messages = new AsyncQueue()
    this.closeEvent = null
    this.closed = new Promise(resolve => {
      ws.addEventListener('close', event => {
        this.closeEvent = { code: event.code, reason: event.reason }
        this.messages.close(new Error(`connection closed (${event.code})`))
        resolve(this.closeEvent)
      }, { once: true })
    })
    ws.addEventListener('message', event => {
      let parsed
      try {
        parsed = JSON.parse(String(event.data))
      } catch {
        return
      }
      const acknowledgement = this._autoRespond(parsed)
      if (acknowledgement !== undefined) {
        // Auto replies are intentionally fire-and-forget.
        void acknowledgement
      }
      this.messages.push(parsed)
    })
    ws.addEventListener('error', () => {})
    /** @type {Map<string, object>} request_id -> cached result envelope */
    this.resultCache = new Map()
    /** @type {((request: object) => object) | undefined} */
    this.requestHandler = undefined
    /** Whether the client auto-replies to application-level pings. */
    this.autoReply = true
    /** Messages of an unexpected type stashed by `nextType`. */
    this.inbox = []
  }

  static async connect(url) {
    const ws = new WebSocket(url)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', () => reject(new Error(`could not connect to ${url}`)), { once: true })
    })
    return new TestNode(ws)
  }

  send(message) {
    this.ws.send(JSON.stringify(message))
  }

  async next(timeoutMs = 5000) {
    return this.messages.next(timeoutMs)
  }

  async nextType(type, timeoutMs = 5000) {
    const stashedIndex = this.inbox.findIndex(message => message.type === type)
    if (stashedIndex >= 0) return this.inbox.splice(stashedIndex, 1)[0]
    const startedAt = Date.now()
    for (;;) {
      const message = await this.next(Math.max(1, timeoutMs - (Date.now() - startedAt)))
      if (message.type === type) return message
      this.inbox.push(message)
      if (Date.now() - startedAt > timeoutMs) throw new Error(`timed out waiting for message type ${type}`)
    }
  }

  /** Auto-reply to pings, and to requests when a handler is installed. */
  async _autoRespond(message) {
    if (message.type === 'ping') {
      if (this.autoReply !== false) this.send({ v: 1, type: 'pong', nonce: message.nonce })
      return
    }
    if (message.type === 'request') {
      if (typeof this.requestHandler !== 'function') return
      const result = await this.requestHandler(message)
      this.resultCache.set(message.request_id, result)
      this.send(result)
    }
  }

  async helloRegister({
    nodeId,
    token,
    instanceId,
    nodeRunId,
    name = 'DESKTOP-01',
    capabilities = ['shell', 'fs', 'browser', 'desktop', 'file_transfer'],
    app = 'DshRemoteNode/1.0.0-test',
    terminal,
    terminals,
    features,
  }) {
    this.send({
      v: 1,
      type: 'hello',
      mode: 'register',
      node_id: nodeId,
      token,
      instance_id: instanceId,
      node_run_id: nodeRunId,
      app,
      os: 'Windows 10.0.19045',
      name,
      capabilities,
      ...(terminal === undefined ? {} : { terminal }),
      ...(terminals === undefined ? {} : { terminals }),
      ...(features === undefined ? {} : { features }),
      browser: { bridge_port: 47831, extension_connected: true },
      elevated: true,
      state: 'connected',
      queued: 0,
      running: 0,
      desktop_busy: false,
    })
    return this.nextType('hello_ok')
  }

  async helloPair({
    pairingCode,
    nodeRunId,
    name = 'DESKTOP-01',
    capabilities = ['shell', 'fs', 'browser', 'desktop', 'file_transfer'],
    app = 'DshRemoteNode/1.0.0-test',
    terminal,
    terminals,
    features,
  }) {
    this.send({
      v: 1,
      type: 'hello',
      mode: 'pair',
      pairing_code: pairingCode,
      node_run_id: nodeRunId,
      app,
      os: 'Windows 10.0.19045',
      name,
      capabilities,
      ...(terminal === undefined ? {} : { terminal }),
      ...(terminals === undefined ? {} : { terminals }),
      ...(features === undefined ? {} : { features }),
      browser: { bridge_port: 47831, extension_connected: false },
      elevated: true,
      state: 'connected',
      queued: 0,
      running: 0,
      desktop_busy: false,
    })
    return this.nextType('hello_ok')
  }

  close(code = 1000, reason = '') {
    // WebSocket.CLOSING === 2, WebSocket.CLOSED === 3
    if (this.ws.readyState === 2 || this.ws.readyState === 3) return Promise.resolve(this.closeEvent)
    this.ws.close(code, reason)
    return this.closed
  }
}

/** Build a successful result message for a test-node request. */
export function okResult(requestId, result) {
  return { v: 1, type: 'result', request_id: requestId, ok: true, result }
}

/** Build a failed result message for a test-node request. */
export function errorResult(requestId, code, message = code) {
  return { v: 1, type: 'result', request_id: requestId, ok: false, error: { code, message } }
}

// -------------------------------------------------------------- fake Cordis ctx

/**
 * Minimal Cordis-like context for plugin tests: records effects, tool
 * registrations and upgrade routes, and exposes a fake attachment service.
 */
export function createFakeContext({ attachments, workingDirectory, sandboxPolicy } = {}) {
  const upgrades = new Map()
  const routes = new Map()
  const tools = new Map()
  const effects = []
  const dispose = []
  const listeners = new Map()
  const ctx = {
    logger() {
      return silentLogger()
    },
    effect(fn) {
      const result = fn()
      effects.push(fn)
      if (typeof result === 'function') dispose.push(result)
      return result
    },
    on(event, listener) {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event).add(listener)
      return () => listeners.get(event)?.delete(listener)
    },
    async emit(event, ...args) {
      let result
      for (const listener of [...(listeners.get(event) ?? [])]) result = await listener(...args)
      return result
    },
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
    },
    webServer: {
      registerUpgrade(route) {
        upgrades.set(route.path, route)
        return () => upgrades.delete(route.path)
      },
      register(route) {
        if (routes.has(route.path)) throw new Error(`duplicate route ${route.path}`)
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      },
    },
    get(name) {
      if (name === 'attachments') return attachments
      if (name === 'workingDirectory') return workingDirectory
      if (name === 'sandboxPolicy') return sandboxPolicy
      return undefined
    },
    ...(workingDirectory === undefined ? {} : { workingDirectory }),
    ...(sandboxPolicy === undefined ? {} : { sandboxPolicy }),
  }
  return {
    ctx,
    upgrades,
    routes,
    tools,
    effects,
    listeners,
    async disposeAll() {
      for (const disposer of dispose.splice(0).reverse()) {
        try {
          await disposer()
        } catch {
          // test teardown best effort
        }
      }
    },
  }
}

/** Wait for a WebSocket close event raised to an EventEmitter-like object. */
export async function waitForEvent(emitter, eventName, timeoutMs = 5000) {
  let timer
  try {
    const [args] = await Promise.race([
      once(emitter, eventName),
      new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out waiting for event ${eventName}`)), timeoutMs)
        timer.unref?.()
      }),
    ])
    return args
  } finally {
    clearTimeout(timer)
  }
}

/** An EventEmitter with no listeners needed to swallow 'error' events. */
export function silentEmitter() {
  const emitter = new EventEmitter()
  emitter.on('error', () => {})
  return emitter
}
