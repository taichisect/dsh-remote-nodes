/**
 * Wire protocol v1 constants, message builders and validators.
 *
 * docs/protocol.md is the authoritative contract; this module is the single place
 * where the Host plugin encodes that contract so channel, registry and tools
 * cannot drift apart. No npm dependencies.
 *
 * @module host-plugin/lib/protocol
 */

import { randomBytes, randomUUID } from 'node:crypto'
import { HOST_FEATURES } from './compat.js'
import { normalizeFeatures, normalizeTerminal, normalizeTerminalList } from './terminal.js'

export { normalizeFeatures, normalizeTerminal, normalizeTerminalList } from './terminal.js'

/** Current protocol version (`v` field). */
export const PROTOCOL_VERSION = 1

/** Hard cap for one inbound WebSocket message (docs/protocol.md §2). */
export const MAX_MESSAGE_BYTES = 1024 * 1024

/** A connection must send `hello` within this window. */
export const HELLO_TIMEOUT_MS = 10000

/** Host `ping` cadence (docs/protocol.md §3.7). */
export const HEARTBEAT_INTERVAL_MS = 20000

/** A connection without traffic for this long is considered dead. */
export const DEAD_AFTER_MS = 60000

/** Pending requests are kept this long after a disconnect before failing. */
export const DEFAULT_RECONNECT_GRACE_MS = 120000

/** Pending-request limits (docs/protocol.md §4: clear `busy` errors). */
export const DEFAULT_MAX_PENDING_PER_SESSION = 64
export const DEFAULT_MAX_PENDING_PER_NODE = 256

/** Advisory per-request deadline sent to the node. */
export const DEFAULT_REQUEST_DEADLINE_MS = 120000

/** Pairing-code lifetime, attempts and per-IP rate limit (docs/protocol.md §5). */
export const PAIRING_CODE_TTL_MS = 10 * 60 * 1000
export const PAIRING_CODE_ATTEMPTS = 5
export const PAIRING_CODE_LENGTH = 8
export const PAIRING_RATE_LIMIT_ATTEMPTS = 10
export const PAIRING_RATE_LIMIT_WINDOW_MS = 60000

/** Crockford base32 alphabet: digits and letters without I, L, O, U. */
export const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

/** Codes a Host may return in `hello_error` (docs/protocol.md §3.3). */
export const HELLO_ERROR_CODES = Object.freeze([
  'bad_protocol',
  'bad_hello',
  'unknown_node',
  'unauthorized',
  'revoked',
  'bad_pairing',
  'pairing_expired',
  'instance_mismatch',
  'host_busy',
  'internal',
])

/** Node-side operation error codes (docs/protocol.md §4.6). */
export const OP_ERROR_CODES = Object.freeze([
  'bad_request',
  'unknown_op',
  'unknown_session',
  'not_found',
  'shell_busy',
  'shell_not_found',
  'terminal_busy',
  'terminal_not_found',
  'tab_busy',
  'tab_not_found',
  'browser_unavailable',
  'extension_unavailable',
  'session_locked',
  'desktop_busy',
  'desktop_unavailable',
  'access_denied',
  'io_error',
  'timeout',
  'not_supported',
  'internal',
  'unknown',
  'transfer_busy',
  'transfer_not_found',
  'chunk_conflict',
  'chunk_gap',
  'size_mismatch',
  'hash_mismatch',
  'source_changed',
  'target_changed',
  'quota_exceeded',
  'payload_too_large',
])

/** `notify` kinds defined in v1 (unknown kinds are still accepted). */
export const NOTIFY_KINDS = Object.freeze([
  'state_changed',
  'shell_state',
  'terminal_output',
  'terminal_exit',
  'browser_state',
  'pairing_revoked',
  'going_offline',
])

const HELLO_ERROR_SET = new Set(HELLO_ERROR_CODES)
const OP_ERROR_SET = new Set(OP_ERROR_CODES)
const NODE_ID_PATTERN = /^node_[A-Za-z0-9_-]{4,80}$/
const REQUEST_ID_PATTERN = /^req_[A-Za-z0-9_-]{1,120}$/
const RUN_ID_PATTERN = /^run_[A-Za-z0-9_-]{1,120}$/
const INSTANCE_ID_PATTERN = /^inst_[A-Za-z0-9_-]{1,120}$/

/** Whether a value is a plain JSON object. */
export function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Clamp an integer option with a fallback for non-numbers. */
export function clampInt(value, min, max, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.floor(value)))
}

/** Coerce to a bounded string, returning the fallback for non-strings. */
export function boundedString(value, maxLength, fallback = '') {
  if (typeof value !== 'string') return fallback
  return value.length > maxLength ? value.slice(0, maxLength) : value
}

/** Remove control characters from a display string (logs and tool output). */
export function sanitizeDisplayString(value, maxLength) {
  const bounded = boundedString(value, maxLength)
  // eslint-disable-next-line no-control-regex
  return bounded.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()
}

/** Whether a non-empty, bounded string. */
function isString(value, min = 0, max = 4096) {
  return typeof value === 'string' && value.length >= min && value.length <= max
}

/** One normalized hello message. */
function baseHello(message) {
  return {
    mode: message.mode,
    nodeRunId: message.node_run_id,
    app: boundedString(message.app, 256, ''),
    os: boundedString(message.os, 256, ''),
    name: sanitizeDisplayString(message.name, 128) || 'Windows node',
    capabilities: Array.isArray(message.capabilities)
      ? message.capabilities
        .filter(capability => typeof capability === 'string')
        .map(capability => capability.trim().toLowerCase())
        .filter(capability => capability.length > 0 && capability.length <= 32)
        .slice(0, 16)
      : [],
    browser: normalizeBrowser(message.browser),
    terminal: normalizeTerminal(message.terminal),
    terminals: normalizeTerminalList(message.terminals),
    features: normalizeFeatures(message.features),
    elevated: message.elevated === true,
    state: boundedString(message.state, 64, 'connected'),
    queued: clampInt(message.queued, 0, 1e9, 0),
    running: clampInt(message.running, 0, 1e9, 0),
    desktopBusy: message.desktop_busy === true,
  }
}

/** Normalize the advisory browser block carried by hello/notify/status. */
export function normalizeBrowser(browser) {
  if (!isPlainObject(browser)) return { bridge_port: null, extension_connected: null }
  return {
    bridge_port: clampInt(browser.bridge_port, 1, 65535, null),
    extension_connected: typeof browser.extension_connected === 'boolean'
      ? browser.extension_connected
      : null,
  }
}

/**
 * Parse one inbound text frame into an envelope.
 * Unknown `type` values are accepted here; callers ignore them for forward
 * compatibility. A wrong `v` is fatal and must close the connection.
 * @param {string} raw
 * @returns {{ ok: true, message: object } | { ok: false, code: string, message: string, fatal: boolean }}
 */
export function parseEnvelope(raw) {
  if (typeof raw !== 'string' || raw.length === 0) {
    return { ok: false, code: 'bad_protocol', message: 'message must be a non-empty text frame', fatal: true }
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, code: 'bad_protocol', message: 'message is not valid JSON', fatal: true }
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, code: 'bad_protocol', message: 'message must be a JSON object', fatal: true }
  }
  if (parsed.v !== PROTOCOL_VERSION) {
    return {
      ok: false,
      code: 'bad_protocol',
      message: `unsupported protocol version ${JSON.stringify(parsed.v)}; this host speaks v${PROTOCOL_VERSION}`,
      fatal: true,
    }
  }
  if (!isString(parsed.type, 1, 64)) {
    return { ok: false, code: 'bad_protocol', message: 'message.type must be a string', fatal: true }
  }
  return { ok: true, message: parsed }
}

/**
 * Validate and normalize a `hello` message.
 * @param {object} message - parsed envelope
 * @returns {{ ok: true, hello: object } | { ok: false, code: string, message: string }}
 */
export function validateHello(message) {
  const fail = (code, text) => ({ ok: false, code, message: text })
  if (!isString(message.node_run_id, 1, 128) || !RUN_ID_PATTERN.test(message.node_run_id)) {
    return fail('bad_hello', 'hello.node_run_id is missing or invalid')
  }
  if (message.mode !== 'register' && message.mode !== 'pair') {
    return fail('bad_hello', 'hello.mode must be "register" or "pair"')
  }
  const hello = baseHello(message)
  if (message.mode === 'register') {
    if (!isString(message.node_id, 1, 80) || !NODE_ID_PATTERN.test(message.node_id)) {
      return fail('bad_hello', 'hello.node_id is missing or invalid in register mode')
    }
    if (!isString(message.token, 1, 4096)) {
      return fail('bad_hello', 'hello.token is missing in register mode')
    }
    hello.nodeId = message.node_id
    hello.token = message.token
    hello.instanceId = isString(message.instance_id, 1, 128) && INSTANCE_ID_PATTERN.test(message.instance_id)
      ? message.instance_id
      : null
    return { ok: true, hello }
  }
  if (!isString(message.pairing_code, 1, 32)) {
    return fail('bad_pairing', 'hello.pairing_code is missing in pair mode')
  }
  const pairingCode = normalizePairingCode(message.pairing_code)
  if (pairingCode === null) {
    return fail('bad_pairing', 'hello.pairing_code is not a valid 8-character pairing code')
  }
  hello.pairingCode = pairingCode
  return { ok: true, hello }
}

/**
 * Validate a `result` message.
 * @param {object} message
 * @returns {{ ok: true, result: object } | { ok: false, code: string, message: string }}
 */
export function validateResult(message) {
  if (!isString(message.request_id, 1, 80) || !REQUEST_ID_PATTERN.test(message.request_id)) {
    return { ok: false, code: 'bad_protocol', message: 'result.request_id is missing or invalid' }
  }
  if (typeof message.ok !== 'boolean') {
    return { ok: false, code: 'bad_protocol', message: 'result.ok must be a boolean' }
  }
  if (message.ok) {
    const result = isPlainObject(message.result) ? message.result : { value: message.result ?? null }
    return { ok: true, result: { requestId: message.request_id, ok: true, result } }
  }
  return {
    ok: true,
    result: {
      requestId: message.request_id,
      ok: false,
      error: normalizeOpError(message.error),
    },
  }
}

/**
 * Validate a `probe_result` message.
 * @param {object} message
 * @returns {{ ok: true, probe: { results: object[], unknown: string[] } } | { ok: false, code: string, message: string }}
 */
export function validateProbeResult(message) {
  const results = []
  if (message.results !== undefined) {
    if (!Array.isArray(message.results)) {
      return { ok: false, code: 'bad_protocol', message: 'probe_result.results must be an array' }
    }
    for (const entry of message.results.slice(0, 1024)) {
      const validated = validateResult(entry)
      if (!validated.ok) return validated
      results.push(validated.result)
    }
  }
  const unknown = []
  if (message.unknown !== undefined) {
    if (!Array.isArray(message.unknown)) {
      return { ok: false, code: 'bad_protocol', message: 'probe_result.unknown must be an array' }
    }
    for (const requestId of message.unknown) {
      if (isString(requestId, 1, 80)) unknown.push(requestId)
    }
  }
  return { ok: true, probe: { results, unknown } }
}

/**
 * Normalize a node-provided error object.
 * @param {unknown} error
 * @returns {{ code: string, message: string }}
 */
export function normalizeOpError(error) {
  if (!isPlainObject(error)) {
    return { code: 'internal', message: 'node returned an error without an error object' }
  }
  const code = typeof error.code === 'string' && OP_ERROR_SET.has(error.code) ? error.code : 'internal'
  const message = typeof error.message === 'string' && error.message.length > 0
    ? error.message.slice(0, 2000)
    : code
  return { code, message }
}

/**
 * Validate a `ping` or `pong` message.
 * @param {object} message
 * @returns {{ ok: true, nonce: string } | { ok: false, code: string, message: string }}
 */
export function validatePingPong(message) {
  if (!isString(message.nonce, 1, 128)) {
    return { ok: false, code: 'bad_protocol', message: `${message.type}.nonce must be a string` }
  }
  return { ok: true, nonce: message.nonce }
}

/**
 * Validate a `notify` message. Unknown kinds are forward compatible.
 * @param {object} message
 * @returns {{ ok: true, notify: object } | { ok: false, code: string, message: string }}
 */
export function validateNotify(message) {
  if (!isString(message.kind, 1, 64)) {
    return { ok: false, code: 'bad_protocol', message: 'notify.kind must be a string' }
  }
  const notify = {
    kind: message.kind,
    state: boundedString(message.state, 64, ''),
    queued: clampInt(message.queued, 0, 1e9, 0),
    running: clampInt(message.running, 0, 1e9, 0),
    desktopBusy: message.desktop_busy === true,
    browser: message.browser === undefined ? undefined : normalizeBrowser(message.browser),
    terminal: message.terminal === undefined ? undefined : normalizeTerminal(message.terminal),
    terminals: message.terminals === undefined ? undefined : normalizeTerminalList(message.terminals),
    terminalId: boundedString(message.terminal_id, 80, '') || undefined,
    offset: typeof message.offset === 'number' && Number.isFinite(message.offset) ? Math.max(0, Math.floor(message.offset)) : undefined,
    dataB64: boundedString(message.data_b64, 1024 * 1024, '') || undefined,
    exitCode: typeof message.exit_code === 'number' && Number.isFinite(message.exit_code) ? Math.trunc(message.exit_code) : undefined,
  }
  return { ok: true, notify }
}

/** Build a `hello_ok` message. */
export function buildHelloOk({
  instanceId, nodeId, token, heartbeatMs = HEARTBEAT_INTERVAL_MS, newRun = false, minApp,
  features = HOST_FEATURES,
}) {
  const message = {
    v: PROTOCOL_VERSION,
    type: 'hello_ok',
    instance_id: instanceId,
    node_id: nodeId,
    heartbeat_ms: heartbeatMs,
    new_run: newRun === true,
  }
  // The token is only ever present in pair-mode hello_ok.
  if (typeof token === 'string' && token.length > 0) message.token = token
  if (typeof minApp === 'string' && minApp.length > 0) message.min_app = minApp
  const capabilityFeatures = normalizeFeatures(features)
  if (capabilityFeatures.length > 0) message.features = capabilityFeatures
  return message
}

/** Build a `hello_error` message. */
export function buildHelloError(code, message) {
  const safeCode = HELLO_ERROR_SET.has(code) ? code : 'internal'
  return {
    v: PROTOCOL_VERSION,
    type: 'hello_error',
    code: safeCode,
    message: boundedString(message, 500, safeCode),
  }
}

/** Build a `host_state` message. */
export function buildHostState({ pendingRequests = 0, sessions = [], serverTimeMs = Date.now() } = {}) {
  return {
    v: PROTOCOL_VERSION,
    type: 'host_state',
    pending_requests: clampInt(pendingRequests, 0, 1e9, 0),
    sessions: Array.from(new Set(sessions.filter(session => typeof session === 'string'))).slice(0, 512),
    server_time_ms: serverTimeMs,
  }
}

/** Build a `ping` message. */
export function buildPing(nonce = randomBytes(8).toString('hex')) {
  return { v: PROTOCOL_VERSION, type: 'ping', nonce }
}

/** Build a `pong` message. */
export function buildPong(nonce) {
  return { v: PROTOCOL_VERSION, type: 'pong', nonce }
}

/** Build a `request` message. */
export function buildRequest({ requestId, dshSessionId, op, params = {}, deadlineMs = DEFAULT_REQUEST_DEADLINE_MS }) {
  return {
    v: PROTOCOL_VERSION,
    type: 'request',
    request_id: requestId,
    dsh_session_id: dshSessionId,
    op,
    params: isPlainObject(params) ? params : {},
    deadline_ms: clampInt(deadlineMs, 1, 24 * 60 * 60 * 1000, DEFAULT_REQUEST_DEADLINE_MS),
  }
}

/** Build a `probe` message. */
export function buildProbe(requestIds) {
  return {
    v: PROTOCOL_VERSION,
    type: 'probe',
    request_ids: (Array.isArray(requestIds) ? requestIds : [])
      .filter(requestId => typeof requestId === 'string')
      .slice(0, 1024),
  }
}

/** Build a `result` message (used by tests and fake nodes; the host only receives results). */
export function buildResult({ requestId, ok, result, error }) {
  const message = { v: PROTOCOL_VERSION, type: 'result', request_id: requestId, ok: ok === true }
  if (ok === true) message.result = isPlainObject(result) ? result : { value: result ?? null }
  else message.error = normalizeOpError(error)
  return message
}

/** Build a `probe_result` message (used by tests and fake nodes). */
export function buildProbeResult({ results = [], unknown = [] } = {}) {
  return {
    v: PROTOCOL_VERSION,
    type: 'probe_result',
    results: results.filter(isPlainObject),
    unknown: unknown.filter(requestId => typeof requestId === 'string'),
  }
}

/** Build a `notify` message. */
export function buildNotify(kind, fields = {}) {
  const message = { v: PROTOCOL_VERSION, type: 'notify', kind }
  for (const key of ['state', 'queued', 'running', 'desktop_busy', 'browser']) {
    if (fields[key] !== undefined) message[key] = fields[key]
  }
  return message
}

/** Build a `result` acknowledging a node-originated request. */
export function buildAck(requestId, result = { acknowledged: true }) {
  return buildResult({ requestId, ok: true, result })
}

/** Generate a new request id: `req_<uuid>`. */
export function newRequestId() {
  return `req_${randomUUID()}`
}

/** Generate a new pairing code in canonical `XXXX-XXXX` form. */
export function generatePairingCode(random = randomBytes) {
  const bytes = random(PAIRING_CODE_LENGTH)
  let raw = ''
  for (let index = 0; index < PAIRING_CODE_LENGTH; index += 1) {
    raw += CROCKFORD_ALPHABET[bytes[index] & 31]
  }
  return formatPairingCode(raw)
}

/** Format 8 Crockford characters as `XXXX-XXXX`. */
export function formatPairingCode(raw) {
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}`
}

/**
 * Normalize user- or node-supplied pairing code input.
 * Accepts lower case, missing dash and common Crockford confusables.
 * @param {unknown} input
 * @returns {string | null} canonical `XXXX-XXXX` form, or null when invalid
 */
export function normalizePairingCode(input) {
  if (typeof input !== 'string') return null
  const raw = input
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, '')
    .replace(/[IL]/g, '1')
    .replace(/O/g, '0')
  if (raw.length !== PAIRING_CODE_LENGTH) return null
  for (const character of raw) {
    if (!CROCKFORD_ALPHABET.includes(character)) return null
  }
  return formatPairingCode(raw)
}

/** Whether a URL-ish channel path is acceptable for config. */
export function isValidChannelPath(value) {
  return typeof value === 'string'
    && value.startsWith('/')
    && value.length <= 200
    && !/\s/.test(value)
    && !value.endsWith('/')
    && !value.includes('?')
    && !value.includes('#')
}
