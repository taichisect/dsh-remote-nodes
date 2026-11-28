/**
 * Node registry: instance identity, paired-node records, credential hashing,
 * one-time pairing codes and atomic JSON persistence.
 *
 * Persistence follows docs/protocol.md §6 (`$DSH_HOME/remote-nodes/state.json`).
 * Raw tokens are never written: only `sha256(token)` hex digests are stored.
 *
 * @module host-plugin/lib/registry
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import * as P from './protocol.js'

/** Default state file path: `${DSH_HOME:-~/.dsh}/remote-nodes/state.json`. */
export function defaultStateFile() {
  const home = process.env.DSH_HOME && process.env.DSH_HOME.length > 0
    ? process.env.DSH_HOME
    : path.join(homedir(), '.dsh')
  return path.join(home, 'remote-nodes', 'state.json')
}

/**
 * Hash a node token exactly as stored on disk.
 * @param {string} token - raw token issued at pairing time
 * @returns {string} lowercase sha256 hex digest
 */
export function hashToken(token) {
  return createHash('sha256').update(String(token), 'utf8').digest('hex')
}

/** Constant-time comparison of two hex-encoded sha256 digests. */
function digestsEqual(leftHex, rightHex) {
  if (typeof leftHex !== 'string' || typeof rightHex !== 'string') return false
  const left = Buffer.from(leftHex, 'hex')
  const right = Buffer.from(rightHex, 'hex')
  if (left.length !== right.length || left.length !== 32) return false
  return timingSafeEqual(left, right)
}

/** Generate a healthy instance id. */
function newInstanceId() {
  return `inst_${randomBytes(8).toString('hex')}`
}

/** Generate a new node id. */
function newNodeId() {
  return `node_${randomBytes(8).toString('hex')}`
}

const TOKEN_HASH_PATTERN = /^[0-9a-f]{64}$/
const PAIRING_USED_RETENTION_MS = 60 * 1000
const PAIRING_EXPIRED_RETENTION_MS = 10 * 60 * 1000

/** Coerce a stored node row, returning null when the row is unusable. */
function sanitizeNodeRow(nodeId, row) {
  if (!P.isPlainObject(row)) return null
  if (row.node_id !== nodeId) return null
  if (typeof row.name !== 'string' || row.name.length === 0) return null
  if (!TOKEN_HASH_PATTERN.test(row.token_sha256 ?? '')) return null
  const capabilities = Array.isArray(row.capabilities)
    ? row.capabilities.filter(capability => typeof capability === 'string').slice(0, 16)
    : []
  const lastRunId = typeof row.last_run_id === 'string' ? row.last_run_id : null
  return {
    node_id: nodeId,
    name: row.name.slice(0, 128),
    token_sha256: row.token_sha256,
    platform: typeof row.platform === 'string' ? row.platform.slice(0, 256) : '',
    app_version: typeof row.app_version === 'string' ? row.app_version.slice(0, 256) : '',
    capabilities,
    terminal: P.normalizeTerminal(row.terminal),
    terminals: P.normalizeTerminalList(row.terminals),
    features: P.normalizeFeatures(row.features),
    created_at_ms: P.clampInt(row.created_at_ms, 0, Number.MAX_SAFE_INTEGER, Date.now()),
    last_seen_ms: P.clampInt(row.last_seen_ms, 0, Number.MAX_SAFE_INTEGER, 0) || null,
    last_run_id: lastRunId,
    revoked: row.revoked === true,
    revoked_at_ms: row.revoked === true
      ? P.clampInt(row.revoked_at_ms, 0, Number.MAX_SAFE_INTEGER, null)
      : null,
  }
}

/**
 * Registry of paired nodes plus the in-memory pairing-code table.
 *
 * All methods that read or mutate node state await {@link Registry#ready}; the
 * half-file is loaded once and corrupt files are moved aside so a bad file can
 * never prevent the DSH host from starting.
 */
export class Registry {
  /**
   * @param {{
   *   stateFile?: string,
   *   now?: () => number,
   *   logger?: { info?: Function, warn?: Function, error?: Function, debug?: Function },
   * }} [options]
   */
  constructor(options = {}) {
    this.stateFile = options.stateFile ?? defaultStateFile()
    this.now = options.now ?? Date.now
    this.logger = options.logger ?? { info() {}, warn() {}, error() {}, debug() {} }
    this._state = { version: 1, instance_id: '', nodes: {} }
    /** @type {Map<string, object>} canonical code -> pairing session */
    this._pairings = new Map()
    /** @type {Map<string, number[]>} ip -> attempt timestamps */
    this._pairingAttempts = new Map()
    this._loadPromise = null
    this._saveChain = Promise.resolve()
    this._saveTimer = null
    this._disposed = false
  }

  /** Resolves after the state file has been loaded (or recovered). */
  get ready() {
    if (this._loadPromise === null) this._loadPromise = this._load()
    return this._loadPromise
  }

  /** Stable instance id for this DSH installation. */
  get instanceId() {
    return this._state.instance_id
  }

  /** Load the state file, recovering from corruption. Never rejects. */
  async _load() {
    let text = null
    try {
      text = await readFile(this.stateFile, 'utf8')
    } catch (error) {
      if (error && error.code !== 'ENOENT') {
        this.logger.warn?.(`remote-nodes: could not read ${this.stateFile}: ${error.message}`)
      }
    }

    let parsed = null
    if (text !== null) {
      try {
        parsed = JSON.parse(text)
      } catch {
        parsed = null
      }
    }

    if (text !== null && !this._isValidState(parsed)) {
      await this._quarantineCorruptFile()
      parsed = null
    }

    if (parsed === null) {
      this._state = { version: 1, instance_id: '', nodes: {} }
      this.logger.warn?.('remote-nodes: starting with an empty node registry')
    } else {
      const nodes = {}
      let dropped = 0
      for (const [nodeId, row] of Object.entries(parsed.nodes)) {
        const sanitized = sanitizeNodeRow(nodeId, row)
        if (sanitized === null) dropped += 1
        else nodes[nodeId] = sanitized
      }
      if (dropped > 0) this.logger.warn?.(`remote-nodes: dropped ${dropped} invalid node record(s) from state.json`)
      this._state = {
        version: 1,
        instance_id: typeof parsed.instance_id === 'string' && parsed.instance_id.length > 0
          ? parsed.instance_id
          : newInstanceId(),
        nodes,
      }
    }

    if (this._state.instance_id.length === 0) this._state.instance_id = newInstanceId()
    // Persist immediately so the instance id is stable across restarts.
    try {
      await this.save()
    } catch (error) {
      this.logger.warn?.(`remote-nodes: could not persist the initial registry state: ${error?.message ?? error}`)
    }
  }

  /** Structural validation of a parsed state document. */
  _isValidState(parsed) {
    if (!P.isPlainObject(parsed)) return false
    if (parsed.version !== 1) return false
    if (typeof parsed.instance_id !== 'string' || parsed.instance_id.length > 128) return false
    if (!P.isPlainObject(parsed.nodes)) return false
    return true
  }

  /** Move an unreadable state file aside so operators can inspect it. */
  async _quarantineCorruptFile() {
    const corruptFile = `${this.stateFile}.corrupt`
    this.logger.warn?.(`remote-nodes: state.json is corrupt; preserving it as ${corruptFile}`)
    try {
      await rm(corruptFile, { force: true })
      await rename(this.stateFile, corruptFile)
    } catch (error) {
      this.logger.warn?.(`remote-nodes: could not preserve the corrupt state file: ${error?.message ?? error}`)
    }
  }

  /** Serialize one write of the current state. */
  async _writeState() {
    const directory = path.dirname(this.stateFile)
    await mkdir(directory, { recursive: true })
    const temporary = `${this.stateFile}.tmp`
    const body = {
      version: 1,
      instance_id: this._state.instance_id,
      nodes: this._state.nodes,
    }
    await writeFile(temporary, `${JSON.stringify(body, null, 2)}\n`, 'utf8')
    await rename(temporary, this.stateFile)
  }

  /** Persist the registry immediately (atomic temp+rename). */
  save() {
    if (this._disposed) return Promise.resolve()
    if (this._saveTimer !== null) {
      clearTimeout(this._saveTimer)
      this._saveTimer = null
    }
    const next = this._saveChain.then(() => this._writeState(), () => this._writeState())
    this._saveChain = next.catch(() => {})
    return next
  }

  /** Coalesce bursts of last-seen updates into one write. */
  saveSoon() {
    if (this._disposed || this._saveTimer !== null) return
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null
      this.save().catch(error => {
        this.logger.warn?.(`remote-nodes: background registry save failed: ${error?.message ?? error}`)
      })
    }, 2000)
    this._saveTimer.unref?.()
  }

  /** Flush pending writes and stop timers. */
  async dispose() {
    if (this._disposed) return
    const hadPendingWrite = this._saveTimer !== null
    if (this._saveTimer !== null) {
      clearTimeout(this._saveTimer)
      this._saveTimer = null
    }
    this._disposed = true
    if (hadPendingWrite) {
      const next = this._saveChain.then(() => this._writeState(), () => this._writeState())
      this._saveChain = next.catch(() => {})
    }
    try {
      await this._saveChain
    } catch {
      // best effort during unload
    }
  }

  /** Public (credential-free) view of one node row. */
  publicNode(node) {
    if (!node) return undefined
    return {
      node_id: node.node_id,
      name: node.name,
      platform: node.platform,
      app_version: node.app_version,
      capabilities: [...node.capabilities],
      terminal: node.terminal ?? null,
      terminals: [...node.terminals],
      features: [...node.features],
      created_at_ms: node.created_at_ms,
      last_seen_ms: node.last_seen_ms,
      last_run_id: node.last_run_id,
      revoked: node.revoked,
      revoked_at_ms: node.revoked_at_ms,
    }
  }

  /** Raw node row by id (contains the token digest; host-internal only). */
  getNode(nodeId) {
    return this._state.nodes[nodeId]
  }

  /** Whether a node id is registered (and not revoked). */
  isKnownNode(nodeId) {
    const node = this._state.nodes[nodeId]
    return node !== undefined && node.revoked !== true
  }

  /** Credential-free node list sorted by creation time. */
  listNodes() {
    return Object.values(this._state.nodes)
      .sort((left, right) => (left.created_at_ms ?? 0) - (right.created_at_ms ?? 0))
      .map(node => this.publicNode(node))
  }

  /** Number of registered nodes (including revoked ones). */
  get nodeCount() {
    return Object.keys(this._state.nodes).length
  }

  /**
   * Verify a node credential in constant time.
   * @returns {{ ok: true, node: object } | { ok: false, code: 'unknown_node'|'revoked'|'unauthorized', message: string }}
   */
  verifyToken(nodeId, token) {
    const node = typeof nodeId === 'string' ? this._state.nodes[nodeId] : undefined
    if (!node) return { ok: false, code: 'unknown_node', message: 'this node is not registered with this DSH instance' }
    if (node.revoked) return { ok: false, code: 'revoked', message: 'this node pairing has been revoked' }
    if (typeof token !== 'string' || token.length === 0) {
      return { ok: false, code: 'unauthorized', message: 'node token is missing' }
    }
    let digest
    try {
      digest = hashToken(token)
    } catch {
      return { ok: false, code: 'unauthorized', message: 'node token is invalid' }
    }
    if (!digestsEqual(node.token_sha256, digest)) {
      return { ok: false, code: 'unauthorized', message: 'node token is not valid' }
    }
    return { ok: true, node }
  }

  /**
   * Create a new paired node row and issue its one-time token.
   * @returns {{ nodeId: string, token: string, node: object }} the raw token is returned to the node once
   */
  async createPairedNode({
    name, platform = '', appVersion = '', capabilities = [], nodeRunId = null,
    terminal = null, terminals = [], features = [],
  } = {}) {
    let nodeId = newNodeId()
    while (this._state.nodes[nodeId] !== undefined) nodeId = newNodeId()
    const token = randomBytes(32).toString('base64url')
    const now = this.now()
    const node = {
      node_id: nodeId,
      name: P.boundedString(name, 128, 'Windows node').trim() || 'Windows node',
      token_sha256: hashToken(token),
      platform: P.boundedString(platform, 256, ''),
      app_version: P.boundedString(appVersion, 256, ''),
      capabilities: Array.isArray(capabilities)
        ? capabilities.filter(capability => typeof capability === 'string').slice(0, 16)
        : [],
      terminal: P.normalizeTerminal(terminal),
      terminals: P.normalizeTerminalList(terminals),
      features: P.normalizeFeatures(features),
      created_at_ms: now,
      last_seen_ms: now,
      last_run_id: typeof nodeRunId === 'string' ? nodeRunId : null,
      revoked: false,
      revoked_at_ms: null,
    }
    this._state.nodes[nodeId] = node
    await this.save()
    return { nodeId, token, node: this.publicNode(node) }
  }

  /**
   * Record a successful register-mode hello and report whether this is a new
   * node process run (`new_run`, docs/protocol.md §3.2).
   * @returns {{ newRun: boolean, node: object }}
   */
  markConnected(nodeId, hello) {
    const node = this._state.nodes[nodeId]
    if (!node) return { newRun: false, node: undefined }
    const newRun = node.last_run_id !== hello.nodeRunId
    node.last_run_id = hello.nodeRunId
    node.last_seen_ms = this.now()
    // The name is a Host-side display name once paired: a tray rename must not
    // be overwritten by the node's hello on every reconnect.
    if (hello.os) node.platform = hello.os.slice(0, 256)
    if (hello.app) node.app_version = hello.app.slice(0, 256)
    if (hello.capabilities.length > 0) node.capabilities = [...hello.capabilities]
    node.terminal = P.normalizeTerminal(hello.terminal)
    node.terminals = P.normalizeTerminalList(hello.terminals)
    node.features = P.normalizeFeatures(hello.features)
    this.saveSoon()
    return { newRun, node: this.publicNode(node) }
  }

  /**
   * Update the active terminal reported by a live `state_changed` notification.
   * Returns the credential-free row, or undefined when the node was deleted.
   * @param {string} nodeId
   * @param {unknown} terminal
   * @param {unknown} [terminals]
   */
  updateTerminal(nodeId, terminal, terminals) {
    const node = this._state.nodes[nodeId]
    if (!node) return undefined
    const normalized = P.normalizeTerminal(terminal)
    if (normalized !== null) node.terminal = normalized
    if (terminals !== undefined) node.terminals = P.normalizeTerminalList(terminals)
    this.saveSoon()
    return this.publicNode(node)
  }

  /** Record liveness without forcing a disk write. */
  markSeen(nodeId) {
    const node = this._state.nodes[nodeId]
    if (!node) return
    node.last_seen_ms = this.now()
    this.saveSoon()
  }

  /** Update the stored node name. */
  async rename(nodeId, name) {
    const node = this._state.nodes[nodeId]
    if (!node) return { ok: false, code: 'unknown_node', message: 'this node is not registered' }
    const cleaned = P.sanitizeDisplayString(String(name ?? ''), 128)
    if (cleaned.length === 0 || cleaned.length > 128) {
      return { ok: false, code: 'bad_request', message: 'node name must be 1-128 characters' }
    }
    node.name = cleaned
    await this.save()
    return { ok: true, node: this.publicNode(node) }
  }

  /**
   * Delete a node row together with its pairing credential. The row is removed
   * from the state file rather than archived, so the token hash is gone and the
   * device can never authenticate again until it is paired anew.
   * @param {string} nodeId
   * @returns {Promise<{ ok: boolean, code?: string, message?: string, node?: object }>}
   */
  async deleteNode(nodeId) {
    const node = this._state.nodes[nodeId]
    if (!node) return { ok: false, code: 'unknown_node', message: 'this node is not registered' }
    const publicNode = this.publicNode(node)
    delete this._state.nodes[nodeId]
    await this.save()
    return { ok: true, node: publicNode }
  }

  /** Remove the pairing-code rate-limit history for one address (tests/admin). */
  clearPairingRateLimit(ip) {
    this._pairingAttempts.delete(ip ?? 'unknown')
  }

  /** Purge expired pairing codes and old rate-limit history. */
  _purgePairings(now) {
    for (const [code, session] of this._pairings) {
      // Keep recently expired codes so a late attempt gets `pairing_expired`
      // instead of a generic `bad_pairing`.
      if (now > session.expiresAt + PAIRING_EXPIRED_RETENTION_MS
        || (session.usedAt !== null && now - session.usedAt > PAIRING_USED_RETENTION_MS)) {
        this._pairings.delete(code)
      }
    }
    for (const [ip, attempts] of this._pairingAttempts) {
      const fresh = attempts.filter(timestamp => now - timestamp < P.PAIRING_RATE_LIMIT_WINDOW_MS)
      if (fresh.length === 0) this._pairingAttempts.delete(ip)
      else this._pairingAttempts.set(ip, fresh)
    }
    if (this._pairingAttempts.size > 2048) {
      const oldest = this._pairingAttempts.keys().next().value
      if (oldest !== undefined) this._pairingAttempts.delete(oldest)
    }
  }

  /** Per-IP rate limit check. Records the attempt when it is allowed. */
  _checkPairingRate(ip, now) {
    const key = typeof ip === 'string' && ip.length > 0 ? ip : 'unknown'
    const attempts = (this._pairingAttempts.get(key) ?? [])
      .filter(timestamp => now - timestamp < P.PAIRING_RATE_LIMIT_WINDOW_MS)
    if (attempts.length >= P.PAIRING_RATE_LIMIT_ATTEMPTS) {
      this._pairingAttempts.set(key, attempts)
      return { ok: false, code: 'host_busy', message: 'too many pairing attempts from this address; wait a minute' }
    }
    attempts.push(now)
    this._pairingAttempts.set(key, attempts)
    return { ok: true }
  }

  /**
   * Create a new one-time pairing code.
   * @param {{ ip?: string }} [options]
   * @returns {{ instance_id: string, pairing_code: string, expires_at_ms: number, ttl_ms: number }}
   */
  beginPairing(options = {}) {
    const now = this.now()
    this._purgePairings(now)
    let code = P.generatePairingCode()
    let guard = 0
    while (this._pairings.has(code) && guard < 100) {
      code = P.generatePairingCode()
      guard += 1
    }
    this._pairings.set(code, {
      code,
      ip: typeof options.ip === 'string' ? options.ip : null,
      createdAt: now,
      expiresAt: now + P.PAIRING_CODE_TTL_MS,
      attempts: 0,
      usedAt: null,
    })
    return {
      instance_id: this._state.instance_id,
      pairing_code: code,
      expires_at_ms: now + P.PAIRING_CODE_TTL_MS,
      ttl_ms: P.PAIRING_CODE_TTL_MS,
    }
  }

  /**
   * Count one failed pairing attempt from an address against the newest
   * still-usable code issued to that address (5 attempts burn the code).
   */
  _recordPairingFailure(ip) {
    if (typeof ip !== 'string' || ip.length === 0) return
    let newest = null
    for (const session of this._pairings.values()) {
      if (session.ip !== ip || session.usedAt !== null) continue
      if (newest === null || session.createdAt > newest.createdAt) newest = session
    }
    if (newest === null) return
    newest.attempts += 1
    if (newest.attempts >= P.PAIRING_CODE_ATTEMPTS) this._pairings.delete(newest.code)
  }

  /**
   * Validate and consume a pairing code (single use). Failed attempts count
   * toward the per-code burn limit; every call counts toward the per-IP limit.
   * @param {{ code: string, ip?: string }} input
   * @returns {{ ok: true, pairing: object } | { ok: false, code: string, message: string }}
   */
  takePairing({ code, ip } = {}) {
    const now = this.now()
    this._purgePairings(now)
    const rate = this._checkPairingRate(ip, now)
    if (!rate.ok) return rate
    const normalized = P.normalizePairingCode(code)
    if (normalized === null) {
      this._recordPairingFailure(ip)
      return { ok: false, code: 'bad_pairing', message: 'pairing code format is invalid (expected XXXX-XXXX)' }
    }
    const session = this._pairings.get(normalized)
    if (!session) {
      this._recordPairingFailure(ip)
      return { ok: false, code: 'bad_pairing', message: 'pairing code is unknown or already used' }
    }
    if (session.usedAt !== null) {
      this._recordPairingFailure(ip)
      return { ok: false, code: 'bad_pairing', message: 'pairing code has already been used' }
    }
    if (now > session.expiresAt) {
      this._pairings.delete(normalized)
      this._recordPairingFailure(ip)
      return { ok: false, code: 'pairing_expired', message: 'pairing code has expired; create a new one' }
    }
    if (session.attempts >= P.PAIRING_CODE_ATTEMPTS) {
      this._pairings.delete(normalized)
      return { ok: false, code: 'pairing_expired', message: 'pairing code was burned after too many attempts' }
    }
    session.usedAt = now
    return { ok: true, pairing: session }
  }

  /** Test/diagnostic snapshot of the pairing table. */
  pairingStats() {
    return {
      active: this._pairings.size,
      codes: [...this._pairings.values()].map(session => ({
        code: session.code,
        createdAt: session.createdAt,
        expiresAt: session.expiresAt,
        attempts: session.attempts,
        used: session.usedAt !== null,
      })),
    }
  }
}
