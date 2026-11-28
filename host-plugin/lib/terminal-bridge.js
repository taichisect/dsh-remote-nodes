/**
 * Owner-only WebSocket bridge between one browser sidebar terminal tab and one
 * node ConPTY terminal. The browser speaks a small JSON protocol; the node
 * speaks `terminal.*` ops and `terminal_output`/`terminal_exit` notifications.
 *
 * @module host-plugin/lib/terminal-bridge
 */

import { UpgradeServer } from './ws.js'

/** Exact upgrade path used by the Web client. */
export const TERMINAL_PATH = '/remote-nodes-admin/terminal'

const MAX_MESSAGE_BYTES = 1024 * 1024
const OPEN_TIMEOUT_MS = 30000
const OP_TIMEOUT_MS = 15000

/** Error message for a refused upgrade. */
function rejectUpgrade(socket, status, reason) {
  const body = `${status} ${reason}`
  socket.end(
    `HTTP/1.1 ${status} ${reason}\r\n` +
    'Connection: close\r\n' +
    'Cache-Control: no-store\r\n' +
    `Content-Length: ${Buffer.byteLength(body)}\r\n` +
    '\r\n' +
    body,
  )
}

/** One browser terminal WebSocket. */
class TerminalClient {
  constructor(bridge, ws, peer) {
    this.bridge = bridge
    this.ws = ws
    this.peer = peer
    this.nodeId = ''
    this.sessionId = ''
    this.terminalId = ''
    this.unsubscribe = null
    this.finished = false
    this.replaying = false
    this.pendingOutput = []
    this.inputBuffer = Buffer.alloc(0)
    this.inputTimer = null
    ws.on('message', text => {
      try {
        this._handleMessage(text)
      } catch (error) {
        this._error('bad_request', error?.message ?? String(error))
      }
    })
    ws.on('close', () => this._onSocketClosed())
    ws.on('error', () => {})
  }

  _send(value) {
    if (this.finished || this.ws.isClosed) return
    try {
      this.ws.send(JSON.stringify(value))
    } catch {
      // The socket is already gone.
    }
  }

  _error(code, message) {
    this._send({ type: 'error', code, message: String(message ?? code) })
  }

  _handleMessage(text) {
    let message
    try {
      message = JSON.parse(String(text))
    } catch {
      this._error('bad_request', 'message is not valid JSON')
      return
    }
    if (message === null || typeof message !== 'object' || Array.isArray(message)) {
      this._error('bad_request', 'message must be a JSON object')
      return
    }
    switch (message.type) {
      case 'open':
        void this._open(message)
        break
      case 'input':
        this._input(message)
        break
      case 'resize':
        this._resize(message)
        break
      case 'close':
        void this._close()
        break
      default:
        this._error('bad_request', `unknown message type "${String(message.type)}"`)
    }
  }

  async _open(message) {
    if (this.terminalId.length > 0 || this.nodeId.length > 0) {
      this._error('bad_request', 'this connection already has a terminal')
      return
    }
    const nodeId = typeof message.node_id === 'string' ? message.node_id.trim() : ''
    const sessionId = typeof message.session_id === 'string' ? message.session_id.trim() : ''
    if (nodeId.length === 0 || sessionId.length === 0) {
      this._error('bad_request', 'open requires node_id and session_id')
      return
    }
    this.nodeId = nodeId
    this.sessionId = sessionId
    const params = {
      cwd: typeof message.cwd === 'string' && message.cwd.length > 0 ? message.cwd : undefined,
      title: typeof message.title === 'string' && message.title.length > 0 ? message.title : undefined,
      cols: Number.isInteger(message.cols) ? message.cols : 120,
      rows: Number.isInteger(message.rows) ? message.rows : 30,
    }
    let outcome
    try {
      outcome = await this.bridge.controller.request(nodeId, sessionId, 'terminal.open', params, {
        timeoutMs: OPEN_TIMEOUT_MS,
      })
    } catch (error) {
      this._error(error?.code ?? 'internal', error?.message ?? String(error))
      this._forgetTerminal()
      return
    }
    if (outcome?.ok !== true) {
      const error = outcome?.error ?? { code: 'internal', message: 'terminal open failed' }
      this._error(error.code ?? 'internal', error.message ?? 'terminal open failed')
      this._forgetTerminal()
      this.nodeId = ''
      this.sessionId = ''
      return
    }
    const result = outcome.result ?? {}
    const terminalId = typeof result.terminal_id === 'string' ? result.terminal_id : ''
    if (terminalId.length === 0) {
      this._error('internal', 'node returned no terminal_id')
      this._forgetTerminal()
      this.nodeId = ''
      this.sessionId = ''
      return
    }
    this.terminalId = terminalId
    this.replaying = true
    this.pendingOutput = []
    this.unsubscribe = this.bridge.channel.subscribeTerminal(nodeId, terminalId, {
      onOutput: ({ offset, dataB64 }) => {
        if (this.replaying) this.pendingOutput.push({ offset, dataB64 })
        else this._send({ type: 'output', offset, data_b64: dataB64 })
      },
      onExit: ({ exitCode, code }) => {
        this._send({ type: 'exit', exit_code: exitCode ?? null, code })
        this._finish()
      },
    })
    this._send({ type: 'ready', ...result })
    void this._replayInitial(nodeId, sessionId, terminalId)
  }

  async _replayInitial(nodeId, sessionId, terminalId) {
    try {
      const outcome = await this.bridge.controller.request(nodeId, sessionId, 'terminal.read', {
        terminal_id: terminalId,
        offset: 0,
        max_bytes: 1024 * 1024,
      }, { timeoutMs: OP_TIMEOUT_MS })
      if (this.finished || this.terminalId !== terminalId) return
      if (outcome?.ok === true && outcome.result) {
        const result = outcome.result
        if (typeof result.data_b64 === 'string' && result.data_b64.length > 0) {
          this._send({ type: 'output', offset: result.offset ?? 0, data_b64: result.data_b64 })
        }
        const nextOffset = Number(result.next_offset ?? 0)
        this.replaying = false
        for (const chunk of this.pendingOutput) {
          if (Number(chunk.offset ?? 0) >= nextOffset) {
            this._send({ type: 'output', offset: chunk.offset, data_b64: chunk.dataB64 })
          }
        }
        this.pendingOutput = []
      } else {
        this.replaying = false
        for (const chunk of this.pendingOutput) {
          this._send({ type: 'output', offset: chunk.offset, data_b64: chunk.dataB64 })
        }
        this.pendingOutput = []
      }
    } catch {
      if (this.finished) return
      this.replaying = false
      for (const chunk of this.pendingOutput) {
        this._send({ type: 'output', offset: chunk.offset, data_b64: chunk.dataB64 })
      }
      this.pendingOutput = []
    }
  }

  _input(message) {
    if (this.terminalId.length === 0) {
      this._error('bad_request', 'open a terminal before sending input')
      return
    }
    if (typeof message.data_b64 !== 'string' || message.data_b64.length > MAX_MESSAGE_BYTES) {
      this._error('bad_request', 'input.data_b64 must be a bounded base64 string')
      return
    }
    let bytes
    try {
      bytes = Buffer.from(message.data_b64, 'base64')
    } catch {
      this._error('bad_request', 'input.data_b64 is not valid base64')
      return
    }
    if (bytes.length === 0) return
    this.inputBuffer = Buffer.concat([this.inputBuffer, bytes])
    if (this.inputBuffer.length >= 4096) {
      this._flushInput()
    } else if (this.inputTimer === null) {
      this.inputTimer = setTimeout(() => {
        this.inputTimer = null
        this._flushInput()
      }, 12)
      this.inputTimer.unref?.()
    }
  }

  _resize(message) {
    if (this.terminalId.length === 0) {
      this._error('bad_request', 'open a terminal before resizing')
      return
    }
    if (!Number.isInteger(message.cols) || !Number.isInteger(message.rows)) {
      this._error('bad_request', 'resize requires integer cols and rows')
      return
    }
    void this._request('terminal.resize', {
      terminal_id: this.terminalId,
      cols: message.cols,
      rows: message.rows,
    })
  }

  _flushInput() {
    if (this.inputBuffer.length === 0) return
    const data = this.inputBuffer
    this.inputBuffer = Buffer.alloc(0)
    void this._request('terminal.write', {
      terminal_id: this.terminalId,
      data_b64: data.toString('base64'),
    })
  }

  async _close() {
    this._flushInput()
    if (this.terminalId.length > 0) {
      await this._request('terminal.close', { terminal_id: this.terminalId })
    }
    this._finish()
  }

  async _request(op, params) {
    if (this.nodeId.length === 0 || this.sessionId.length === 0) return null
    try {
      const outcome = await this.bridge.controller.request(this.nodeId, this.sessionId, op, params, {
        timeoutMs: OP_TIMEOUT_MS,
      })
      if (outcome?.ok !== true && op !== 'terminal.close') {
        const error = outcome?.error ?? { code: 'internal', message: `${op} failed` }
        this._error(error.code ?? 'internal', error.message ?? `${op} failed`)
      }
      return outcome
    } catch (error) {
      if (op !== 'terminal.close') this._error(error?.code ?? 'internal', error?.message ?? String(error))
      return null
    }
  }

  _forgetTerminal() {
    if (this.unsubscribe !== null) {
      try { this.unsubscribe() } catch { /* ignore */ }
      this.unsubscribe = null
    }
    this.terminalId = ''
  }

  _onSocketClosed() {
    const nodeId = this.nodeId
    const sessionId = this.sessionId
    const terminalId = this.terminalId
    this._forgetTerminal()
    if (this.finished) return
    this.finished = true
    this.bridge.clients.delete(this)
    if (nodeId.length > 0 && sessionId.length > 0 && terminalId.length > 0) {
      // Best effort: closing the browser tab releases this one node terminal.
      void this.bridge.controller.request(nodeId, sessionId, 'terminal.close', {
        terminal_id: terminalId,
      }, { timeoutMs: OP_TIMEOUT_MS }).catch(() => {})
    }
  }

  _finish() {
    if (this.finished) return
    this.finished = true
    this.replaying = false
    this.pendingOutput = []
    if (this.inputTimer !== null) {
      clearTimeout(this.inputTimer)
      this.inputTimer = null
    }
    this._forgetTerminal()
    this.bridge.clients.delete(this)
    try { this.ws.close() } catch { /* ignore */ }
  }

  dispose() {
    this._finish()
  }
}

/** The bridge owns its own upgrade server and tracks live browser terminals. */
export class TerminalBridge {
  /**
   * @param {{
   *   channel: object,
   *   controller: object,
   *   logger?: { warn?: Function, debug?: Function, info?: Function },
   * }} options
   */
  constructor({ channel, controller, logger = {} }) {
    this.channel = channel
    this.controller = controller
    this.logger = logger
    this.upgradeServer = new UpgradeServer({ maxMessageBytes: MAX_MESSAGE_BYTES })
    this.clients = new Set()
    this.disposed = false
  }

  /**
   * Handle one owner-authenticated upgrade. The caller must check the Peer.
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:stream').Duplex} socket
   * @param {Buffer} head
   * @param {object} [peer]
   * @returns {boolean}
   */
  handleUpgrade(req, socket, head, peer) {
    if (this.disposed) {
      rejectUpgrade(socket, 503, 'Service Unavailable')
      return false
    }
    if (peer?.principal?.kind !== 'owner') {
      rejectUpgrade(socket, 403, 'Forbidden')
      return false
    }
    const ws = this.upgradeServer.handleUpgrade(req, socket, head)
    if (ws === null) return false
    this.clients.add(new TerminalClient(this, ws, peer))
    return true
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    for (const client of [...this.clients]) client.dispose()
    this.clients.clear()
    try { this.upgradeServer.closeAll(1001, 'host reloading') } catch { /* ignore */ }
  }
}
