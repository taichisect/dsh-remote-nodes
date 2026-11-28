/**
 * Reverse-node channel: one WebSocket per node, hello/authentication, request
 * multiplexing, reconnect probe replay, heartbeat and notification handling.
 *
 * Implements docs/protocol.md §2–§4. The registry owns durable state; this module
 * keeps volatile per-connection state and the bounded pending-request map.
 *
 * @module host-plugin/lib/channel
 */

import { CLOSE, UpgradeServer } from './ws.js'
import * as P from './protocol.js'

const DEFAULT_CONFIG = {
  heartbeatMs: P.HEARTBEAT_INTERVAL_MS,
  deadAfterMs: P.DEAD_AFTER_MS,
  helloTimeoutMs: P.HELLO_TIMEOUT_MS,
  reconnectGraceMs: P.DEFAULT_RECONNECT_GRACE_MS,
  maxPendingPerSession: P.DEFAULT_MAX_PENDING_PER_SESSION,
  maxPendingPerNode: P.DEFAULT_MAX_PENDING_PER_NODE,
  maxMessageBytes: P.MAX_MESSAGE_BYTES,
}

/** Error raised for host-side channel failures; `code` is a stable string. */
export class ChannelError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'ChannelError'
    this.code = code
  }
}

/** The requested node has no live authenticated connection. */
export class NodeOfflineError extends ChannelError {
  constructor(nodeId) {
    super('offline', `node "${nodeId}" is not connected`)
    this.name = 'NodeOfflineError'
    this.nodeId = nodeId
  }
}

/** A pending-request limit or node-side capacity limit was hit. */
export class HostBusyError extends ChannelError {
  constructor(message) {
    super('busy', message)
    this.name = 'HostBusyError'
  }
}

/** Live state of one node connection. */
class NodeConnection {
  constructor(manager, ws) {
    this.manager = manager
    this.ws = ws
    this.remoteAddress = ws.remoteAddress
    this.state = 'awaiting_hello'
    this.nodeId = null
    this.hello = null
    this.connectedAt = null
    this.helloTimer = null
    this.heartbeatTimer = null
  }

  get lastActivityAt() {
    return this.ws.lastActivityAt
  }

  send(message) {
    return this.ws.send(message)
  }

  startHelloTimer() {
    this.clearHelloTimer()
    const timeout = this.manager.config.helloTimeoutMs
    this.helloTimer = setTimeout(() => {
      this.helloTimer = null
      if (this.state === 'authenticated' || this.state === 'closed') return
      void this.send(P.buildHelloError('bad_protocol', 'no hello message within the authentication window'))
      this.close(CLOSE.POLICY_VIOLATION, 'hello timeout')
    }, timeout)
    this.helloTimer.unref?.()
  }

  clearHelloTimer() {
    if (this.helloTimer !== null) {
      clearTimeout(this.helloTimer)
      this.helloTimer = null
    }
  }

  startHeartbeat() {
    this.stopHeartbeat()
    const { heartbeatMs, deadAfterMs } = this.manager.config
    this.heartbeatTimer = setInterval(() => {
      if (this.state !== 'authenticated') return
      const idleMs = Date.now() - this.lastActivityAt
      if (idleMs > deadAfterMs) {
        this.manager.logger.warn?.(`remote-nodes: node ${this.nodeId ?? '(unknown)'} stopped responding (${idleMs} ms); closing`)
        this.close(CLOSE.POLICY_VIOLATION, 'heartbeat timeout')
        return
      }
      void this.send(P.buildPing())
    }, heartbeatMs)
    this.heartbeatTimer.unref?.()
  }

  stopHeartbeat() {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
  }

  close(code = CLOSE.NORMAL, reason = '') {
    this.clearHelloTimer()
    this.stopHeartbeat()
    if (this.state !== 'closed') this.state = 'closed'
    this.ws.close(code, reason)
  }

  terminate() {
    this.clearHelloTimer()
    this.stopHeartbeat()
    this.state = 'closed'
    this.ws.terminate()
  }
}

/** Map a hello_error code to the WebSocket close code used after it. */
function helloCloseCode(code) {
  return code === 'bad_protocol' ? CLOSE.PROTOCOL_ERROR : CLOSE.POLICY_VIOLATION
}

/** The reverse-channel server owned by the plugin. */
export class ChannelServer {
  /**
   * @param {{
   *   registry: import('./registry.js').Registry,
   *   logger?: object,
   *   config?: object,
   * }} options
   */
  constructor({ registry, logger = {}, config = {} }) {
    this.registry = registry
    this.logger = logger
    this.config = { ...DEFAULT_CONFIG, ...config }
    this.upgradeServer = new UpgradeServer({ maxMessageBytes: this.config.maxMessageBytes })
    /** @type {Map<string, NodeConnection>} nodeId -> live connection */
    this.connections = new Map()
    /** @type {Set<NodeConnection>} connections that have not sent hello yet */
    this.preAuth = new Set()
    /** @type {Map<string, object>} request_id -> pending entry */
    this.pending = new Map()
    /** @type {Map<string, {onOutput?: Function, onExit?: Function}>} node\0terminal -> browser bridge handlers */
    this.terminalSubscriptions = new Map()
    /** @type {Map<string, number>} nodeId -> pending count */
    this.nodePending = new Map()
    /** @type {Map<string, number>} dsh_session_id -> pending count */
    this.sessionPending = new Map()
    this.disposed = false
    this.startedAt = Date.now()
    this.heartbeatMs = this.config.heartbeatMs
  }

  // ---------------------------------------------------------------- sockets

  /**
   * Handle one DSH upgrade request. Owns the socket from here on.
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:stream').Duplex} socket
   * @param {Buffer} head
   */
  handleUpgrade(req, socket, head) {
    if (this.disposed) {
      try {
        socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
      } catch {
        // ignore
      }
      socket.destroy()
      return null
    }
    const ws = this.upgradeServer.handleUpgrade(req, socket, head)
    if (ws === null) return null
    const connection = new NodeConnection(this, ws)
    this.preAuth.add(connection)
    ws.on('message', text => {
      this._handleText(connection, text)
    })
    ws.on('binary', () => {
      connection.close(CLOSE.UNSUPPORTED_DATA, 'binary frames are not used by protocol v1')
    })
    ws.on('close', () => this._onConnectionClosed(connection))
    ws.on('error', error => {
      this.logger.debug?.(`remote-nodes: socket error on ${connection.nodeId ?? 'unauthenticated connection'}: ${error?.message ?? error}`)
    })
    connection.startHelloTimer()
    return connection
  }

  // ------------------------------------------------------------ message flow

  /** Route one inbound text message. */
  _handleText(connection, text) {
    if (this.disposed) return
    const parsed = P.parseEnvelope(text)
    if (!parsed.ok) {
      if (connection.state === 'awaiting_hello') {
        void (async () => {
          await connection.send(P.buildHelloError(parsed.code, parsed.message))
          connection.close(CLOSE.PROTOCOL_ERROR, parsed.code)
        })()
      } else {
        connection.close(CLOSE.PROTOCOL_ERROR, parsed.code)
      }
      return
    }
    const message = parsed.message
    if (connection.state === 'awaiting_hello' || connection.state === 'authenticating') {
      if (message.type !== 'hello' || connection.state === 'authenticating') {
        void (async () => {
          await connection.send(P.buildHelloError('bad_hello', 'hello must be the first message'))
          connection.close(CLOSE.POLICY_VIOLATION, 'bad_hello')
        })()
        return
      }
      this._handleHello(connection, message)
      return
    }
    if (connection.state !== 'authenticated') return
    this._handleAuthenticatedMessage(connection, message)
  }

  /** Validate credentials, pair or register, and activate the connection. */
  _handleHello(connection, message) {
    connection.state = 'authenticating'
    void (async () => {
      try {
        const validated = P.validateHello(message)
        if (!validated.ok) {
          this._rejectHello(connection, validated.code, validated.message)
          return
        }
        const hello = validated.hello
        await this.registry.ready
        if (this.disposed || connection.state === 'closed') return
        let nodeId
        let token
        let newRun = false
        if (hello.mode === 'pair') {
          const pairing = this.registry.takePairing({ code: hello.pairingCode, ip: connection.remoteAddress })
          if (!pairing.ok) {
            this._rejectHello(connection, pairing.code, pairing.message)
            return
          }
          const created = await this.registry.createPairedNode({
            name: hello.name,
            platform: hello.os,
            appVersion: hello.app,
            capabilities: hello.capabilities,
            nodeRunId: hello.nodeRunId,
            terminal: hello.terminal,
            terminals: hello.terminals,
            features: hello.features,
          })
          nodeId = created.nodeId
          token = created.token
          newRun = true
          this.logger.info?.(`remote-nodes: paired new node ${nodeId} ("${hello.name}")`)
        } else {
          if (hello.instanceId !== null && hello.instanceId !== this.registry.instanceId) {
            this._rejectHello(connection, 'instance_mismatch', 'this node is paired with a different DSH instance; re-pair it')
            return
          }
          const verified = this.registry.verifyToken(hello.nodeId, hello.token)
          if (!verified.ok) {
            this._rejectHello(connection, verified.code, verified.message)
            return
          }
          newRun = this.registry.markConnected(hello.nodeId, hello).newRun
          nodeId = hello.nodeId
        }
        if (this.disposed || connection.state === 'closed') return
        await this._activate(connection, { nodeId, token, newRun, hello })
      } catch (error) {
        this.logger.error?.(`remote-nodes: hello failed: ${error?.message ?? error}`)
        this._rejectHello(connection, 'internal', 'the host could not complete authentication')
      }
    })()
  }

  /** Send `hello_error` then close. */
  _rejectHello(connection, code, message) {
    void (async () => {
      await connection.send(P.buildHelloError(code, message))
      connection.close(helloCloseCode(code), code)
    })()
  }

  /** Finish a successful hello: register the node and re-sync pending work. */
  async _activate(connection, { nodeId, token, newRun, hello }) {
    if (this.disposed || connection.state === 'closed' || connection.ws.isClosed) return
    connection.clearHelloTimer()
    connection.state = 'authenticated'
    connection.nodeId = nodeId
    connection.hello = hello
    connection.connectedAt = Date.now()
    this.preAuth.delete(connection)

    const previous = this.connections.get(nodeId)
    this.connections.set(nodeId, connection)
    if (previous && previous !== connection) {
      this.logger.info?.(`remote-nodes: node ${nodeId} reconnected; closing the previous connection`)
      previous.close(CLOSE.REPLACED, 'replaced by a new connection with the same node id')
    }

    const acknowledged = await connection.send(P.buildHelloOk({
      instanceId: this.registry.instanceId,
      nodeId,
      token,
      heartbeatMs: this.heartbeatMs,
      newRun,
    }))
    if (!acknowledged || this.disposed || connection.ws.isClosed) {
      // The node vanished between authentication and hello_ok: do not start a
      // heartbeat on a dead socket (no close event can arrive anymore).
      connection.clearHelloTimer()
      connection.stopHeartbeat()
      connection.state = 'closed'
      if (this.connections.get(nodeId) === connection) this.connections.delete(nodeId)
      return
    }
    this.registry.markSeen(nodeId)
    connection.startHeartbeat()
    this.logger.info?.(`remote-nodes: node ${nodeId} ("${hello.name}") connected (${hello.os || 'unknown OS'}${newRun ? ', new run' : ''})`)

    this._sendHostState(connection)
    this._probePending(connection)
  }

  /** Ask the node for cached results of requests still pending for it. */
  _probePending(connection) {
    const requestIds = []
    for (const entry of this.pending.values()) {
      if (entry.nodeId !== connection.nodeId || entry.settled) continue
      entry.connection = connection
      requestIds.push(entry.requestId)
    }
    if (requestIds.length === 0) return
    this.logger.info?.(`remote-nodes: probing ${requestIds.length} retained request(s) on node ${connection.nodeId}`)
    void connection.send(P.buildProbe(requestIds))
  }

  /** Route one message from an authenticated node. */
  _handleAuthenticatedMessage(connection, message) {
    switch (message.type) {
      case 'result':
        this._handleResult(connection, message)
        break
      case 'probe_result':
        this._handleProbeResult(connection, message)
        break
      case 'ping': {
        const validated = P.validatePingPong(message)
        if (validated.ok) void connection.send(P.buildPong(validated.nonce))
        break
      }
      case 'pong':
        // Any traffic already refreshed lastActivityAt in the socket layer.
        break
      case 'notify':
        this._handleNotify(connection, message)
        break
      case 'hello':
        connection.close(CLOSE.POLICY_VIOLATION, 'duplicate hello')
        break
      case 'request':
        this._handleNodeRequest(connection, message)
        break
      default:
        // Unknown types are ignored for forward compatibility.
        break
    }
  }

  /** A node answered one request. */
  _handleResult(connection, message) {
    const validated = P.validateResult(message)
    if (!validated.ok) {
      connection.close(CLOSE.PROTOCOL_ERROR, validated.message)
      return
    }
    const result = validated.result
    const entry = this.pending.get(result.requestId)
    if (!entry || entry.settled) {
      // Late result after timeout/abort: harmless, never replayed.
      this.logger.debug?.(`remote-nodes: ignoring result for unknown request ${result.requestId}`)
      return
    }
    if (entry.nodeId !== connection.nodeId) {
      this.logger.warn?.(`remote-nodes: node ${connection.nodeId} answered a request owned by another node; ignoring`)
      return
    }
    if (result.ok) {
      this._settle(entry, { ok: true, result: result.result })
    } else {
      this._settle(entry, { ok: false, error: result.error })
    }
  }

  /** A node answered a reconnect probe. */
  _handleProbeResult(connection, message) {
    const validated = P.validateProbeResult(message)
    if (!validated.ok) {
      connection.close(CLOSE.PROTOCOL_ERROR, validated.message)
      return
    }
    const { results, unknown } = validated.probe
    for (const result of results) {
      const entry = this.pending.get(result.requestId)
      if (!entry || entry.settled || entry.nodeId !== connection.nodeId) continue
      if (result.ok) this._settle(entry, { ok: true, result: result.result })
      else this._settle(entry, { ok: false, error: result.error })
    }
    for (const requestId of unknown) {
      const entry = this.pending.get(requestId)
      if (!entry || entry.settled || entry.nodeId !== connection.nodeId) continue
      this._settle(entry, {
        ok: false,
        status: 'unknown',
        error: {
          code: 'unknown',
          message: 'the node no longer holds a result for this request (it restarted or the result expired)',
        },
      })
    }
  }

  /** Unsolicited node notification. */
  _handleNotify(connection, message) {
    const validated = P.validateNotify(message)
    if (!validated.ok) {
      connection.close(CLOSE.PROTOCOL_ERROR, validated.message)
      return
    }
    const notify = validated.notify
    const terminalNotification = notify.kind === 'terminal_output' || notify.kind === 'terminal_exit'
    if (connection.hello && !terminalNotification) {
      connection.hello = {
        ...connection.hello,
        ...(notify.state ? { state: notify.state } : {}),
        queued: notify.queued,
        running: notify.running,
        desktopBusy: notify.desktopBusy,
        browser: notify.browser ?? connection.hello.browser,
        ...(notify.terminal !== undefined ? { terminal: notify.terminal } : {}),
        ...(notify.terminals !== undefined ? { terminals: notify.terminals } : {}),
      }
    }
    if (connection.nodeId) {
      this.registry.markSeen(connection.nodeId)
      if (notify.terminal !== undefined) {
        this.registry.updateTerminal(connection.nodeId, notify.terminal, notify.terminals)
      }
      if (terminalNotification) this._dispatchTerminal(connection.nodeId, notify)
    }
    if (notify.kind === 'going_offline') {
      this._handleGoingOffline(connection, 'the node app is going offline')
      return
    }
    if (notify.kind === 'pairing_revoked') {
      // The node reports that its pairing no longer exists (for example it was
      // deleted on another DSH instance): drop the row instead of archiving it.
      void (async () => {
        if (!connection.nodeId) return
        this.dropNode(connection.nodeId, 'pairing_revoked')
        await this.registry.deleteNode(connection.nodeId)
      })()
    }
  }

  /**
   * Subscribe one browser terminal bridge to a node terminal's live output.
   * @param {string} nodeId
   * @param {string} terminalId
   * @param {{onOutput?: Function, onExit?: Function}} handlers
   * @returns {() => void}
   */
  subscribeTerminal(nodeId, terminalId, handlers) {
    const key = `${nodeId}\0${terminalId}`
    this.terminalSubscriptions.set(key, handlers)
    return () => {
      if (this.terminalSubscriptions.get(key) === handlers) this.terminalSubscriptions.delete(key)
    }
  }

  _dispatchTerminal(nodeId, notify) {
    const terminalId = typeof notify.terminalId === 'string' ? notify.terminalId : ''
    if (terminalId.length === 0) return
    const handlers = this.terminalSubscriptions.get(`${nodeId}\0${terminalId}`)
    if (!handlers) return
    try {
      if (notify.kind === 'terminal_output') {
        handlers.onOutput?.({ offset: notify.offset ?? 0, dataB64: notify.dataB64 ?? '' })
      } else {
        handlers.onExit?.({ exitCode: notify.exitCode ?? null })
      }
    } catch (error) {
      this.logger.warn?.(`remote-nodes: terminal handler failed: ${error?.message ?? error}`)
    }
  }

  _failTerminalSubscriptions(nodeId, code) {
    const prefix = `${nodeId}\0`
    for (const [key, handlers] of [...this.terminalSubscriptions]) {
      if (!key.startsWith(prefix)) continue
      this.terminalSubscriptions.delete(key)
      try {
        handlers.onExit?.({ code })
      } catch {
        // bridge teardown must not throw
      }
    }
  }

  /** A node-originated request envelope (only `node.going_offline` is defined). */
  _handleNodeRequest(connection, message) {
    const requestId = typeof message.request_id === 'string' ? message.request_id : null
    if (requestId === null) return
    if (message.op === 'node.going_offline') {
      void connection.send(P.buildResult({ requestId, ok: true, result: { acknowledged: true } }))
      this._handleGoingOffline(connection, 'the node announced it is going offline')
      return
    }
    void connection.send(P.buildResult({
      requestId,
      ok: false,
      error: { code: 'unknown_op', message: `the host does not implement op "${message.op}"` },
    }))
  }

  /** Mark a node offline immediately and settle its pending requests as unknown. */
  _handleGoingOffline(connection, reason) {
    if (connection.nodeId) {
      this.logger.info?.(`remote-nodes: node ${connection.nodeId} is going offline (${reason})`)
      this._settleNodePending(connection.nodeId, {
        ok: false,
        status: 'unknown',
        error: { code: 'unknown', message: 'the node went offline before reporting a result' },
      })
      if (this.connections.get(connection.nodeId) === connection) this.connections.delete(connection.nodeId)
      this.registry.markSeen(connection.nodeId)
    }
    connection.close(CLOSE.NORMAL, 'node going offline')
  }

  /** Socket/connection teardown. */
  _onConnectionClosed(connection) {
    connection.clearHelloTimer()
    connection.stopHeartbeat()
    this.preAuth.delete(connection)
    const nodeId = connection.nodeId
    if (!nodeId) return
    const current = this.connections.get(nodeId)
    if (current !== connection) return
    this.connections.delete(nodeId)
    this._failTerminalSubscriptions(nodeId, 'connection_lost')
    if (this.disposed) return
    this.registry.markSeen(nodeId)
    const retained = [...this.pending.values()].filter(entry => entry.nodeId === nodeId && !entry.settled)
    if (retained.length > 0) {
      this.logger.info?.(`remote-nodes: node ${nodeId} disconnected; keeping ${retained.length} request(s) pending for ${this.config.reconnectGraceMs} ms`)
      for (const entry of retained) this._scheduleGrace(entry)
    }
  }

  // ------------------------------------------------------- pending requests

  /** Start the reconnect grace timer for one retained request. */
  _scheduleGrace(entry) {
    if (entry.settled || entry.graceTimer !== null) return
    entry.graceTimer = setTimeout(() => {
      entry.graceTimer = null
      if (entry.settled) return
      this._settle(entry, {
        ok: false,
        status: 'unknown',
        error: {
          code: 'connection_lost',
          message: `the node connection was lost and did not recover within ${this.config.reconnectGraceMs} ms`,
        },
      })
    }, this.config.reconnectGraceMs)
    entry.graceTimer.unref?.()
  }

  /** Create a request round-trip promise. */
  request(nodeId, dshSessionId, op, params = {}, options = {}) {
    if (this.disposed) {
      return Promise.reject(new ChannelError('host_reloading', 'the remote-nodes host plugin is reloading'))
    }
    const connection = this.connections.get(nodeId)
    if (!connection || connection.state !== 'authenticated') {
      return Promise.reject(new NodeOfflineError(nodeId))
    }
    const nodeCount = this.nodePending.get(nodeId) ?? 0
    if (nodeCount >= this.config.maxPendingPerNode) {
      return Promise.reject(new HostBusyError(`node "${nodeId}" already has ${nodeCount} pending requests; wait for them to finish`))
    }
    const sessionCount = this.sessionPending.get(String(dshSessionId)) ?? 0
    if (sessionCount >= this.config.maxPendingPerSession) {
      return Promise.reject(new HostBusyError(`this DSH session already has ${sessionCount} pending remote requests; wait for them to finish`))
    }
    const requestId = P.newRequestId()
    if (this.pending.has(requestId)) {
      return Promise.reject(new ChannelError('internal', 'request id collision; retry the tool call'))
    }
    const deadlineMs = P.clampInt(options.timeoutMs, 1000, 24 * 60 * 60 * 1000, P.DEFAULT_REQUEST_DEADLINE_MS)

    /** @type {object} */
    const entry = {
      requestId,
      nodeId,
      dshSessionId: String(dshSessionId),
      op,
      params,
      startedAt: Date.now(),
      settled: false,
      graceTimer: null,
      safetyTimer: null,
      abortCleanup: null,
      resolve: null,
      reject: null,
    }
    const promise = new Promise((resolve, reject) => {
      entry.resolve = resolve
      entry.reject = reject
    })
    this.pending.set(requestId, entry)
    this.nodePending.set(nodeId, nodeCount + 1)
    this.sessionPending.set(entry.dshSessionId, sessionCount + 1)

    const signal = options.signal
    if (signal !== undefined) {
      if (signal.aborted) {
        this._settleReject(entry, new ChannelError('aborted', 'the request was cancelled before it was sent'))
        return promise
      }
      const onAbort = () => {
        this._settleReject(entry, new ChannelError('aborted', 'the request was cancelled'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      entry.abortCleanup = () => signal.removeEventListener('abort', onAbort)
    }

    entry.safetyTimer = setTimeout(() => {
      entry.safetyTimer = null
      this._settleReject(entry, new ChannelError('timeout', `node "${nodeId}" did not answer "${op}" in time`))
    }, deadlineMs + 10000)
    entry.safetyTimer.unref?.()

    void connection.send(P.buildRequest({
      requestId,
      dshSessionId: entry.dshSessionId,
      op,
      params,
      deadlineMs,
    })).then(sent => {
      if (!sent) {
        this._settleReject(entry, new ChannelError('connection_lost', 'the node connection closed before the request was sent'))
      }
    }).catch(() => {
      this._settleReject(entry, new ChannelError('connection_lost', 'the node connection failed before the request was sent'))
    })
    this._sendHostState(connection)
    return promise
  }

  /** Resolve a successful or node-error outcome and release bookkeeping. */
  _settle(entry, outcome) {
    if (entry.settled) return
    entry.settled = true
    entry.resolve(outcome)
    this._cleanupEntry(entry)
  }

  /** Reject with a host-side error (timeout/abort/offline/reloading). */
  _settleReject(entry, error) {
    if (entry.settled) return
    entry.settled = true
    entry.reject(error)
    this._cleanupEntry(entry)
  }

  /** Remove all timers, listeners and counters for an entry. */
  _cleanupEntry(entry) {
    if (entry.graceTimer !== null) {
      clearTimeout(entry.graceTimer)
      entry.graceTimer = null
    }
    if (entry.safetyTimer !== null) {
      clearTimeout(entry.safetyTimer)
      entry.safetyTimer = null
    }
    if (typeof entry.abortCleanup === 'function') {
      entry.abortCleanup()
      entry.abortCleanup = null
    }
    this.pending.delete(entry.requestId)
    const nodeCount = (this.nodePending.get(entry.nodeId) ?? 1) - 1
    if (nodeCount <= 0) this.nodePending.delete(entry.nodeId)
    else this.nodePending.set(entry.nodeId, nodeCount)
    const sessionCount = (this.sessionPending.get(entry.dshSessionId) ?? 1) - 1
    if (sessionCount <= 0) this.sessionPending.delete(entry.dshSessionId)
    else this.sessionPending.set(entry.dshSessionId, sessionCount)
    const connection = this.connections.get(entry.nodeId)
    if (connection && connection.state === 'authenticated') this._sendHostState(connection)
  }

  /** Settle every pending request of one node with the same outcome. */
  _settleNodePending(nodeId, outcome) {
    for (const entry of [...this.pending.values()]) {
      if (entry.nodeId === nodeId && !entry.settled) this._settle(entry, outcome)
    }
  }

  /** Send an advisory `host_state` snapshot for one connection. */
  _sendHostState(connection) {
    if (!connection || connection.state !== 'authenticated') return
    const entries = [...this.pending.values()].filter(entry => entry.nodeId === connection.nodeId)
    void connection.send(P.buildHostState({
      pendingRequests: entries.length,
      sessions: entries.map(entry => entry.dshSessionId),
    }))
  }

  // -------------------------------------------------------------- inspection

  /** Whether a node currently has an authenticated connection. */
  isOnline(nodeId) {
    const connection = this.connections.get(nodeId)
    return connection !== undefined && connection.state === 'authenticated'
  }

  /** Number of live authenticated node connections. */
  get connectionCount() {
    return this.connections.size
  }

  /** Number of pending requests (all nodes). */
  get pendingCount() {
    return this.pending.size
  }

  /** Pending count for one node. */
  pendingForNode(nodeId) {
    return this.nodePending.get(nodeId) ?? 0
  }

  /** Pending count for one DSH session (all nodes). */
  pendingForSession(dshSessionId) {
    return this.sessionPending.get(String(dshSessionId)) ?? 0
  }

  /** Volatile live state used by `remote_node_status`. */
  statusOf(nodeId) {
    const connection = this.connections.get(nodeId)
    if (!connection || connection.state !== 'authenticated') {
      return {
        online: false,
        pending_requests: this.pendingForNode(nodeId),
        node_run_id: null,
        state: 'offline',
        queued: 0,
        running: 0,
        desktop_busy: false,
        browser: null,
        elevated: null,
        app: null,
        os: null,
        capabilities: null,
        terminal: null,
        terminals: [],
        features: [],
        connected_at_ms: null,
        last_activity_ms: null,
        channel_heartbeat_ms: this.heartbeatMs,
      }
    }
    const hello = connection.hello
    return {
      online: true,
      pending_requests: this.pendingForNode(nodeId),
      node_run_id: hello?.nodeRunId ?? null,
      state: hello?.state ?? 'connected',
      queued: hello?.queued ?? 0,
      running: hello?.running ?? 0,
      desktop_busy: hello?.desktopBusy ?? false,
      browser: hello?.browser ?? null,
      elevated: hello?.elevated ?? null,
      app: hello?.app ?? null,
      os: hello?.os ?? null,
      capabilities: hello?.capabilities ?? [],
      terminal: hello?.terminal ?? null,
      terminals: hello?.terminals ?? [],
      features: hello?.features ?? [],
      connected_at_ms: connection.connectedAt,
      last_activity_ms: connection.lastActivityAt,
      channel_heartbeat_ms: this.heartbeatMs,
    }
  }

  /** Host-side channel counters for `remote_node_status` / diagnostics. */
  channelStats() {
    return {
      online_nodes: this.connections.size,
      pending_requests: this.pending.size,
      uptime_ms: Date.now() - this.startedAt,
      heartbeat_ms: this.heartbeatMs,
    }
  }

  /**
   * Remove one node's pairing: settle its pending requests as deleted, tell the
   * device its pairing is gone and close the socket. The registry row is deleted
   * by the caller afterwards, so this method never resurrects node state.
   * @param {string} nodeId
   * @param {string} [reason] - close reason recorded on the socket
   * @returns {boolean} whether a live connection was closed
   */
  dropNode(nodeId, reason = 'pairing_deleted') {
    const connection = this.connections.get(nodeId)
    this._settleNodePending(nodeId, {
      ok: false,
      status: 'unknown',
      error: { code: 'pairing_deleted', message: 'the node pairing was deleted on the host while the request was pending' },
    })
    if (!connection) return false
    this.connections.delete(nodeId)
    void connection.send(P.buildNotify('pairing_revoked')).finally(() => {
      connection.close(CLOSE.POLICY_VIOLATION, reason)
    })
    return true
  }

  /**
   * Disconnect a node and optionally notify it first (legacy revoke path kept
   * for callers that only close a connection).
   * @returns {boolean} whether a live connection was closed
   */
  kick(nodeId, kind = 'pairing_revoked') {
    const connection = this.connections.get(nodeId)
    this._settleNodePending(nodeId, {
      ok: false,
      status: 'unknown',
      error: { code: 'unknown', message: 'the node pairing was revoked while the request was pending' },
    })
    if (!connection) return false
    this.connections.delete(nodeId)
    void connection.send(P.buildNotify(kind)).finally(() => {
      connection.close(CLOSE.POLICY_VIOLATION, kind)
    })
    return true
  }

  /** Close every socket and settle every pending promise with `host_reloading`. */
  dispose() {
    if (this.disposed) return { pending: 0 }
    this.disposed = true
    for (const nodeId of [...new Set([...this.terminalSubscriptions.keys()].map(key => key.split('\0', 1)[0]))]) {
      this._failTerminalSubscriptions(nodeId, 'host_reloading')
    }
    const pending = this.pending.size
    for (const entry of [...this.pending.values()]) {
      this._settleReject(entry, new ChannelError('host_reloading', 'the remote-nodes host plugin was reloaded before the request completed'))
    }
    for (const connection of this.connections.values()) {
      connection.close(CLOSE.GOING_AWAY, 'host reloading')
    }
    this.connections.clear()
    for (const connection of this.preAuth) {
      connection.close(CLOSE.GOING_AWAY, 'host reloading')
    }
    this.preAuth.clear()
    this.upgradeServer.closeAll(CLOSE.GOING_AWAY, 'host reloading')
    this.nodePending.clear()
    this.sessionPending.clear()
    return { pending }
  }
}
