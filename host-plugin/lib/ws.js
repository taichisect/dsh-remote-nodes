/**
 * Minimal server-side RFC 6455 WebSocket implementation.
 *
 * Only what the remote-node channel needs: HTTP upgrade handshake, masked
 * client frames, unmasked server frames, 7/16/64-bit payload lengths,
 * fragmentation/continuation, ping/pong, close handshake, a hard inbound
 * message cap and a bounded outbound stream buffer. Binary messages are not
 * part of protocol v1, but the decoder surfaces them so the caller can decide.
 *
 * No npm dependencies: only Node builtins are used.
 *
 * @module host-plugin/lib/ws
 */

import { EventEmitter } from 'node:events'
import { createHash, randomBytes } from 'node:crypto'

/** Fixed GUID used by the RFC 6455 handshake. */
export const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

/** Frame opcodes. */
export const OPCODE = Object.freeze({
  CONTINUATION: 0x0,
  TEXT: 0x1,
  BINARY: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0xa,
})

/** Close codes used by this implementation. */
export const CLOSE = Object.freeze({
  NORMAL: 1000,
  GOING_AWAY: 1001,
  PROTOCOL_ERROR: 1002,
  UNSUPPORTED_DATA: 1003,
  INVALID_PAYLOAD: 1007,
  POLICY_VIOLATION: 1008,
  TOO_LARGE: 1009,
  INTERNAL_ERROR: 1011,
  /** Application-defined: this connection was replaced by a newer one. */
  REPLACED: 4001,
})

/** Default inbound message cap (1 MiB, per docs/protocol.md §2). */
export const DEFAULT_MAX_MESSAGE_BYTES = 1024 * 1024

/** Default outbound buffer cap before a peer is considered unreachable. */
export const DEFAULT_MAX_SEND_BUFFER_BYTES = 8 * 1024 * 1024

const EMPTY = Buffer.alloc(0)
const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

/** Whether a header token list contains one case-insensitive token. */
function headerHas(value, token) {
  if (typeof value !== 'string') return false
  return value
    .split(',')
    .some(part => part.trim().toLowerCase() === token)
}

/**
 * Compute the `Sec-WebSocket-Accept` value for a client key.
 * @param {string} key - value of the `Sec-WebSocket-Key` request header.
 * @returns {string} base64 SHA-1 digest required by RFC 6455.
 */
export function acceptKey(key) {
  return createHash('sha1').update(key + WS_GUID, 'utf8').digest('base64')
}

/**
 * Validate the HTTP request headers of a WebSocket upgrade request.
 * @param {import('node:http').IncomingMessage} req
 * @returns {{ ok: true, key: string } | { ok: false, status: number, reason: string }}
 */
export function validateUpgradeRequest(req) {
  if (req.method !== 'GET') return { ok: false, status: 405, reason: 'upgrade requests must use GET' }
  if (!headerHas(req.headers.upgrade, 'websocket')) {
    return { ok: false, status: 400, reason: 'missing Upgrade: websocket header' }
  }
  if (!headerHas(req.headers.connection, 'upgrade')) {
    return { ok: false, status: 400, reason: 'missing Connection: Upgrade header' }
  }
  const version = req.headers['sec-websocket-version']
  if (version !== '13') return { ok: false, status: 426, reason: 'unsupported WebSocket version' }
  const key = req.headers['sec-websocket-key']
  if (typeof key !== 'string' || key.trim() === '') {
    return { ok: false, status: 400, reason: 'missing Sec-WebSocket-Key header' }
  }
  return { ok: true, key: key.trim() }
}

/**
 * Encode one WebSocket frame.
 * @param {number} opcode - frame opcode (see {@link OPCODE}).
 * @param {Buffer|Uint8Array|string} payload - frame payload.
 * @param {{ fin?: boolean, mask?: boolean, maskKey?: Buffer }} [options]
 *   `fin` defaults to true, `mask` to false (server frames are unmasked).
 * @returns {Buffer} encoded frame bytes.
 */
export function encodeFrame(opcode, payload = EMPTY, options = {}) {
  const fin = options.fin !== false
  const mask = options.mask === true
  const data = Buffer.isBuffer(payload)
    ? payload
    : typeof payload === 'string' ? Buffer.from(payload, 'utf8') : Buffer.from(payload ?? EMPTY)
  const length = data.length

  let header
  if (length < 126) {
    header = Buffer.alloc(2)
    header[1] = length
  } else if (length < 65536) {
    header = Buffer.alloc(4)
    header[1] = 126
    header.writeUInt16BE(length, 2)
  } else {
    header = Buffer.alloc(10)
    header[1] = 127
    header.writeBigUInt64BE(BigInt(length), 2)
  }
  header[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f)

  if (!mask) return Buffer.concat([header, data])

  header[1] |= 0x80
  const key = options.maskKey ?? randomBytes(4)
  if (key.length !== 4) throw new TypeError('maskKey must be exactly 4 bytes')
  const masked = Buffer.allocUnsafe(length)
  for (let i = 0; i < length; i += 1) masked[i] = data[i] ^ key[i & 3]
  return Buffer.concat([header, key, masked])
}

/**
 * Incremental parser for inbound client frames. Produces protocol events and
 * fails closed (returns one error and ignores further bytes) on violations.
 */
export class FrameDecoder {
  /**
   * @param {{ maxMessageBytes?: number }} [options]
   */
  constructor(options = {}) {
    this.maxMessageBytes = Number.isFinite(options.maxMessageBytes) && options.maxMessageBytes > 0
      ? Math.floor(options.maxMessageBytes)
      : DEFAULT_MAX_MESSAGE_BYTES
    this.buffer = EMPTY
    this.fragments = null
    this.fragmentsOpcode = 0
    this.fragmentsLength = 0
    this.failed = false
  }

  /**
   * Feed raw socket bytes.
   * @param {Buffer} chunk
   * @returns {{ frames: object[], error?: { code: number, reason: string } }}
   */
  push(chunk) {
    const frames = []
    if (this.failed) return { frames }
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])

    while (this.buffer.length >= 2) {
      const consumed = this._parseOne(frames)
      if (this.error !== undefined) {
        this.failed = true
        this.buffer = EMPTY
        return { frames, error: this.error }
      }
      if (consumed === 0) break
      if (consumed < 0) {
        this.failed = true
        this.buffer = EMPTY
        return { frames, error: this.error }
      }
      this.buffer = this.buffer.subarray(consumed)
    }
    return { frames }
  }

  /** Record a protocol error and stop parsing. */
  _fail(code, reason) {
    this.error = { code, reason }
    return -1
  }

  /**
   * Parse one frame from the front of the buffer.
   * @returns {number} bytes consumed, 0 when more data is needed, -1 on error
   */
  _parseOne(frames) {
    const buffer = this.buffer
    const byte0 = buffer[0]
    const byte1 = buffer[1]
    const fin = (byte0 & 0x80) !== 0
    if ((byte0 & 0x70) !== 0) return this._fail(CLOSE.PROTOCOL_ERROR, 'reserved bits must be zero')
    const opcode = byte0 & 0x0f
    const masked = (byte1 & 0x80) !== 0
    if (!masked) return this._fail(CLOSE.PROTOCOL_ERROR, 'client frames must be masked')

    let offset = 2
    let length = byte1 & 0x7f
    const isControl = opcode >= 0x8
    if (isControl) {
      if (!fin) return this._fail(CLOSE.PROTOCOL_ERROR, 'control frames must not be fragmented')
      if (length > 125) return this._fail(CLOSE.PROTOCOL_ERROR, 'control frame payload too large')
    }
    if (length === 126) {
      if (buffer.length < offset + 2) return 0
      length = buffer.readUInt16BE(offset)
      offset += 2
    } else if (length === 127) {
      if (buffer.length < offset + 8) return 0
      const big = buffer.readBigUInt64BE(offset)
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) return this._fail(CLOSE.TOO_LARGE, 'frame too large')
      length = Number(big)
      offset += 8
    }
    if (opcode === OPCODE.CONTINUATION || opcode === OPCODE.TEXT || opcode === OPCODE.BINARY) {
      if (length > this.maxMessageBytes) return this._fail(CLOSE.TOO_LARGE, 'frame exceeds the message cap')
    }
    if (opcode > OPCODE.BINARY && opcode < OPCODE.CLOSE) {
      return this._fail(CLOSE.PROTOCOL_ERROR, `unknown data opcode ${opcode}`)
    }
    if (opcode > OPCODE.PONG) return this._fail(CLOSE.PROTOCOL_ERROR, `unknown control opcode ${opcode}`)

    if (buffer.length < offset + 4) return 0
    const maskKey = buffer.subarray(offset, offset + 4)
    offset += 4
    if (buffer.length < offset + length) return 0

    const payload = Buffer.allocUnsafe(length)
    const start = offset
    for (let i = 0; i < length; i += 1) payload[i] = buffer[start + i] ^ maskKey[i & 3]

    const consumed = offset + length
    this._handleFrame({ fin, opcode, payload }, frames)
    return consumed
  }

  /** Route one complete, validated frame. */
  _handleFrame(frame, frames) {
    const { fin, opcode, payload } = frame
    if (opcode === OPCODE.PING) {
      frames.push({ type: 'ping', payload })
      return
    }
    if (opcode === OPCODE.PONG) {
      frames.push({ type: 'pong', payload })
      return
    }
    if (opcode === OPCODE.CLOSE) {
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005
      let reason = ''
      try {
        reason = payload.subarray(2).toString('utf8')
      } catch {
        reason = ''
      }
      frames.push({ type: 'close', code, reason })
      return
    }
    if (opcode === OPCODE.CONTINUATION) {
      if (this.fragments === null) {
        this._fail(CLOSE.PROTOCOL_ERROR, 'continuation frame without an open message')
        return
      }
      if (this.fragmentsLength + payload.length > this.maxMessageBytes) {
        this._fail(CLOSE.TOO_LARGE, 'message exceeds the 1 MiB cap')
        return
      }
      this.fragments.push(payload)
      this.fragmentsLength += payload.length
      if (!fin) return
      const message = Buffer.concat(this.fragments, this.fragmentsLength)
      const messageOpcode = this.fragmentsOpcode
      this.fragments = null
      this.fragmentsOpcode = 0
      this.fragmentsLength = 0
      this._emitMessage(messageOpcode, message, frames)
      return
    }
    if (this.fragments !== null) {
      this._fail(CLOSE.PROTOCOL_ERROR, 'new data frame while a fragmented message is open')
      return
    }
    if (!fin) {
      this.fragments = [payload]
      this.fragmentsOpcode = opcode
      this.fragmentsLength = payload.length
      return
    }
    if (opcode === OPCODE.BINARY) {
      frames.push({ type: 'binary', payload })
      return
    }
    this._emitMessage(opcode, payload, frames)
  }

  /** Decode a complete text/binary message. */
  _emitMessage(opcode, payload, frames) {
    if (opcode === OPCODE.BINARY) {
      frames.push({ type: 'binary', payload })
      return
    }
    let text
    try {
      text = utf8Decoder.decode(payload)
    } catch {
      this._fail(CLOSE.INVALID_PAYLOAD, 'text payload is not valid UTF-8')
      return
    }
    frames.push({ type: 'message', text })
  }
}

/** A single WebSocket connection over an already-upgraded duplex socket. */
export class WebSocketConnection extends EventEmitter {
  /**
   * @param {import('node:stream').Duplex} socket
   * @param {{ maxMessageBytes?: number, maxSendBufferBytes?: number, remoteAddress?: string }} [options]
   */
  constructor(socket, options = {}) {
    super()
    this.socket = socket
    this.remoteAddress = options.remoteAddress
    this.decoder = new FrameDecoder({ maxMessageBytes: options.maxMessageBytes })
    this.maxSendBufferBytes = Number.isFinite(options.maxSendBufferBytes) && options.maxSendBufferBytes > 0
      ? options.maxSendBufferBytes
      : DEFAULT_MAX_SEND_BUFFER_BYTES
    this.lastActivityAt = Date.now()
    this.readyState = 'open'
    this._closeSent = false
    this._closeReceived = false
    this._closeCode = CLOSE.NORMAL
    this._closeReason = ''
    this._closed = false
    this._closeTimer = null
    this._sendQueue = Promise.resolve()

    // Never crash the host because an error listener was not attached in time.
    this.on('error', () => {})
    socket.setNoDelay?.(true)
    socket.on('data', chunk => this._onData(chunk))
    socket.on('error', error => {
      this.emit('error', error)
      this._finalizeClose(1006, 'socket error', false)
    })
    socket.on('end', () => this._finalizeClose(1006, 'peer ended the connection', false))
    socket.on('close', () => {
      this._finalizeClose(
        this._closeReceived ? this._closeCode : 1006,
        this._closeReason || 'socket closed',
        this._closeSent && this._closeReceived,
      )
    })
  }

  /** Number of bytes queued in the socket write buffer. */
  get bufferedAmount() {
    return this.socket.writableLength ?? 0
  }

  /** Whether the connection has been closed (or failed). */
  get isClosed() {
    return this._closed
  }

  /** Feed raw bytes from the socket. */
  _onData(chunk) {
    if (this._closed) return
    this.lastActivityAt = Date.now()
    const { frames, error } = this.decoder.push(chunk)
    if (error) {
      this.close(error.code, error.reason)
      return
    }
    for (const frame of frames) {
      if (this._closed) break
      this._handleFrame(frame)
    }
  }

  /** React to one decoded frame. */
  _handleFrame(frame) {
    this.lastActivityAt = Date.now()
    switch (frame.type) {
      case 'message':
        if (!this._closeSent) this.emit('message', frame.text)
        break
      case 'binary':
        // Protocol v1 is text-only; the channel closes with 1003.
        this.emit('binary', frame.payload)
        break
      case 'ping':
        if (!this._closeSent) this._writeFrame(encodeFrame(OPCODE.PONG, frame.payload)).catch(() => {})
        this.emit('ping', frame.payload)
        break
      case 'pong':
        this.emit('pong', frame.payload)
        break
      case 'close': {
        this._closeReceived = true
        this._closeCode = frame.code
        this._closeReason = frame.reason
        this.readyState = 'closing'
        if (!this._closeSent) {
          this._closeSent = true
          const reason = Buffer.from(frame.reason, 'utf8').subarray(0, 123)
          const payload = Buffer.allocUnsafe(2 + reason.length)
          payload.writeUInt16BE(frame.code === 1005 ? CLOSE.NORMAL : frame.code, 0)
          reason.copy(payload, 2)
          try {
            this.socket.write(encodeFrame(OPCODE.CLOSE, payload))
          } catch {
            // the peer will see the TCP close instead
          }
        }
        try {
          this.socket.end()
        } catch {
          // ignore teardown races
        }
        setImmediate(() => this._finalizeClose(frame.code, frame.reason, true))
        break
      }
      default:
        break
    }
  }

  /** Queue one frame and resolve after the socket accepts it. */
  _writeFrame(frame) {
    if (this._closed) return Promise.resolve(false)
    const write = () => {
      if (this._closed || this.socket.destroyed) return Promise.resolve(false)
      const accepted = this.socket.write(frame)
      if (accepted) return Promise.resolve(true)
      return new Promise(resolve => {
        const timer = setTimeout(() => {
          cleanup()
          resolve(false)
        }, 10000)
        timer.unref?.()
        const onDrain = () => {
          cleanup()
          resolve(true)
        }
        const onClose = () => {
          cleanup()
          resolve(false)
        }
        const cleanup = () => {
          clearTimeout(timer)
          this.socket.removeListener('drain', onDrain)
          this.socket.removeListener('close', onClose)
        }
        this.socket.once('drain', onDrain)
        this.socket.once('close', onClose)
      })
    }
    const next = this._sendQueue.then(write, write)
    this._sendQueue = next.catch(() => {})
    return next
  }

  /**
   * Send one JSON-serializable message as a text frame.
   * @param {object|string} value
   * @returns {Promise<boolean>} false when the connection is gone or overloaded
   */
  async send(value) {
    if (this._closed || this._closeSent || this.socket.destroyed) return false
    let text
    try {
      text = typeof value === 'string' ? value : JSON.stringify(value)
    } catch {
      return false
    }
    if (typeof text !== 'string') return false
    if (this.bufferedAmount > this.maxSendBufferBytes) {
      this.close(CLOSE.TOO_LARGE, 'outbound buffer overflow')
      return false
    }
    return this._writeFrame(encodeFrame(OPCODE.TEXT, Buffer.from(text, 'utf8')))
  }

  /**
   * Start the closing handshake.
   * @param {number} [code]
   * @param {string} [reason]
   */
  close(code = CLOSE.NORMAL, reason = '') {
    if (this._closeSent || this._closed) return
    this._closeSent = true
    this.readyState = 'closing'
    this._closeCode = code
    this._closeReason = reason
    const reasonBuffer = Buffer.from(String(reason), 'utf8').subarray(0, 123)
    const payload = Buffer.allocUnsafe(2 + reasonBuffer.length)
    payload.writeUInt16BE(code, 0)
    reasonBuffer.copy(payload, 2)
    this._writeFrame(encodeFrame(OPCODE.CLOSE, payload)).catch(() => {})
    if (this._closeReceived) {
      this._finalizeClose(code, reason, true)
      return
    }
    this._closeTimer = setTimeout(() => this.terminate(), 2000)
    this._closeTimer.unref?.()
  }

  /** Destroy the socket immediately (no closing handshake). */
  terminate() {
    if (this._closed) return
    this._finalizeClose(1006, 'connection terminated', false)
  }

  /** Emit exactly one close event and clean up. */
  _finalizeClose(code, reason, wasClean) {
    if (this._closed) return
    this._closed = true
    this.readyState = 'closed'
    if (this._closeTimer !== null) {
      clearTimeout(this._closeTimer)
      this._closeTimer = null
    }
    try {
      if (!this.socket.destroyed) this.socket.destroy()
    } catch {
      // ignore teardown races
    }
    this.emit('close', { code, reason, wasClean: wasClean === true })
  }
}

/**
 * Tracks upgraded connections so a plugin unload can dispose every socket.
 * The HTTP upgrade dispatch stays with the caller (DSH `webServer.registerUpgrade`).
 */
export class UpgradeServer {
  /** @param {{ maxMessageBytes?: number, maxSendBufferBytes?: number }} [options] */
  constructor(options = {}) {
    this.options = options
    this.connections = new Set()
    this.disposed = false
  }

  /** Number of live connections. */
  get size() {
    return this.connections.size
  }

  /**
   * Complete a WebSocket handshake on an upgraded socket.
   * Returns null (after writing an HTTP error) when the request is invalid.
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:stream').Duplex} socket
   * @param {Buffer} [head] - bytes received after the HTTP headers
   * @returns {WebSocketConnection | null}
   */
  handleUpgrade(req, socket, head = EMPTY) {
    if (this.disposed) {
      this._reject(socket, 503, 'service unavailable')
      return null
    }
    const validation = validateUpgradeRequest(req)
    if (!validation.ok) {
      this._reject(socket, validation.status, validation.reason)
      return null
    }
    const accept = acceptKey(validation.key)
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n`
      + '\r\n',
    )
    const connection = new WebSocketConnection(socket, {
      ...this.options,
      remoteAddress: socket.remoteAddress,
    })
    this.connections.add(connection)
    connection.once('close', () => this.connections.delete(connection))
    if (head && head.length > 0) {
      // Deliver bytes sent with the handshake after the caller attaches its
      // message/close listeners.
      queueMicrotask(() => {
        if (!connection._closed) connection._onData(head)
      })
    }
    return connection
  }

  /** Write a plain HTTP error and destroy the socket. */
  _reject(socket, status, reason) {
    const body = `${reason}\n`
    const headers = [
      `HTTP/1.1 ${status} ${status === 400 ? 'Bad Request' : status === 405 ? 'Method Not Allowed' : status === 426 ? 'Upgrade Required' : 'Service Unavailable'}`,
      'Connection: close',
      'Content-Type: text/plain; charset=utf-8',
      `Content-Length: ${Buffer.byteLength(body)}`,
      '',
      body,
    ].join('\r\n')
    try {
      socket.write(headers)
    } catch {
      // ignore
    }
    socket.destroy()
  }

  /**
   * Close every tracked connection (used on plugin unload).
   * @param {number} [code]
   * @param {string} [reason]
   */
  closeAll(code = CLOSE.GOING_AWAY, reason = 'host shutting down') {
    this.disposed = true
    const connections = [...this.connections]
    for (const connection of connections) connection.close(code, reason)
    if (connections.length > 0) {
      const timer = setTimeout(() => {
        for (const connection of connections) connection.terminate()
      }, 500)
      timer.unref?.()
    }
  }
}
