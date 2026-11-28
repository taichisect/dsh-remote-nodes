/**
 * Controller: the host-side API used by the remote_* tools.
 *
 * Responsibilities:
 *  - resolve node targeting errors (unknown node, revoked node, offline node)
 *    into clear thrown errors before a request leaves the host;
 *  - return node-side operation errors as values (`{ ok: false, error }`) so the
 *    model can reason about them;
 *  - enforce request timeouts/aborts and forward `exec.signal`.
 *
 * @module host-plugin/lib/controller
 */

import { ChannelError } from './channel.js'
import { nodeCompatibility } from './compat.js'
import { legacyTerminal } from './terminal.js'

/** Error raised for DSH-side remote node problems. */
export class ControllerError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'ControllerError'
    this.code = code
  }
}

/** Turn a channel error into a clear tool-facing error. */
function toControllerError(error, nodeId, op) {
  if (error instanceof ControllerError) return error
  if (error instanceof ChannelError) {
    switch (error.code) {
      case 'offline':
        return new ControllerError('offline', `node "${nodeId}" is not connected`)
      case 'busy':
        return new ControllerError('busy', error.message)
      case 'timeout':
        return new ControllerError('timeout', `node "${nodeId}" did not answer "${op}" in time`)
      case 'aborted':
        return new ControllerError('aborted', `the "${op}" request to node "${nodeId}" was cancelled`)
      case 'host_reloading':
        return new ControllerError('host_reloading', 'the remote-nodes host plugin is reloading; retry the tool call')
      default:
        return new ControllerError(error.code ?? 'internal', error.message)
    }
  }
  return new ControllerError('internal', error?.message ?? String(error))
}

/** The plugin-facing API consumed by tool definitions. */
export class RemoteNodesController {
  /**
   * @param {{
   *   registry: import('./registry.js').Registry,
   *   channel: import('./channel.js').ChannelServer,
   *   logger?: object,
   *   config?: { channelPath?: string },
   * }} options
   */
  constructor({ registry, channel, logger = {}, config = {} }) {
    this.registry = registry
    this.channel = channel
    this.logger = logger
    this.channelPath = config.channelPath ?? '/remote-nodes/channel'
    this.disposed = false
  }

  /** Stable `instance_id` of this DSH installation. */
  async instanceId() {
    await this.registry.ready
    return this.registry.instanceId
  }

  /**
   * List registered nodes with live connection state.
   * @returns {Promise<{ instance_id: string, channel_path: string, channel: object, nodes: object[] }>}
   */
  async listNodes() {
    await this.registry.ready
    const nodes = this.registry.listNodes().map(node => this._mergeNode(node))
    return {
      instance_id: this.registry.instanceId,
      channel_path: this.channelPath,
      channel: this.channel.channelStats(),
      nodes,
    }
  }

  /**
   * Owner-console state: the node list plus the pairing codes that are still
   * usable. Pairing codes deliberately stay out of {@link listNodes} so agent
   * tool output never carries them.
   * @returns {Promise<object>}
   */
  async adminState() {
    const nodes = await this.listNodes()
    const now = typeof this.registry.now === 'function' ? this.registry.now() : Date.now()
    const pairings = this.registry.pairingStats().codes
      .filter(entry => !entry.used && entry.expiresAt > now)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(entry => ({
        code: entry.code,
        created_at_ms: entry.createdAt,
        expires_at_ms: entry.expiresAt,
      }))
    return { ...nodes, pairings, now_ms: now }
  }

  /** Merge the persisted row with volatile live channel state. */
  _mergeNode(node) {
    const live = this.channel.statusOf(node.node_id)
    const app = live.online ? live.app : node.app_version || null
    const features = live.online ? live.features : node.features
    const terminal = (live.online ? live.terminal : node.terminal) ?? legacyTerminal()
    return {
      node_id: node.node_id,
      name: node.name,
      online: live.online,
      state: live.state,
      node_run_id: live.online ? live.node_run_id : node.last_run_id,
      app,
      os: live.online ? live.os : node.platform || null,
      capabilities: live.online && live.capabilities !== null ? live.capabilities : node.capabilities,
      terminal,
      terminals: (live.online ? live.terminals : node.terminals) ?? [],
      features: features ?? [],
      compatibility: nodeCompatibility({ app_version: app, features }),
      elevated: live.elevated,
      queued: live.queued,
      running: live.running,
      desktop_busy: live.desktop_busy,
      browser: live.browser,
      pending_requests: live.pending_requests,
      last_seen_ms: node.last_seen_ms,
      created_at_ms: node.created_at_ms,
      revoked: node.revoked,
      revoked_at_ms: node.revoked_at_ms,
      connected_at_ms: live.connected_at_ms,
    }
  }

  /**
   * Detailed status of one node.
   * @param {string} nodeId
   */
  async statusOf(nodeId) {
    const node = await this._requireNode(nodeId)
    const status = this._mergeNode(node)
    const live = this.channel.statusOf(nodeId)
    return {
      ...status,
      last_activity_ms: live.last_activity_ms,
      channel_heartbeat_ms: live.channel_heartbeat_ms,
      pending_for_this_node: live.pending_requests,
      channel: this.channel.channelStats(),
    }
  }

  /** Resolve a registered node row or throw a clear error. */
  async _requireNode(nodeId) {
    if (typeof nodeId !== 'string' || nodeId.trim().length === 0) {
      throw new ControllerError('bad_request', 'node_id is required (call remote_node_list to list nodes)')
    }
    await this.registry.ready
    const node = this.registry.getNode(nodeId)
    if (!node) {
      throw new ControllerError('unknown_node', `unknown node "${nodeId}"; call remote_node_list to see registered nodes`)
    }
    return node
  }

  /**
   * Create a one-time pairing code.
   * @param {{ ip?: string }} [options]
   */
  async pairBegin(options = {}) {
    await this.registry.ready
    const pairing = this.registry.beginPairing({ ip: options.ip })
    // Never log the code itself; the agent shows it to the user.
    this.logger.info?.(`remote-nodes: pairing code issued (expires in ${Math.round(pairing.ttl_ms / 1000)} s)`)
    return { ...pairing, channel_path: this.channelPath }
  }

  /** Rename a paired node. */
  async rename(nodeId, name) {
    const node = await this._requireNode(nodeId)
    const result = await this.registry.rename(node.node_id, name)
    if (!result.ok) throw new ControllerError(result.code, result.message)
    return result.node
  }

  /**
   * Delete a node pairing: disconnect the device, settle its pending requests
   * as `pairing_deleted` and remove the registry row (no archived entry is kept).
   * The device keeps running but can only reconnect after a new pairing.
   */
  async deleteNode(nodeId) {
    const node = await this._requireNode(nodeId)
    const wasOnline = this.channel.isOnline(node.node_id)
    // Settle/close first so a failing state write cannot leave a live connection
    // pointing at a pairing the user believes is gone.
    this.channel.dropNode(node.node_id, 'pairing_deleted')
    const result = await this.registry.deleteNode(node.node_id)
    if (!result.ok) throw new ControllerError(result.code, result.message)
    this.logger.info?.(`remote-nodes: deleted node ${node.node_id} (${wasOnline ? 'was online' : 'was offline'})`)
    return { node_id: node.node_id, name: result.node.name, deleted: true, was_online: wasOnline }
  }

  /**
   * Dispatch one operation to a node.
   *
   * Resolves with `{ ok: true, result }` or `{ ok: false, error, status? }`
   * for node-side outcomes. Throws {@link ControllerError} for DSH-side
   * problems (unknown/offline node, timeout, cancellation, host reload).
   *
   * @param {string} nodeId
   * @param {string} dshSessionId
   * @param {string} op
   * @param {object} [params]
   * @param {{ signal?: AbortSignal, timeoutMs?: number }} [options]
   */
  async request(nodeId, dshSessionId, op, params = {}, options = {}) {
    if (this.disposed) {
      throw new ControllerError('host_reloading', 'the remote-nodes host plugin is reloading; retry the tool call')
    }
    const node = await this._requireNode(nodeId)
    if (node.revoked) {
      throw new ControllerError('revoked', `node "${nodeId}" has been revoked; pair the device again before use`)
    }
    if (typeof dshSessionId !== 'string' || dshSessionId.length === 0) {
      throw new ControllerError('bad_request', 'this tool requires an agent session')
    }
    if (!this.channel.isOnline(nodeId)) {
      const seen = node.last_seen_ms ? ` (last seen ${new Date(node.last_seen_ms).toISOString()})` : ' (it has never connected)'
      throw new ControllerError('offline', `node "${nodeId}" is not connected${seen}`)
    }
    try {
      return await this.channel.request(nodeId, dshSessionId, op, params, options)
    } catch (error) {
      throw toControllerError(error, nodeId, op)
    }
  }

  /** Fetch the node's active resources (`node.resources`). */
  async resources(nodeId, dshSessionId, options = {}) {
    return this.request(nodeId, dshSessionId, 'node.resources', {}, options)
  }

  /** Release resources on the node (`node.release`). */
  async release(nodeId, dshSessionId, scope, id, options = {}) {
    const params = { scope }
    if (typeof id === 'string' && id.length > 0) params.id = id
    return this.request(nodeId, dshSessionId, 'node.release', params, options)
  }

  /** Settle pending requests and drop live connections (plugin unload). */
  dispose() {
    if (this.disposed) return
    this.disposed = true
    this.channel.dispose()
  }
}
