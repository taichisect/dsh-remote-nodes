#!/usr/bin/env node
/**
 * fake-node.mjs — a dependency-free fake Windows node for end-to-end checks of
 * the DSH Remote Nodes channel.
 *
 * It speaks the real wire protocol (docs/protocol.md): pairs with a one-time code,
 * authenticates with the issued token, answers `request` messages with plausible
 * results, replays cached results for `probe` after reconnects, answers pings,
 * and prints one JSON line per protocol event so the caller can verify tools
 * through DSH.
 *
 * Usage:
 *   node host-plugin/test/fake-node.mjs \
 *     --url wss://<dsh-web-origin>/remote-nodes/channel \
 *     --pair ABCD-EFGH --name DESKTOP-01
 *
 * Credentials can be persisted and reused for register-mode reconnects:
 *   node host-plugin/test/fake-node.mjs --url wss://... --state /tmp/fake-node.json
 *
 * Options:
 *   --url URL             channel URL (required)
 *   --pair CODE           pair mode: use a one-time pairing code
 *   --state FILE          persist/read {node_id, token, instance_id, node_run_id}
 *   --node-id ID          register mode node id (overrides --state)
 *   --token TOKEN         register mode token (overrides --state)
 *   --instance-id ID      register mode instance id
 *   --run-id ID           override the generated node_run_id
 *   --name NAME           node display name (default "DESKTOP-01")
 *   --exit-after MS       shut down after MS milliseconds (0 = run until Ctrl-C)
 *   --no-reconnect        exit when the connection closes instead of reconnecting
 *   --quiet               only print request/result/error JSON lines
 *   --help                print this help
 *
 * Exit codes: 0 clean shutdown, 1 fatal protocol/credential error.
 */

import { randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { deflateSync } from 'node:zlib'

const PROTOCOL_VERSION = 1
const HEARTBEAT_MS = 20000
const RESULT_CACHE_LIMIT = 256
const RESULT_CACHE_TTL_MS = 10 * 60 * 1000
const RECONNECT_DELAYS_MS = [1000, 2000, 5000, 10000, 30000]

// ------------------------------------------------------------------ CLI args

function parseArgs(argv) {
  const options = {
    url: null,
    pair: null,
    state: null,
    nodeId: null,
    token: null,
    instanceId: null,
    runId: null,
    name: 'DESKTOP-01',
    exitAfterMs: 0,
    reconnect: true,
    quiet: false,
    help: false,
  }
  const flags = {
    '--no-reconnect': () => { options.reconnect = false },
    '--quiet': () => { options.quiet = true },
    '--help': () => { options.help = true },
    '-h': () => { options.help = true },
  }
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (flags[argument] !== undefined) {
      flags[argument]()
      continue
    }
    if (!argument.startsWith('--')) {
      throw new Error(`unexpected argument "${argument}" (use --help)`)
    }
    const equals = argument.indexOf('=')
    const key = equals >= 0 ? argument.slice(0, equals) : argument
    const value = equals >= 0 ? argument.slice(equals + 1) : argv[index + 1]
    if (equals < 0) index += 1
    switch (key) {
      case '--url': options.url = value; break
      case '--pair': options.pair = value; break
      case '--state': options.state = value; break
      case '--node-id': options.nodeId = value; break
      case '--token': options.token = value; break
      case '--instance-id': options.instanceId = value; break
      case '--run-id': options.runId = value; break
      case '--name': options.name = value; break
      case '--exit-after': options.exitAfterMs = Number(value); break
      default: throw new Error(`unknown option "${key}" (use --help)`)
    }
  }
  return options
}

function usage() {
  const header = readFileSync(new URL(import.meta.url)).toString('utf8').split('\n')
  const start = header.findIndex(line => line.includes('Usage:'))
  const end = header.findIndex(line => line.includes('Exit codes:'))
  return header
    .slice(start, end <= 0 ? undefined : end)
    .map(line => line.replace(/^\s*\*\s?/, ''))
    .join('\n')
}

// -------------------------------------------------------------------- output

let quietMode = false

/** Emit one machine-readable JSON line on stdout. */
function emit(event, fields = {}) {
  if (quietMode && !['request', 'result', 'hello_error', 'error'].includes(event)) return
  process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), event, ...fields })}\n`)
}

/** Emit to stderr (human diagnostics, never used by the E2E parser). */
function note(message) {
  process.stderr.write(`[fake-node] ${message}\n`)
}

// ----------------------------------------------------------------- PNG maker

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    }
    table[index] = value >>> 0
  }
  return table
})()

function crc32(buffer) {
  let crc = 0xffffffff
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const typeBuffer = Buffer.from(type, 'ascii')
  const crcBuffer = Buffer.alloc(4)
  crcBuffer.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0)
  return Buffer.concat([length, typeBuffer, data, crcBuffer])
}

/**
 * Build a small RGB PNG from a pixel painter callback.
 * @param {number} width
 * @param {number} height
 * @param {(x: number, y: number) => [number, number, number]} paint
 * @returns {Buffer} PNG bytes
 */
function makePng(width, height, paint) {
  const stride = width * 3
  const raw = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1)
    raw[rowStart] = 0 // filter: none
    for (let x = 0; x < width; x += 1) {
      const [red, green, blue] = paint(x, y)
      const offset = rowStart + 1 + x * 3
      raw[offset] = red
      raw[offset + 1] = green
      raw[offset + 2] = blue
    }
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8 // bit depth
  header[9] = 2 // colour type: truecolour RGB
  header[10] = 0
  header[11] = 0
  header[12] = 0
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(raw, { level: 6 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

/** A 320x180 desktop-like screenshot with a window, title bar and taskbar. */
function makeDesktopScreenshot() {
  const width = 320
  const height = 180
  const png = makePng(width, height, (x, y) => {
    if (y >= height - 16) return [32, 36, 44] // taskbar
    const inWindow = x >= 40 && x < 280 && y >= 28 && y < 140
    if (inWindow) {
      if (y < 40) return [58, 92, 150] // title bar
      if (x > 60 && x < 220 && y > 58 && y < 66) return [232, 235, 240] // fake text line
      if (x > 60 && x < 180 && y > 76 && y < 82) return [210, 214, 220]
      return [248, 249, 251] // window body
    }
    // Desktop gradient.
    const shade = 70 + Math.floor((x / width) * 40) + Math.floor((y / height) * 30)
    return [shade, shade + 18, shade + 45]
  })
  return { dataB64: png.toString('base64'), width, height }
}

/** A 160x100 browser-like screenshot. */
function makeBrowserScreenshot() {
  const width = 160
  const height = 100
  const png = makePng(width, height, (x, y) => {
    if (y < 14) return [241, 243, 244] // browser chrome
    if (x > 12 && x < 148 && y > 24 && y < 40) return [60, 64, 71] // page title
    if (x > 12 && x < 120 && y > 48 && y < 54) return [95, 99, 104] // paragraph line
    if (x > 12 && x < 90 && y > 60 && y < 66) return [95, 99, 104]
    if (x > 20 && x < 60 && y > 78 && y < 90) return [26, 115, 232] // button
    return [255, 255, 255]
  })
  return { dataB64: png.toString('base64'), width, height }
}

// ---------------------------------------------------------------- fake node

const DESKTOP_STATE = {
  session_locked: false,
  session_id: 1,
  has_desktop: true,
  dpi_scale: 1,
}

const fakeWindows = [
  {
    hwnd: 196742,
    title: 'Untitled - Notepad',
    class: 'Notepad',
    rect: { x: 120, y: 80, w: 800, h: 600 },
    visible: true,
    minimized: false,
    process_name: 'notepad.exe',
    pid: 4242,
  },
  {
    hwnd: 132914,
    title: 'DSH Remote Node',
    class: 'HwndWrapper[DshRemoteNode]',
    rect: { x: 60, y: 40, w: 420, h: 320 },
    visible: true,
    minimized: false,
    process_name: 'DshRemoteNode.exe',
    pid: 3000,
  },
]

class FakeNode {
  constructor(options) {
    this.options = options
    this.url = options.url
    this.name = options.name
    this.runId = options.runId ?? `run_${randomBytes(8).toString('hex')}`
    this.credentials = null
    this.mode = options.pair !== null ? 'pair' : 'register'
    this.pairingCode = options.pair
    this.socket = null
    this.authenticated = false
    this.shuttingDown = false
    this.reconnectAttempt = 0
    this.reconnectTimer = null
    this.startedAt = Date.now()
    this.heartbeatTimer = null
    this.resultCache = new Map()
    this.shells = new Map()
    this.shellCounter = 0
    this.execCounter = 0
    this.pendingProbes = 0

    const state = options.state !== null ? this.loadState(options.state) : null
    if (options.nodeId !== null && options.token !== null) {
      this.credentials = {
        nodeId: options.nodeId,
        token: options.token,
        instanceId: options.instanceId,
        nodeRunId: options.runId ?? state?.nodeRunId ?? this.runId,
      }
      this.runId = this.credentials.nodeRunId
      this.mode = 'register'
      this.pairingCode = null
    } else if (state !== null && options.pair === null) {
      this.credentials = {
        nodeId: state.node_id,
        token: state.token,
        instanceId: state.instance_id,
        nodeRunId: options.runId ?? state.node_run_id ?? this.runId,
      }
      this.runId = this.credentials.nodeRunId
      this.mode = 'register'
    }
  }

  loadState(file) {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (typeof parsed?.node_id !== 'string' || typeof parsed?.token !== 'string') return null
      return { ...parsed, nodeRunId: parsed.node_run_id }
    } catch {
      return null
    }
  }

  persistState() {
    if (this.options.state === null || this.credentials === null) return
    try {
      writeFileSync(this.options.state, `${JSON.stringify({
        node_id: this.credentials.nodeId,
        token: this.credentials.token,
        instance_id: this.credentials.instanceId ?? null,
        node_run_id: this.runId,
        name: this.name,
        url: this.url,
      }, null, 2)}\n`, 'utf8')
    } catch (error) {
      note(`could not persist credentials: ${error.message}`)
    }
  }

  // -------------------------------------------------------------- connection

  start() {
    emit('start', {
      url: this.url,
      mode: this.mode,
      name: this.name,
      node_run_id: this.runId,
      node_id: this.credentials?.nodeId ?? null,
    })
    this.connect()
    if (this.options.exitAfterMs > 0) {
      this.exitTimer = setTimeout(() => {
        note(`exit-after ${this.options.exitAfterMs} ms elapsed`)
        this.shutdown('test time limit')
      }, this.options.exitAfterMs)
    }
    process.on('SIGINT', () => this.shutdown('SIGINT'))
    process.on('SIGTERM', () => this.shutdown('SIGTERM'))
  }

  connect() {
    if (this.shuttingDown) return
    let socket
    try {
      socket = new WebSocket(this.url)
    } catch (error) {
      note(`cannot create WebSocket: ${error.message}`)
      scheduleReconnect(this)
      return
    }
    this.socket = socket
    socket.addEventListener('open', () => {
      emit('open', { url: this.url, mode: this.mode })
      if (this.mode === 'pair' && this.pairingCode !== null) this.sendPairHello()
      else if (this.credentials !== null) this.sendRegisterHello()
      else {
        emit('error', { code: 'bad_config', message: 'no pairing code and no stored credentials' })
        this.shutdown('missing credentials', 1)
      }
    })
    socket.addEventListener('message', event => {
      let message
      try {
        message = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data))
      } catch {
        emit('error', { code: 'bad_message', message: 'received non-JSON frame' })
        return
      }
      this.handleMessage(message)
    })
    socket.addEventListener('error', () => {
      // 'close' follows and drives the reconnect path.
    })
    socket.addEventListener('close', event => this.handleClose(event.code, event.reason))
  }

  send(message) {
    if (this.socket === null || this.socket.readyState !== 1) return false
    try {
      this.socket.send(JSON.stringify(message))
      return true
    } catch {
      return false
    }
  }

  sendPairHello() {
    emit('hello_send', { mode: 'pair', name: this.name })
    this.send({
      v: PROTOCOL_VERSION,
      type: 'hello',
      mode: 'pair',
      pairing_code: this.pairingCode,
      node_run_id: this.runId,
      app: 'DshRemoteNode/1.0.0-fake',
      os: 'Windows 10.0.19045',
      name: this.name,
      capabilities: ['shell', 'fs', 'browser', 'desktop'],
      browser: { bridge_port: 47831, extension_connected: true },
      elevated: true,
      state: 'connected',
      queued: 0,
      running: 0,
      desktop_busy: false,
    })
  }

  sendRegisterHello() {
    const credentials = this.credentials
    this.send({
      v: PROTOCOL_VERSION,
      type: 'hello',
      mode: 'register',
      node_id: credentials.nodeId,
      token: credentials.token,
      instance_id: credentials.instanceId ?? undefined,
      node_run_id: this.runId,
      app: 'DshRemoteNode/1.0.0-fake',
      os: 'Windows 10.0.19045',
      name: this.name,
      capabilities: ['shell', 'fs', 'browser', 'desktop'],
      browser: { bridge_port: 47831, extension_connected: true },
      elevated: true,
      state: 'connected',
      queued: 0,
      running: 0,
      desktop_busy: false,
    })
  }

  handleClose(code, reason) {
    this.authenticated = false
    this.stopHeartbeat()
    this.socket = null
    emit('close', { code, reason: reason ?? '' })
    if (this.shuttingDown) {
      process.exit(this.exitCode ?? 0)
      return
    }
    if (this.options.reconnect !== true) {
      note('not reconnecting (--no-reconnect)')
      process.exit(0)
    }
    // Credentials must be known to reconnect; after a pair-mode failure we exit.
    if (this.credentials === null) {
      emit('error', { code: 'connect_failed', message: 'connection closed before pairing completed' })
      process.exit(1)
      return
    }
    scheduleReconnect(this)
  }

  stopHeartbeat() {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
  }

  startHeartbeat() {
    this.stopHeartbeat()
    this.heartbeatTimer = setInterval(() => {
      this.send({ v: PROTOCOL_VERSION, type: 'ping', nonce: randomBytes(4).toString('hex') })
    }, HEARTBEAT_MS)
  }

  // ---------------------------------------------------------------- messages

  handleMessage(message) {
    if (message === null || typeof message !== 'object') return
    switch (message.type) {
      case 'hello_ok':
        this.handleHelloOk(message)
        break
      case 'hello_error':
        emit('hello_error', { code: message.code, message: String(message.message ?? '').slice(0, 300) })
        note(`host rejected hello: ${message.code}: ${message.message}`)
        if (message.code === 'host_busy' || message.code === 'internal') {
          if (this.reconnectAttempt < 3) {
            this.reconnectAttempt += 1
            const delay = RECONNECT_DELAYS_MS[Math.min(this.reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)]
            setTimeout(() => this.connect(), delay)
            return
          }
        }
        this.shutdown(`hello rejected: ${message.code}`, 1)
        break
      case 'host_state':
        emit('host_state', {
          pending_requests: message.pending_requests,
          sessions: Array.isArray(message.sessions) ? message.sessions : [],
        })
        break
      case 'request':
        this.handleRequest(message)
        break
      case 'probe':
        this.handleProbe(message)
        break
      case 'ping':
        this.send({ v: PROTOCOL_VERSION, type: 'pong', nonce: message.nonce })
        break
      case 'pong':
        break
      case 'notify':
        emit('notify', { kind: message.kind, state: message.state ?? null })
        break
      default:
        emit('unknown_message', { type: String(message.type) })
        break
    }
  }

  handleHelloOk(message) {
    if (message.node_id !== undefined && message.instance_id !== undefined) {
      if (this.credentials === null || this.mode === 'pair') {
        this.credentials = {
          nodeId: message.node_id,
          token: message.token ?? this.credentials?.token,
          instanceId: message.instance_id,
          nodeRunId: this.runId,
        }
      } else {
        this.credentials.instanceId = message.instance_id
        if (message.token !== undefined) this.credentials.token = message.token
      }
    }
    this.mode = 'register'
    this.pairingCode = null
    this.authenticated = true
    this.reconnectAttempt = 0
    this.persistState()
    emit('hello_ok', {
      node_id: message.node_id,
      instance_id: message.instance_id,
      heartbeat_ms: message.heartbeat_ms,
      new_run: message.new_run === true,
      paired: message.token !== undefined,
    })
    this.startHeartbeat()
  }

  handleRequest(message) {
    const requestId = message.request_id
    const op = message.op
    emit('request', {
      request_id: requestId,
      op,
      dsh_session_id: message.dsh_session_id ?? null,
      params: message.params ?? {},
    })
    let result
    try {
      result = this.executeOp(op, message.params ?? {}, message)
    } catch (error) {
      result = { ok: false, error: { code: 'internal', message: String(error?.message ?? error) } }
    }
    const envelope = result.ok === true
      ? { v: PROTOCOL_VERSION, type: 'result', request_id: requestId, ok: true, result: result.result }
      : { v: PROTOCOL_VERSION, type: 'result', request_id: requestId, ok: false, error: result.error }
    this.cacheResult(envelope)
    this.send(envelope)
    emit('result', {
      request_id: requestId,
      op,
      ok: envelope.ok,
      error: envelope.ok ? null : envelope.error,
    })
  }

  handleProbe(message) {
    const requestIds = Array.isArray(message.request_ids) ? message.request_ids : []
    const results = []
    const unknown = []
    for (const requestId of requestIds) {
      const cached = this.resultCache.get(requestId)
      if (cached === undefined) {
        unknown.push(requestId)
        continue
      }
      const { value, cachedAt } = cached
      if (Date.now() - cachedAt > RESULT_CACHE_TTL_MS) {
        this.resultCache.delete(requestId)
        unknown.push(requestId)
        continue
      }
      results.push(value)
    }
    this.send({ v: PROTOCOL_VERSION, type: 'probe_result', results, unknown })
    emit('probe', { request_ids: requestIds, cached: results.length, unknown })
  }

  cacheResult(envelope) {
    this.resultCache.set(envelope.request_id, { value: envelope, cachedAt: Date.now() })
    if (this.resultCache.size > RESULT_CACHE_LIMIT) {
      const oldest = this.resultCache.keys().next().value
      if (oldest !== undefined) this.resultCache.delete(oldest)
    }
  }

  // --------------------------------------------------------------------- ops

  executeOp(op, params) {
    const requestId = `exec_${++this.execCounter}`
    switch (op) {
      case 'shell.open': {
        this.shellCounter += 1
        const shell = {
          shell_id: `shell_fake_${this.shellCounter}`,
          cwd: typeof params.cwd === 'string' ? params.cwd : 'C:\\Users\\DESKTOP-01',
          title: typeof params.title === 'string' ? params.title : `cmd ${this.shellCounter}`,
          shell_kind: 'cmd',
        }
        this.shells.set(shell.shell_id, { ...shell, status: 'idle', last: null })
        return { ok: true, result: shell }
      }
      case 'shell.exec': {
        const shell = this.shells.get(params.shell_id)
        if (shell === undefined) {
          return { ok: false, error: { code: 'shell_not_found', message: 'no shell with this id in the current session' } }
        }
        const command = String(params.command ?? '')
        shell.last = { request_id: requestId, status: 'completed', exit_code: 0, output: `fake-node> ${command}\r\noperation completed by fake node\r\n` }
        return { ok: true, result: { request_id: requestId, status: 'completed', exit_code: 0, output: shell.last.output, output_gap: false } }
      }
      case 'shell.read': {
        const shell = this.shells.get(params.shell_id)
        if (shell === undefined) return { ok: false, error: { code: 'shell_not_found', message: 'no such shell' } }
        return { ok: true, result: { data: shell.last?.output ?? '', eof: false, gap: false, unread_bytes: 0, status: shell.last?.status ?? 'idle' } }
      }
      case 'shell.result': {
        const shell = this.shells.get(params.shell_id)
        if (shell === undefined) return { ok: false, error: { code: 'shell_not_found', message: 'no such shell' } }
        return { ok: true, result: shell.last ?? { status: 'idle' } }
      }
      case 'shell.write':
        return { ok: true, result: { written: String(params.data ?? '').length } }
      case 'shell.signal':
        return { ok: true, result: { delivered: true } }
      case 'shell.list':
        return {
          ok: true,
          result: {
            shells: [...this.shells.values()].map(shell => ({
              shell_id: shell.shell_id,
              title: shell.title,
              cwd: shell.cwd,
              status: shell.status,
              session_id: 'fake-session',
              created_at: Date.now() - 60000,
              unread_bytes: 0,
              gap: false,
            })),
          },
        }
      case 'shell.close': {
        const existed = this.shells.delete(params.shell_id)
        return { ok: true, result: { closed: existed } }
      }
      case 'fs.read': {
        const data = `fake node content of ${params.path ?? '(missing path)'}\r\nline 2: end of fake file\r\n`
        return { ok: true, result: { path: params.path, data, encoding: 'utf-8', eof: true, size: Buffer.byteLength(data) } }
      }
      case 'fs.write':
        return { ok: true, result: { path: params.path, bytes_written: Buffer.byteLength(String(params.data ?? '')) } }
      case 'fs.list':
        return {
          ok: true,
          result: {
            path: params.path,
            entries: [
              { name: 'Desktop', path: `${params.path}\\Desktop`, type: 'dir', size: 0, mtime_ms: Date.now() - 86400000 },
              { name: 'notes.txt', path: `${params.path}\\notes.txt`, type: 'file', size: 128, mtime_ms: Date.now() - 3600000 },
            ],
            truncated: false,
          },
        }
      case 'fs.stat':
        return { ok: true, result: { path: params.path, type: 'file', size: 128, mtime_ms: Date.now() - 3600000, created_ms: Date.now() - 86400000, attributes: ['Archive'] } }
      case 'fs.mkdir':
        return { ok: true, result: { path: params.path, created: true } }
      case 'fs.move':
        return { ok: true, result: { from: params.from, to: params.to } }
      case 'fs.delete':
        return { ok: true, result: { path: params.path, deleted: true } }
      case 'fs.search':
        return { ok: true, result: { matches: [{ path: `${params.path}\\notes.txt`, line: 2, text: 'fake node search match' }], truncated: false } }
      case 'browser.status':
        return {
          ok: true,
          result: {
            extension_connected: true,
            browsers: [{
              browser_id: 'br_fake_1',
              name: 'Chrome',
              version: '158.0.8127.37',
              tabs: [{ tab_id: 1, title: 'Example Domain', url: 'https://example.com/', active: true }],
            }],
          },
        }
      case 'browser.ensure':
        return { ok: true, result: { extension_connected: true, launched: false } }
      case 'browser.tabs':
        return { ok: true, result: { browsers: [{ browser_id: 'br_fake_1', name: 'Chrome', version: '158.0.8127.37', tabs: [{ tab_id: 1, title: 'Example Domain', url: 'https://example.com/', active: true }] }] } }
      case 'browser.open':
        return { ok: true, result: { tab_id: 2, browser_id: 'br_fake_1', url: params.url ?? 'about:blank' } }
      case 'browser.close':
        return { ok: true, result: { closed: true } }
      case 'browser.navigate':
        return { ok: true, result: { tab_id: params.tab_id, url: params.url, status: 'complete' } }
      case 'browser.snapshot':
        return {
          ok: true,
          result: {
            tab_id: params.tab_id,
            url: 'https://example.com/',
            title: 'Example Domain',
            text: 'Example Domain\nThis domain is for use in illustrative examples.',
            elements: [
              { ref: 'e0', tag: 'h1', role: 'heading', name: 'Example Domain', selector: '[data-dsh-ref="e0"]', rect: { x: 20, y: 20, w: 200, h: 40 }, disabled: false, focused: false },
              { ref: 'e1', tag: 'a', role: 'link', name: 'More information...', selector: '[data-dsh-ref="e1"]', rect: { x: 20, y: 80, w: 160, h: 20 }, disabled: false, focused: false },
            ],
            partial: false,
          },
        }
      case 'browser.click':
        return { ok: true, result: { clicked: true, url_after: 'https://example.com/' } }
      case 'browser.type':
        return { ok: true, result: { typed: true } }
      case 'browser.key':
        return { ok: true, result: { dispatched: true } }
      case 'browser.eval':
        return { ok: true, result: { value: 'fake-node-eval-result', type: 'string' } }
      case 'browser.screenshot': {
        const shot = makeBrowserScreenshot()
        return { ok: true, result: { data_b64: shot.dataB64, media_type: 'image/png', width: shot.width, height: shot.height } }
      }
      case 'browser.wait':
        return { ok: true, result: { satisfied: true, elapsed_ms: 24 } }
      case 'desktop.screenshot': {
        const shot = makeDesktopScreenshot()
        return { ok: true, result: { data_b64: shot.dataB64, media_type: 'image/png', width: shot.width, height: shot.height, session_locked: false } }
      }
      case 'desktop.click':
        return { ok: true, result: { clicked: true } }
      case 'desktop.move':
        return { ok: true, result: { moved: true } }
      case 'desktop.type':
        return { ok: true, result: { typed_chars: String(params.text ?? '').length } }
      case 'desktop.key':
        return { ok: true, result: { dispatched: true } }
      case 'desktop.scroll':
        return { ok: true, result: { scrolled: true } }
      case 'desktop.windows':
        return { ok: true, result: { windows: fakeWindows } }
      case 'desktop.focus':
        return { ok: true, result: { focused: true, hwnd: params.hwnd ?? fakeWindows[0].hwnd } }
      case 'desktop.state':
        return { ok: true, result: { ...DESKTOP_STATE } }
      case 'node.info':
        return {
          ok: true,
          result: {
            node_id: this.credentials?.nodeId ?? null,
            node_run_id: this.runId,
            app_version: 'DshRemoteNode/1.0.0-fake',
            os: 'Windows 10.0.19045',
            elevated: true,
            autostart: true,
            uptime_ms: Date.now() - this.startedAt,
            tray_state: 'connected',
            bridges: { browser_port: 47831 },
            browser: { bridge_port: 47831, extension_connected: true },
            capabilities: ['shell', 'fs', 'browser', 'desktop'],
          },
        }
      case 'node.resources':
        return {
          ok: true,
          result: {
            shells: [...this.shells.values()].map(shell => ({ shell_id: shell.shell_id, title: shell.title, status: shell.status })),
            tasks: [],
            browsers: [{ browser_id: 'br_fake_1', tabs: 1 }],
            sessions: [],
            desktop_lock: { held: false },
          },
        }
      case 'node.cancel':
        return { ok: true, result: { cancelled: true } }
      case 'node.release':
        return { ok: true, result: { released: { shells: this.shells.size, tabs: 0, tasks: 0 } } }
      default:
        return { ok: false, error: { code: 'unknown_op', message: `fake node does not implement op "${op}"` } }
    }
  }

  // ---------------------------------------------------------------- shutdown

  shutdown(reason, exitCode = 0) {
    if (this.shuttingDown) return
    this.shuttingDown = true
    this.exitCode = exitCode
    this.stopHeartbeat()
    if (this.socket !== null && this.socket.readyState === 1 && this.authenticated) {
      // Best-effort announcement per docs/protocol.md §4.5.
      this.send({
        v: PROTOCOL_VERSION,
        type: 'request',
        request_id: `req_${randomBytes(8).toString('hex')}`,
        dsh_session_id: 'fake-node-shutdown',
        op: 'node.going_offline',
        params: { reason: 'user_exit' },
        deadline_ms: 250,
      })
      setTimeout(() => {
        try {
          this.socket?.close(1000, 'going offline')
        } catch {
          // ignore
        }
        emit('bye', { reason, exit_code: exitCode })
        setTimeout(() => process.exit(exitCode), 250).unref?.()
      }, 250)
      return
    }
    emit('bye', { reason, exit_code: exitCode })
    process.exitCode = exitCode
    // Give stdout a tick to flush, then exit.
    setTimeout(() => process.exit(exitCode), 10).unref?.()
  }
}

/** Reconnect with the documented 1 s → 30 s backoff. */
function scheduleReconnect(node) {
  const delay = RECONNECT_DELAYS_MS[Math.min(node.reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)]
  node.reconnectAttempt += 1
  emit('reconnect', { attempt: node.reconnectAttempt, delay_ms: delay })
  node.reconnectTimer = setTimeout(() => {
    node.reconnectTimer = null
    node.connect()
  }, delay)
}

// --------------------------------------------------------------------- main

function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    note(error.message)
    process.stderr.write(`${usage()}\n`)
    process.exit(2)
  }
  if (options.help) {
    process.stdout.write(`${usage()}\n`)
    process.exit(0)
  }
  quietMode = options.quiet
  if (options.url === null) {
    note('--url is required')
    process.stderr.write(`${usage()}\n`)
    process.exit(2)
  }
  if (options.pair === null && options.nodeId === null && options.state === null) {
    note('provide --pair CODE, or --node-id/--token, or --state FILE with stored credentials')
    process.stderr.write(`${usage()}\n`)
    process.exit(2)
  }
  const node = new FakeNode(options)
  node.start()
}

main()
