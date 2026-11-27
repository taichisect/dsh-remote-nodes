/**
 * Host-orchestrated single-file transfers (`fs.transfer.*`, docs/protocol.md §4.6).
 *
 * Both directions are sequential, one unacknowledged chunk at a time. Chunk
 * bytes only ever exist inside the `fs.transfer.read`/`fs.transfer.write`
 * request parameters; they never appear in a returned value or a log line.
 *
 * Local paths resolve from the calling Session's working directory and are
 * fenced by `ctx.sandboxPolicy` (falling back to the conservative
 * `workspace-write` policy rooted at that directory):
 *  - `pull` refuses to land a file under `read-only` and refuses targets that
 *    escape the workspace or are final symlinks;
 *  - `push` only reads sources inside the workspace (plus explicit writable
 *    roots) under confined modes and refuses final symlinks.
 *
 * Result values are always JSON metadata: `{ ok, status, transfer_id, ... }`.
 * Content, base64 payloads and local file bodies are never returned.
 *
 * @module host-plugin/lib/transfer
 */

import { createHash, randomUUID } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { promises as fsp } from 'node:fs'
import path from 'node:path'

/** Chunk size for both directions (docs/protocol.md §4.6). */
export const TRANSFER_CHUNK_BYTES = 262144

/** Default per-file cap; override with `config.maxFileBytes`. */
export const DEFAULT_MAX_FILE_BYTES = 512 * 1024 * 1024

/** Host-generated transfer id shape. */
export const TRANSFER_ID_PATTERN = /^xfr_[A-Za-z0-9_-]{1,120}$/

/**
 * Identity of this Host process inside every transfer id it generates.
 * Transfer records only live in memory, so ids from an earlier process cannot
 * be confirmed by this one after a plugin reload.
 */
export const HOST_TRANSFER_RUN_PREFIX = randomUUID().replace(/-/g, '').slice(0, 16)

/** Stable error for an id minted by an earlier Host process. */
export const STALE_TRANSFER_ERROR = Object.freeze({
  code: 'unknown',
  message: 'the transfer belongs to an earlier Host process; its state cannot be confirmed',
})

/** Extract the run prefix from a generated transfer id, if it has one. */
function runPrefixOf(transferId) {
  const match = /^xfr_([A-Za-z0-9]+)_/.exec(transferId)
  return match === null ? null : match[1]
}

const DEFAULT_REQUEST_TIMEOUT_MS = 120000
const DEFAULT_MAX_RECORDS = 256
const MAX_PATH_LENGTH = 32767

const SANDBOX_MODES = new Set(['read-only', 'workspace-write', 'danger-full-access'])
const NODE_TRANSFER_STATUSES = new Set(['receiving', 'sending', 'committing', 'completed', 'failed', 'aborted'])
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'aborted', 'unknown'])

/** A deterministic host-side transfer problem. */
export class TransferError extends Error {
  /**
   * @param {string} code - protocol error code shown to the caller
   * @param {string} message
   * @param {{ status?: string, cause?: unknown }} [options]
   */
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'TransferError'
    this.code = code
    this.status = options.status ?? 'failed'
  }
}

/** A node operation that returned `ok: false` or an unconfirmed status. */
class NodeFailure extends Error {
  constructor(outcome) {
    super('the node reported a transfer failure')
    this.name = 'NodeFailure'
    this.outcome = outcome
  }
}

/** Lower-case hex SHA-256 of a Buffer or string. */
export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex')
}

/** Generate a host transfer id: `xfr_<process-prefix>_<uuid>`. */
export function newTransferId() {
  return `xfr_${HOST_TRANSFER_RUN_PREFIX}_${randomUUID()}`
}

/** Whether a value is a drive-absolute Windows file path accepted by the node. */
export function isWindowsAbsolutePath(value) {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0')) return false
  // Drive-absolute only: reject UNC/device paths, drive-relative forms, and
  // alternate data streams (a colon after the drive letter).
  if (!/^[A-Za-z]:[\\/]/.test(value)) return false
  if (value.indexOf(':', 2) !== -1) return false
  if (/[\\/]$/.test(value)) return false
  return true
}

/**
 * Whether `candidate` is equal to or below `root` after path resolution.
 * Both arguments must already be canonical for a security decision.
 */
export function isPathInside(candidate, root) {
  const relative = process.platform === 'win32'
    ? path.relative(path.resolve(root).toLowerCase(), path.resolve(candidate).toLowerCase())
    : path.relative(path.resolve(root), path.resolve(candidate))
  if (relative === '') return true
  if (relative === '..') return false
  if (relative.startsWith(`..${path.sep}`)) return false
  return !path.isAbsolute(relative)
}

/** Strictly decode one base64 chunk; returns null for malformed input. */
function decodeBase64Chunk(dataB64) {
  if (typeof dataB64 !== 'string' || dataB64.length === 0) return null
  const cleaned = dataB64.replace(/\s+/g, '')
  if (cleaned.length === 0 || cleaned.length % 4 !== 0) return null
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) return null
  const buffer = Buffer.from(cleaned, 'base64')
  // A canonical round-trip rejects non-zero trailing bits and bad padding.
  if (buffer.toString('base64') !== cleaned) return null
  return buffer
}

/** Read exactly `length` bytes at `position`, stopping only at EOF. */
async function readExact(handle, buffer, position, length) {
  let filled = 0
  while (filled < length) {
    const { bytesRead } = await handle.read(buffer, filled, length - filled, position + filled)
    if (bytesRead === 0) break
    filled += bytesRead
  }
  return filled
}

/** Write an entire buffer at `position`. */
async function writeExact(handle, buffer, position) {
  let written = 0
  while (written < buffer.length) {
    const { bytesWritten } = await handle.write(buffer, written, buffer.length - written, position + written)
    if (bytesWritten === 0) throw new TransferError('io_error', 'could not write the local temporary file')
    written += bytesWritten
  }
}

/** Open a source file without following a final symlink where the platform supports it. */
async function openSourceFile(filePath) {
  const noFollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0
  try {
    return await fsp.open(filePath, fsConstants.O_RDONLY | noFollow)
  } catch (error) {
    if (error?.code === 'ELOOP') {
      throw new TransferError('access_denied', 'the source path is a symbolic link')
    }
    throw new TransferError('io_error', 'could not open the local source file')
  }
}

/** Close a file handle without masking the original failure. */
async function closeHandle(handle) {
  if (handle === null || handle === undefined) return
  try {
    await handle.close()
  } catch {
    // already closed
  }
}

/** Clamp an error message to a bounded display string. */
function boundedMessage(message) {
  const text = typeof message === 'string' && message.length > 0 ? message : 'the transfer failed'
  return text.length > 2000 ? text.slice(0, 2000) : text
}

/** Normalize a node error object to `{ code, message }` only. */
function normalizeNodeError(error) {
  if (typeof error !== 'object' || error === null || Array.isArray(error)) {
    return { code: 'internal', message: 'the node returned an error without an error object' }
  }
  const code = typeof error.code === 'string' && error.code.length > 0 ? error.code : 'internal'
  return { code, message: boundedMessage(error.message) }
}

/** Find the nearest existing ancestor and return its canonical path. */
async function nearestExistingAncestor(target) {
  let current = target
  for (;;) {
    try {
      return await fsp.realpath(current)
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') return null
      const parent = path.dirname(current)
      if (parent === current) return null
      current = parent
    }
  }
}

/**
 * Create the transfer manager bound to one controller/plugin context.
 *
 * @param {{
 *   controller: { request: Function },
 *   ctx?: object,
 *   logger?: object,
 *   config?: { maxFileBytes?: number, requestTimeoutMs?: number, commitTimeoutMs?: number, maxRecords?: number },
 * }} options
 */
export function createTransferManager({ controller, ctx = {}, logger, config = {} } = {}) {
  if (!controller || typeof controller.request !== 'function') {
    throw new TypeError('createTransferManager requires a controller with request()')
  }

  const log = {
    debug: typeof logger?.debug === 'function' ? logger.debug.bind(logger) : () => {},
    info: typeof logger?.info === 'function' ? logger.info.bind(logger) : () => {},
    warn: typeof logger?.warn === 'function' ? logger.warn.bind(logger) : () => {},
    error: typeof logger?.error === 'function' ? logger.error.bind(logger) : () => {},
  }

  const settings = readSettings(config)

  /** transfer_id -> transfer record (in-process ownership table). */
  const records = new Map()

  // ------------------------------------------------------------ record table

  function createRecord({ transferId, nodeId, sessionId, direction, localPath, remotePath, size }) {
    const now = Date.now()
    return {
      transfer_id: transferId,
      node_id: nodeId,
      session_id: sessionId,
      direction,
      status: 'starting',
      local_path: localPath,
      remote_path: remotePath,
      size: size ?? null,
      next_offset: 0,
      sha256: null,
      temp_path: null,
      abort_requested: false,
      commit_attempted: false,
      created_at_ms: now,
      updated_at_ms: now,
    }
  }

  /** Keep bounded history without ever evicting a live transfer. */
  function remember(record) {
    records.set(record.transfer_id, record)
    if (records.size <= settings.maxRecords) return
    for (const [transferId, entry] of records) {
      if (!TERMINAL_STATUSES.has(entry.status)) continue
      records.delete(transferId)
      if (records.size <= settings.maxRecords) return
    }
  }

  /** Metadata projection; never includes file content or chunk payloads. */
  function metadataOf(record) {
    const metadata = {
      node_id: record.node_id,
      transfer_id: record.transfer_id,
      direction: record.direction,
      status: record.status,
      size: record.size,
      next_offset: record.next_offset,
    }
    if (typeof record.local_path === 'string' && record.local_path.length > 0) metadata.local_path = record.local_path
    if (typeof record.remote_path === 'string' && record.remote_path.length > 0) metadata.remote_path = record.remote_path
    if (typeof record.sha256 === 'string' && record.sha256.length > 0) metadata.sha256 = record.sha256
    return metadata
  }

  /** Build the JSON failure value for a thrown transfer problem. */
  function failureResult(error, { record = null, nodeId = null } = {}) {
    let code
    let message
    let status
    if (error instanceof NodeFailure) {
      const nodeError = normalizeNodeError(error.outcome?.error)
      code = nodeError.code
      message = nodeError.message
      status = error.outcome?.status === 'unknown' || nodeError.code === 'transfer_not_found'
        ? 'unknown'
        : 'failed'
    } else if (error instanceof TransferError) {
      code = error.code
      message = error.message
      status = error.status
    } else {
      code = typeof error?.code === 'string' && error.code.length > 0 ? error.code : 'internal'
      message = typeof error?.message === 'string' ? error.message : String(error)
      if (record?.commit_attempted === true) status = 'unknown'
      else if (code === 'aborted') status = 'aborted'
      else status = record === null ? 'failed' : 'unknown'
    }
    if (record !== null) {
      record.status = status
      record.updated_at_ms = Date.now()
      log.warn?.(`remote-nodes: transfer ${record.transfer_id} ${status} (${code})`)
      return { ...metadataOf(record), ok: false, error: { code, message: boundedMessage(message) } }
    }
    const value = { ok: false, error: { code, message: boundedMessage(message) } }
    if (nodeId !== null) value.node_id = nodeId
    return value
  }

  // --------------------------------------------------------------- context

  /** The calling DSH session; status/cancel need nothing else. */
  function sessionIdOf(exec) {
    const sessionId = exec?.agent?.id
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new TransferError('bad_request', 'this transfer requires an agent session (exec.agent.id is unavailable)')
    }
    return sessionId
  }

  /** Resolve session id, working directory and the effective sandbox policy. */
  async function resolveContext(exec) {
    const sessionId = sessionIdOf(exec)
    let cwd
    try {
      if (ctx?.workingDirectory && typeof ctx.workingDirectory.ensure === 'function') {
        cwd = await ctx.workingDirectory.ensure(exec.agent, exec?.signal)
      }
    } catch {
      cwd = undefined
    }
    if (typeof cwd !== 'string' || cwd.length === 0) {
      const headerCwd = exec?.agent?.session?.header?.cwd
      cwd = typeof headerCwd === 'string' && headerCwd.length > 0 ? headerCwd : process.cwd()
    }
    try {
      cwd = path.resolve(cwd)
    } catch {
      cwd = process.cwd()
    }
    let rawPolicy
    if (ctx?.sandboxPolicy && typeof ctx.sandboxPolicy.resolve === 'function' && exec?.agent?.session !== undefined) {
      try {
        rawPolicy = ctx.sandboxPolicy.resolve({ session: exec.agent.session })
      } catch (error) {
        // Never downgrade a failed policy resolution to workspace-write.
        throw new TransferError(
          'access_denied',
          'the session sandbox policy could not be resolved',
          { cause: error },
        )
      }
    }
    return { sessionId, cwd, policy: normalizePolicy(rawPolicy, cwd) }
  }

  /** Canonical policy roots; containment decisions always use these. */
  async function canonicalRoots(policy) {
    const roots = [policy.workspaceRoot, ...policy.additionalWritableRoots]
    const canonical = []
    for (const root of roots) {
      if (typeof root !== 'string' || root.length === 0) continue
      try {
        canonical.push(await fsp.realpath(path.resolve(root)))
      } catch {
        canonical.push(path.resolve(root))
      }
    }
    return canonical
  }

  /** Throw `access_denied` unless `candidate` sits under one allowed root. */
  async function assertContained(policy, candidate) {
    if (policy.mode === 'danger-full-access') return
    const roots = await canonicalRoots(policy)
    if (!roots.some(root => isPathInside(candidate, root))) {
      throw new TransferError('access_denied', 'the path is outside the session workspace')
    }
  }

  /** Resolve and authorize a local source file. */
  async function resolveLocalSource(rawPath, cwd, policy) {
    let absolute
    try {
      absolute = path.isAbsolute(rawPath) ? path.normalize(rawPath) : path.resolve(cwd, rawPath)
    } catch {
      throw new TransferError('bad_request', 'local_path is not a valid path')
    }
    let lstat
    try {
      lstat = await fsp.lstat(absolute)
    } catch (error) {
      if (error?.code === 'ENOENT') throw new TransferError('not_found', 'the local source file does not exist')
      throw new TransferError('io_error', 'could not inspect the local source file')
    }
    if (lstat.isSymbolicLink()) {
      throw new TransferError('access_denied', 'the local source path is a symbolic link')
    }
    if (!lstat.isFile()) {
      throw new TransferError('bad_request', 'the local source is not a regular file')
    }
    let realPath
    try {
      realPath = await fsp.realpath(absolute)
    } catch {
      throw new TransferError('not_found', 'the local source file could not be resolved')
    }
    await assertContained(policy, realPath)
    let stat
    try {
      stat = await fsp.stat(realPath)
    } catch {
      throw new TransferError('io_error', 'could not inspect the local source file')
    }
    if (!stat.isFile()) {
      throw new TransferError('bad_request', 'the local source is not a regular file')
    }
    return { sourcePath: realPath, size: stat.size }
  }

  /** Resolve, authorize and pre-check a local destination path. */
  async function resolveLocalTarget(rawPath, cwd, policy, { overwrite, createDirs }) {
    if (policy.mode === 'read-only') {
      throw new TransferError('access_denied', 'the session sandbox is read-only; a local file cannot be written')
    }
    let target
    try {
      target = path.isAbsolute(rawPath) ? path.normalize(rawPath) : path.resolve(cwd, rawPath)
    } catch {
      throw new TransferError('bad_request', 'local_path is not a valid path')
    }
    const base = path.basename(target)
    if (base.length === 0 || base === '.' || base === '..') {
      throw new TransferError('bad_request', 'local_path must name a file')
    }
    const parent = path.dirname(target)
    if (createDirs) {
      if (policy.mode !== 'danger-full-access') {
        const existing = await nearestExistingAncestor(parent)
        if (existing === null) {
          throw new TransferError('access_denied', 'the destination directory is outside the session workspace')
        }
        const roots = await canonicalRoots(policy)
        if (!roots.some(root => isPathInside(existing, root))) {
          throw new TransferError('access_denied', 'the destination directory is outside the session workspace')
        }
      }
      try {
        await fsp.mkdir(parent, { recursive: true })
      } catch {
        throw new TransferError('io_error', 'could not create the destination directory')
      }
    }
    let parentReal
    try {
      parentReal = await fsp.realpath(parent)
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
        throw new TransferError('not_found', 'the destination directory does not exist; pass create_dirs:true to create it')
      }
      throw new TransferError('io_error', 'could not resolve the destination directory')
    }
    await assertContained(policy, parentReal)
    const targetPath = path.join(parentReal, base)
    let existing = null
    try {
      existing = await fsp.lstat(targetPath)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw new TransferError('io_error', 'could not inspect the destination path')
    }
    if (existing !== null) {
      if (existing.isSymbolicLink()) {
        throw new TransferError('access_denied', 'the destination path is a symbolic link')
      }
      if (!existing.isFile()) {
        throw new TransferError('target_changed', 'the destination exists and is not a regular file')
      }
      if (!overwrite) {
        throw new TransferError('target_changed', 'the destination already exists; pass overwrite:true to replace it')
      }
    }
    return { targetPath, parentReal }
  }

  // ----------------------------------------------------------- local output

  /** Create an exclusive temporary file in the destination directory. */
  async function createExclusiveTemp(directory, transferId) {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const tempPath = path.join(directory, `.dsh-xfr-${transferId}-${randomUUID()}.tmp`)
      try {
        const handle = await fsp.open(tempPath, 'wx', 0o600)
        return { handle, tempPath }
      } catch (error) {
        if (error?.code !== 'EEXIST') throw new TransferError('io_error', 'could not create the local temporary file')
      }
    }
    throw new TransferError('io_error', 'could not create the local temporary file')
  }

  /** Remove a pull's unpublished temporary file. */
  async function cleanupTemp(record) {
    const tempPath = record?.temp_path
    if (typeof tempPath !== 'string' || tempPath.length === 0) return
    record.temp_path = null
    try {
      await fsp.unlink(tempPath)
    } catch {
      // best effort: a missing temp file needs no cleanup
    }
  }

  /** Publish a completed temporary file without following a final symlink. */
  async function publishTemp(tempPath, targetPath, overwrite) {
    if (overwrite) {
      try {
        await fsp.rename(tempPath, targetPath)
        return { ok: true }
      } catch {
        return { ok: false, code: 'io_error', message: 'could not replace the destination file' }
      }
    }
    try {
      // A hard link is the atomic no-clobber operation on the same directory.
      await fsp.link(tempPath, targetPath)
    } catch (error) {
      if (error?.code === 'EEXIST') {
        return { ok: false, code: 'target_changed', message: 'the destination appeared during the transfer; pass overwrite:true to replace it' }
      }
      return { ok: false, code: 'io_error', message: 'could not publish the destination file atomically' }
    }
    try {
      await fsp.unlink(tempPath)
    } catch {
      // the published hard link remains valid even if the temp name lingers
    }
    return { ok: true }
  }

  // -------------------------------------------------------- node operations

  function requestNode(exec, nodeId, sessionId, op, params, timeoutMs) {
    return controller.request(nodeId, sessionId, op, params, {
      signal: exec?.signal,
      timeoutMs,
    })
  }

  /** Best-effort abort; the caller already has a failure to report. */
  async function abortBestEffort(_exec, record) {
    if (record === null || record.abort_requested) return
    record.abort_requested = true
    try {
      // The caller's signal may already be aborted (the usual reason we are
      // here). Sending this cleanup through it would reject locally and leave
      // an active remote transfer holding a staging file and its session slot.
      await controller.request(record.node_id, record.session_id, 'fs.transfer.abort', {
        transfer_id: record.transfer_id,
      }, { timeoutMs: settings.abortTimeoutMs })
    } catch {
      // best effort only; the node settles its own state
    }
  }

  /** Bounded attempts when a bulk result is lost but the node run survives. */
  const RECOVERY_ATTEMPTS = 3

  /** Best-effort status lookup used only after an unconfirmed chunk/commit. */
  async function queryNodeTransfer(exec, nodeId, sessionId, transferId) {
    if (exec?.signal?.aborted === true) return null
    try {
      const outcome = await requestNode(exec, nodeId, sessionId, 'fs.transfer.status', {
        transfer_id: transferId,
      }, settings.statusTimeoutMs)
      if (outcome?.ok !== true) return null
      const result = outcome.result
      return result !== null && typeof result === 'object' && !Array.isArray(result) ? result : null
    } catch {
      return null
    }
  }

  /** A synthetic unknown outcome for a request that never returned. */
  function unconfirmedOutcome(error) {
    return {
      ok: false,
      status: 'unknown',
      error: {
        code: typeof error?.code === 'string' && error.code.length > 0 ? error.code : 'unknown',
        message: boundedMessage(error?.message ?? 'the node did not confirm the transfer request'),
      },
    }
  }

  /**
   * Send one receive chunk, recovering only through verified transfer state.
   * A lost ack may be followed by a status query: next_offset proves that the
   * chunk landed, while an unchanged offset permits a new request for the same
   * range. The old request id is never replayed.
   */
  async function writeChunkWithRecovery(exec, record, data, offset) {
    let lastOutcome = null
    for (let attempt = 0; attempt < RECOVERY_ATTEMPTS; attempt += 1) {
      if (exec?.signal?.aborted === true) {
        throw new TransferError('aborted', 'the transfer was cancelled', { status: 'aborted' })
      }
      let outcome
      try {
        outcome = await requestNode(exec, record.node_id, record.session_id, 'fs.transfer.write', {
          transfer_id: record.transfer_id,
          offset,
          data_b64: data.toString('base64'),
          sha256: sha256Hex(data),
        }, settings.requestTimeoutMs)
      } catch (error) {
        if (exec?.signal?.aborted === true) {
          throw new TransferError('aborted', 'the transfer was cancelled', { status: 'aborted' })
        }
        lastOutcome = unconfirmedOutcome(error)
        outcome = lastOutcome
      }
      if (outcome.ok === true) {
        validateWriteAck(outcome.result, { transferId: record.transfer_id, offset, bytes: data.length })
        return
      }
      lastOutcome = outcome
      if (outcome.status !== 'unknown') throw new NodeFailure(outcome)
      const status = await queryNodeTransfer(exec, record.node_id, record.session_id, record.transfer_id)
      if (status === null || status.status !== 'receiving' || !Number.isSafeInteger(status.next_offset)) {
        continue
      }
      if (status.next_offset === offset + data.length) return
      if (status.next_offset !== offset) {
        throw new TransferError('chunk_gap', 'the node advanced to an offset that does not match the lost chunk', {
          status: 'unknown',
        })
      }
    }
    throw new NodeFailure(lastOutcome)
  }

  /**
   * Read one send chunk, retrying the same offset after a lost bulk result.
   * The node retains exactly the previous chunk, so a new request id is safe
   * and never rewinds or double-hashes the source.
   */
  async function readChunkWithRecovery(exec, record, offset) {
    let lastOutcome = null
    for (let attempt = 0; attempt < RECOVERY_ATTEMPTS; attempt += 1) {
      if (exec?.signal?.aborted === true) {
        throw new TransferError('aborted', 'the transfer was cancelled', { status: 'aborted' })
      }
      let outcome
      try {
        outcome = await requestNode(exec, record.node_id, record.session_id, 'fs.transfer.read', {
          transfer_id: record.transfer_id,
          offset,
          max_bytes: settings.chunkBytes,
        }, settings.requestTimeoutMs)
      } catch (error) {
        if (exec?.signal?.aborted === true) {
          throw new TransferError('aborted', 'the transfer was cancelled', { status: 'aborted' })
        }
        lastOutcome = unconfirmedOutcome(error)
        outcome = lastOutcome
      }
      if (outcome.ok === true) return outcome
      lastOutcome = outcome
      if (outcome.status !== 'unknown') throw new NodeFailure(outcome)
      const status = await queryNodeTransfer(exec, record.node_id, record.session_id, record.transfer_id)
      if (status === null || status.status !== 'sending') continue
      // Retry the same offset. The node either never read it or can replay its
      // one retained previous chunk; any other state is rejected on that read.
    }
    throw new NodeFailure(lastOutcome)
  }

  /**
   * Query a commit whose response was lost. A completed status with the exact
   * expected size and digest confirms success; an unconfirmed or still-running
   * commit is reported unknown. The commit request itself is never resent.
   */
  async function commitWithRecovery(exec, record, size, sha256) {
    let outcome
    try {
      outcome = await requestNode(exec, record.node_id, record.session_id, 'fs.transfer.commit', {
        transfer_id: record.transfer_id,
        size,
        sha256,
      }, settings.commitTimeoutMs)
    } catch (error) {
      if (exec?.signal?.aborted === true) {
        throw new TransferError('aborted', 'the transfer was cancelled', { status: 'aborted' })
      }
      outcome = unconfirmedOutcome(error)
    }
    if (outcome.ok === true) {
      validateCommitResult(outcome.result, { transferId: record.transfer_id, size, sha256 })
      return outcome.result
    }
    if (outcome.status !== 'unknown') throw new NodeFailure(outcome)
    const status = await queryNodeTransfer(exec, record.node_id, record.session_id, record.transfer_id)
    if (status !== null && status.status === 'completed'
      && status.size === size && typeof status.sha256 === 'string'
      && status.sha256.toLowerCase() === sha256) {
      return {
        transfer_id: record.transfer_id,
        status: 'completed',
        path: status.path,
        size,
        sha256,
      }
    }
    if (status !== null && status.status === 'failed' && status.error !== undefined) {
      throw new NodeFailure({ ok: false, status: 'failed', error: status.error })
    }
    throw new NodeFailure(outcome)
  }

  // -------------------------------------------------------------- validation

  function validateBeginResult(result, { transferId, direction, size }) {
    if (result === null || typeof result !== 'object' || Array.isArray(result)) {
      throw new TransferError('internal', 'the node returned an invalid transfer handle')
    }
    if (result.transfer_id !== transferId) throw new TransferError('internal', 'the node returned a different transfer id')
    if (result.direction !== undefined && result.direction !== direction) {
      throw new TransferError('internal', 'the node opened the wrong transfer direction')
    }
    if (result.next_offset !== 0) throw new TransferError('chunk_gap', 'the node did not start the transfer at offset 0')
    if (size !== undefined && result.size !== size) {
      throw new TransferError('size_mismatch', 'the node reported a different file size')
    }
  }

  function validateSendBegin(result, { transferId }) {
    validateBeginResult(result, { transferId, direction: 'send' })
    if (!Number.isSafeInteger(result.size) || result.size < 0) {
      throw new TransferError('size_mismatch', 'the node did not report a valid file size')
    }
    return { size: result.size }
  }

  function validateWriteAck(result, { transferId, offset, bytes }) {
    if (result === null || typeof result !== 'object' || Array.isArray(result)) {
      throw new TransferError('internal', 'the node returned an invalid chunk acknowledgement')
    }
    if (result.transfer_id !== transferId) throw new TransferError('internal', 'the node acknowledged a different transfer id')
    if (result.offset !== offset) throw new TransferError('chunk_gap', 'the node acknowledged a different chunk offset')
    if (result.bytes !== bytes) throw new TransferError('size_mismatch', 'the node acknowledged a different chunk size')
    if (result.next_offset !== offset + bytes) {
      throw new TransferError('chunk_gap', 'the node reported an unexpected next offset')
    }
  }

  function validateReadResult(result, { transferId, offset, size, maxBytes }) {
    if (result === null || typeof result !== 'object' || Array.isArray(result)) {
      throw new TransferError('internal', 'the node returned an invalid chunk')
    }
    if (result.transfer_id !== transferId) throw new TransferError('internal', 'the node returned a different transfer id')
    if (result.offset !== offset) throw new TransferError('chunk_gap', 'the node returned a different chunk offset')
    if (result.total_size !== size) throw new TransferError('size_mismatch', 'the node reported a different total size')
    if (!Number.isSafeInteger(result.bytes) || result.bytes < 0 || result.bytes > maxBytes) {
      throw new TransferError('size_mismatch', 'the node returned an invalid chunk size')
    }
    const nextOffset = offset + result.bytes
    if (result.next_offset !== nextOffset) throw new TransferError('chunk_gap', 'the node reported an unexpected next offset')
    const buffer = decodeBase64Chunk(result.data_b64)
    if (buffer === null || buffer.length !== result.bytes) {
      throw new TransferError('io_error', 'the node returned an undecodable chunk')
    }
    if (typeof result.sha256 !== 'string' || result.sha256.toLowerCase() !== sha256Hex(buffer)) {
      throw new TransferError('hash_mismatch', 'the node returned a chunk whose digest does not match')
    }
    const isLast = nextOffset === size
    if (result.eof === true && !isLast) throw new TransferError('size_mismatch', 'the node signalled EOF before the end of the file')
    if (result.eof !== true && isLast) throw new TransferError('size_mismatch', 'the node did not signal EOF at the end of the file')
    if (result.bytes === 0 && !isLast) throw new TransferError('chunk_gap', 'the node returned an empty chunk before the end of the file')
    return buffer
  }

  function validateCommitResult(result, { transferId, size, sha256 }) {
    if (result === null || typeof result !== 'object' || Array.isArray(result)) {
      throw new TransferError('internal', 'the node returned an invalid commit result')
    }
    if (result.transfer_id !== transferId) throw new TransferError('internal', 'the node committed a different transfer id')
    if (result.status !== 'completed') throw new TransferError('io_error', 'the node did not report the transfer as completed')
    if (result.size !== size) throw new TransferError('size_mismatch', 'the node committed a different file size')
    if (typeof result.sha256 !== 'string' || result.sha256.toLowerCase() !== sha256) {
      throw new TransferError('hash_mismatch', 'the node committed a different file digest')
    }
  }

  /** Hash a local file by path for the push stability check. */
  async function hashLocalFile(filePath, expectedSize, chunkBytes) {
    let handle = null
    try {
      handle = await openSourceFile(filePath)
      const stat = await handle.stat()
      if (!stat.isFile() || stat.size !== expectedSize) return { ok: false, reason: 'size_changed' }
      const hash = createHash('sha256')
      let offset = 0
      for (;;) {
        const buffer = Buffer.allocUnsafe(chunkBytes)
        const bytesRead = await readExact(handle, buffer, offset, chunkBytes)
        if (bytesRead === 0) break
        hash.update(buffer.subarray(0, bytesRead))
        offset += bytesRead
        if (offset > expectedSize) return { ok: false, reason: 'size_changed' }
      }
      if (offset !== expectedSize) return { ok: false, reason: 'size_changed' }
      return { ok: true, size: offset, sha256: hash.digest('hex') }
    } catch {
      return { ok: false, reason: 'io_error' }
    } finally {
      await closeHandle(handle)
    }
  }

  // ------------------------------------------------------------------ push

  /** Local file -> node (node `receive`). */
  async function push(exec, rawArgs) {
    let nodeId = null
    let record = null
    let handle = null
    let began = false
    try {
      nodeId = nodeIdOf(rawArgs)
      const context = await resolveContext(exec)
      const options = pathOptionsOf(rawArgs)
      const source = await resolveLocalSource(options.localPath, context.cwd, context.policy)
      if (source.size > settings.maxFileBytes) {
        throw new TransferError('payload_too_large', `the file is larger than the ${settings.maxFileBytes}-byte transfer limit`)
      }
      const transferId = newTransferId()
      record = createRecord({
        transferId,
        nodeId,
        sessionId: context.sessionId,
        direction: 'receive',
        localPath: source.sourcePath,
        remotePath: options.remotePath,
        size: source.size,
      })
      remember(record)
      log.info?.(`remote-nodes: transfer ${transferId} push started (${source.size} bytes)`)

      const beginOutcome = await requestNode(exec, nodeId, context.sessionId, 'fs.transfer.begin', {
        direction: 'receive',
        transfer_id: transferId,
        path: options.remotePath,
        size: source.size,
        overwrite: options.overwrite,
        create_dirs: options.createDirs,
      }, settings.requestTimeoutMs)
      if (beginOutcome.ok !== true) throw new NodeFailure(beginOutcome)
      began = true
      validateBeginResult(beginOutcome.result, { transferId, direction: 'receive', size: source.size })
      record.status = 'receiving'
      record.updated_at_ms = Date.now()

      handle = await openSourceFile(source.sourcePath)
      const stat = await handle.stat()
      if (!stat.isFile() || stat.size !== source.size) {
        throw new TransferError('source_changed', 'the source file changed before it could be read')
      }
      const hash = createHash('sha256')
      let offset = 0
      while (offset < source.size) {
        if (exec?.signal?.aborted) throw new TransferError('aborted', 'the transfer was cancelled', { status: 'aborted' })
        const length = Math.min(settings.chunkBytes, source.size - offset)
        const buffer = Buffer.allocUnsafe(length)
        const bytesRead = await readExact(handle, buffer, offset, length)
        if (bytesRead !== length) {
          throw new TransferError('source_changed', 'the source file was truncated during the transfer')
        }
        const chunk = buffer.subarray(0, bytesRead)
        hash.update(chunk)
        await writeChunkWithRecovery(exec, record, chunk, offset)
        offset += bytesRead
        record.next_offset = offset
        record.updated_at_ms = Date.now()
      }
      const sentSha = hash.digest('hex')
      await closeHandle(handle)
      handle = null

      // Re-open and re-hash the source: the node must publish only bytes that
      // still match what the stream sent.
      const verified = await hashLocalFile(source.sourcePath, source.size, settings.chunkBytes)
      if (!verified.ok) {
        if (verified.reason === 'io_error') {
          throw new TransferError('io_error', 'could not re-read the source file before commit')
        }
        throw new TransferError('source_changed', 'the source file changed during the transfer')
      }
      if (verified.sha256 !== sentSha || verified.size !== source.size) {
        throw new TransferError('source_changed', 'the source file changed during the transfer')
      }

      record.status = 'committing'
      record.commit_attempted = true
      record.updated_at_ms = Date.now()
      await commitWithRecovery(exec, record, source.size, sentSha)

      record.status = 'completed'
      record.sha256 = sentSha
      record.next_offset = source.size
      record.updated_at_ms = Date.now()
      log.info?.(`remote-nodes: transfer ${transferId} completed (${source.size} bytes)`)
      return { action: 'push', ok: true, ...metadataOf(record) }
    } catch (error) {
      await closeHandle(handle)
      if (began && record !== null) await abortBestEffort(exec, record)
      return failureResult(error, { record, nodeId })
    }
  }

  // ------------------------------------------------------------------ pull

  /** Node (node `send`) -> local file. */
  async function pull(exec, rawArgs) {
    let nodeId = null
    let record = null
    let handle = null
    let began = false
    try {
      nodeId = nodeIdOf(rawArgs)
      const context = await resolveContext(exec)
      const options = pathOptionsOf(rawArgs)
      const target = await resolveLocalTarget(options.localPath, context.cwd, context.policy, options)
      const transferId = newTransferId()
      record = createRecord({
        transferId,
        nodeId,
        sessionId: context.sessionId,
        direction: 'send',
        localPath: target.targetPath,
        remotePath: options.remotePath,
        size: null,
      })
      remember(record)
      const temp = await createExclusiveTemp(target.parentReal, transferId)
      handle = temp.handle
      record.temp_path = temp.tempPath
      log.info?.(`remote-nodes: transfer ${transferId} pull started`)

      const beginOutcome = await requestNode(exec, nodeId, context.sessionId, 'fs.transfer.begin', {
        direction: 'send',
        transfer_id: transferId,
        path: options.remotePath,
      }, settings.requestTimeoutMs)
      if (beginOutcome.ok !== true) throw new NodeFailure(beginOutcome)
      began = true
      const begin = validateSendBegin(beginOutcome.result, { transferId })
      if (begin.size > settings.maxFileBytes) {
        throw new TransferError('payload_too_large', `the remote file is larger than the ${settings.maxFileBytes}-byte transfer limit`)
      }
      record.size = begin.size
      record.status = 'sending'
      record.updated_at_ms = Date.now()

      const hash = createHash('sha256')
      let offset = 0
      while (offset < begin.size) {
        if (exec?.signal?.aborted) throw new TransferError('aborted', 'the transfer was cancelled', { status: 'aborted' })
        const readOutcome = await readChunkWithRecovery(exec, record, offset)
        const chunk = validateReadResult(readOutcome.result, {
          transferId,
          offset,
          size: begin.size,
          maxBytes: settings.chunkBytes,
        })
        await writeExact(handle, chunk, offset)
        hash.update(chunk)
        offset += chunk.length
        record.next_offset = offset
        record.updated_at_ms = Date.now()
      }
      if (offset !== begin.size) {
        throw new TransferError('size_mismatch', 'the node sent a different number of bytes than it announced')
      }
      const sha256 = hash.digest('hex')
      try {
        await handle.sync()
      } catch {
        // durability is best effort; the close below still flushes
      }
      await closeHandle(handle)
      handle = null

      record.status = 'committing'
      record.commit_attempted = true
      record.updated_at_ms = Date.now()
      await commitWithRecovery(exec, record, begin.size, sha256)

      const published = await publishTemp(record.temp_path, target.targetPath, options.overwrite)
      if (!published.ok) throw new TransferError(published.code, published.message)
      record.temp_path = null
      record.status = 'completed'
      record.sha256 = sha256
      record.next_offset = begin.size
      record.updated_at_ms = Date.now()
      log.info?.(`remote-nodes: transfer ${transferId} completed (${begin.size} bytes)`)
      return { action: 'pull', ok: true, ...metadataOf(record) }
    } catch (error) {
      await closeHandle(handle)
      if (record !== null) await cleanupTemp(record)
      if (began && record !== null) await abortBestEffort(exec, record)
      return failureResult(error, { record, nodeId })
    }
  }

  // ---------------------------------------------------------------- status

  /** A transfer that belongs to this session/node but is unknown here. */
  function transferNotFoundResult(nodeId, transferId) {
    return {
      node_id: nodeId,
      transfer_id: transferId,
      ok: false,
      error: { code: 'transfer_not_found', message: 'no transfer with this id belongs to the current session and node' },
    }
  }

  /**
   * A missing record whose id was minted by an earlier Host process cannot be
   * reported as `not_found`; the node may still know about it.
   */
  function missingTransferResult(nodeId, transferId, extra = {}) {
    if (runPrefixOf(transferId) !== HOST_TRANSFER_RUN_PREFIX) {
      return {
        node_id: nodeId,
        transfer_id: transferId,
        ok: false,
        status: 'unknown',
        error: { ...STALE_TRANSFER_ERROR },
        ...extra,
      }
    }
    return { ...transferNotFoundResult(nodeId, transferId), ...extra }
  }

  /** Query one transfer; ownership is checked before the node is contacted. */
  async function status(exec, rawArgs) {
    let nodeId = null
    let transferId = null
    try {
      nodeId = nodeIdOf(rawArgs)
      transferId = transferIdOf(rawArgs)
      const sessionId = sessionIdOf(exec)
      const record = records.get(transferId)
      if (record === undefined) return missingTransferResult(nodeId, transferId)
      if (record.node_id !== nodeId || record.session_id !== sessionId) {
        return transferNotFoundResult(nodeId, transferId)
      }
      let outcome
      try {
        outcome = await requestNode(exec, nodeId, sessionId, 'fs.transfer.status', {
          transfer_id: transferId,
        }, settings.statusTimeoutMs)
      } catch (error) {
        // A terminal success confirmed earlier is already a fact even if the
        // node is offline now; do not downgrade it to unknown.
        if (record.status === 'completed') return { ...metadataOf(record), ok: true }
        record.status = 'unknown'
        record.updated_at_ms = Date.now()
        return {
          ...metadataOf(record),
          ok: false,
          error: {
            code: typeof error?.code === 'string' && error.code.length > 0 ? error.code : 'unknown',
            message: boundedMessage(error?.message),
          },
        }
      }
      if (outcome.ok !== true) {
        const nodeError = normalizeNodeError(outcome.error)
        if (outcome.status === 'unknown') {
          record.status = 'unknown'
          record.updated_at_ms = Date.now()
          return { ...metadataOf(record), ok: false, error: nodeError }
        }
        if (nodeError.code === 'transfer_not_found') {
          // The node restarted and dropped every unfinished transfer's state;
          // the outcome can no longer be confirmed.
          if (record.status === 'completed') return { ...metadataOf(record), ok: true }
          record.status = 'unknown'
          record.updated_at_ms = Date.now()
          return { ...metadataOf(record), ok: false, error: nodeError }
        }
        record.status = record.status === 'completed' ? 'completed' : 'failed'
        record.updated_at_ms = Date.now()
        return { ...metadataOf(record), ok: false, error: nodeError }
      }
      const result = outcome.result
      if (result === null || typeof result !== 'object' || Array.isArray(result) || result.transfer_id !== transferId) {
        throw new TransferError('internal', 'the node returned an invalid transfer status')
      }
      const state = NODE_TRANSFER_STATUSES.has(result.status) ? result.status : 'unknown'
      record.status = state
      if (Number.isSafeInteger(result.size) && result.size >= 0) record.size = result.size
      if (Number.isSafeInteger(result.next_offset) && result.next_offset >= 0) record.next_offset = result.next_offset
      if (typeof result.sha256 === 'string' && result.sha256.length > 0) record.sha256 = result.sha256
      record.updated_at_ms = Date.now()
      const metadata = metadataOf(record)
      if (Number.isSafeInteger(result.total_size) && result.total_size >= 0) metadata.total_size = result.total_size
      if (result.error !== undefined) metadata.error = normalizeNodeError(result.error)
      return { ...metadata, ok: true }
    } catch (error) {
      const value = {
        node_id: nodeId,
        transfer_id: transferId,
        ok: false,
        error: {
          code: typeof error?.code === 'string' && error.code.length > 0 ? error.code : 'internal',
          message: boundedMessage(error?.message),
        },
      }
      return value
    }
  }

  // ---------------------------------------------------------------- cancel

  /** Abort one transfer; a completed transfer is reported, never destroyed. */
  async function cancel(exec, rawArgs) {
    let nodeId = null
    let transferId = null
    try {
      nodeId = nodeIdOf(rawArgs)
      transferId = transferIdOf(rawArgs)
      const sessionId = sessionIdOf(exec)
      const record = records.get(transferId)
      if (record === undefined) return missingTransferResult(nodeId, transferId, { cancelled: false })
      if (record.node_id !== nodeId || record.session_id !== sessionId) {
        return { ...transferNotFoundResult(nodeId, transferId), cancelled: false }
      }
      if (record.status === 'completed') {
        return { ...metadataOf(record), ok: true, cancelled: false }
      }
      record.abort_requested = true
      let outcome
      try {
        outcome = await requestNode(exec, nodeId, sessionId, 'fs.transfer.abort', {
          transfer_id: transferId,
        }, settings.abortTimeoutMs)
      } catch (error) {
        await cleanupTemp(record)
        record.status = 'unknown'
        record.updated_at_ms = Date.now()
        return {
          ...metadataOf(record),
          ok: false,
          cancelled: false,
          error: {
            code: typeof error?.code === 'string' && error.code.length > 0 ? error.code : 'unknown',
            message: boundedMessage(error?.message),
          },
        }
      }
      if (outcome.ok !== true) {
        const nodeError = normalizeNodeError(outcome.error)
        await cleanupTemp(record)
        record.status = outcome.status === 'unknown' || nodeError.code === 'transfer_not_found' ? 'unknown' : 'failed'
        record.updated_at_ms = Date.now()
        return { ...metadataOf(record), ok: false, cancelled: false, error: nodeError }
      }
      const result = outcome.result
      const state = result !== null && typeof result === 'object' && NODE_TRANSFER_STATUSES.has(result.status)
        ? result.status
        : 'aborted'
      if (state === 'completed') {
        // The node finished while the abort was in flight; the manager never
        // confirmed local publication, so it must not claim success.
        await cleanupTemp(record)
        record.status = 'unknown'
        record.updated_at_ms = Date.now()
        return {
          ...metadataOf(record),
          ok: false,
          cancelled: false,
          error: { code: 'unknown', message: 'the node completed the transfer but local publication was not confirmed' },
        }
      }
      await cleanupTemp(record)
      record.status = state === 'failed' ? 'failed' : 'aborted'
      record.updated_at_ms = Date.now()
      log.info?.(`remote-nodes: transfer ${transferId} ${record.status}`)
      return { ...metadataOf(record), ok: true, cancelled: true }
    } catch (error) {
      const value = {
        node_id: nodeId,
        transfer_id: transferId,
        ok: false,
        error: {
          code: typeof error?.code === 'string' && error.code.length > 0 ? error.code : 'internal',
          message: boundedMessage(error?.message),
        },
      }
      return value
    }
  }

  /** Dispatch by `args.action` for a single wired tool entry point. */
  function execute(exec, args) {
    const action = typeof args?.action === 'string' ? args.action : ''
    switch (action) {
      case 'push':
        return push(exec, args)
      case 'pull':
        return pull(exec, args)
      case 'status':
        return status(exec, args)
      case 'cancel':
        return cancel(exec, args)
      default:
        return Promise.resolve({
          ok: false,
          error: { code: 'bad_request', message: 'action must be one of: push, pull, status, cancel' },
        })
    }
  }

  return { push, pull, status, cancel, execute }
}

// ---------------------------------------------------------------- arg helpers

/** Read and validate `node_id`. */
function nodeIdOf(args) {
  const value = args?.node_id
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TransferError('bad_request', 'node_id is required')
  }
  if (value.length > 80) throw new TransferError('bad_request', 'node_id is too long')
  return value
}

/** Read and validate a host transfer id. */
function transferIdOf(args) {
  const value = args?.transfer_id
  if (typeof value !== 'string' || !TRANSFER_ID_PATTERN.test(value)) {
    throw new TransferError('bad_request', 'transfer_id is required and must have the form "xfr_..."')
  }
  return value
}

/** Read the shared local/remote path options for push and pull. */
function pathOptionsOf(args) {
  const input = args !== null && typeof args === 'object' && !Array.isArray(args) ? args : {}
  const localPath = input.local_path
  if (typeof localPath !== 'string' || localPath.length === 0) {
    throw new TransferError('bad_request', 'local_path is required')
  }
  if (localPath.length > MAX_PATH_LENGTH || localPath.includes('\0')) {
    throw new TransferError('bad_request', 'local_path is not a valid path')
  }
  const remotePath = input.remote_path
  if (typeof remotePath !== 'string' || remotePath.length === 0) {
    throw new TransferError('bad_request', 'remote_path is required')
  }
  if (remotePath.length > MAX_PATH_LENGTH || remotePath.includes('\0') || !isWindowsAbsolutePath(remotePath)) {
    throw new TransferError('bad_request', 'remote_path must be an absolute Windows path')
  }
  return {
    localPath,
    remotePath,
    overwrite: booleanOption(input.overwrite, 'overwrite'),
    createDirs: booleanOption(input.create_dirs, 'create_dirs'),
  }
}

/** Validate an optional boolean flag. */
function booleanOption(value, name) {
  if (value === undefined || value === null) return false
  if (typeof value !== 'boolean') throw new TransferError('bad_request', `"${name}" must be a boolean`)
  return value
}

/** Normalize the plugin config with conservative defaults. */
function readSettings(config) {
  const raw = config !== null && typeof config === 'object' && !Array.isArray(config) ? config : {}
  const maxFileBytes = Number.isSafeInteger(raw.maxFileBytes) && raw.maxFileBytes > 0
    ? raw.maxFileBytes
    : DEFAULT_MAX_FILE_BYTES
  const requestTimeoutMs = Number.isInteger(raw.requestTimeoutMs) && raw.requestTimeoutMs >= 1000
    ? Math.min(raw.requestTimeoutMs, 3600000)
    : DEFAULT_REQUEST_TIMEOUT_MS
  const commitTimeoutMs = Number.isInteger(raw.commitTimeoutMs) && raw.commitTimeoutMs >= 1000
    ? Math.min(raw.commitTimeoutMs, 3600000)
    : requestTimeoutMs
  const maxRecords = Number.isInteger(raw.maxRecords) && raw.maxRecords >= 8
    ? Math.min(raw.maxRecords, 4096)
    : DEFAULT_MAX_RECORDS
  return {
    chunkBytes: TRANSFER_CHUNK_BYTES,
    maxFileBytes,
    requestTimeoutMs,
    commitTimeoutMs,
    statusTimeoutMs: Math.min(requestTimeoutMs, 30000),
    abortTimeoutMs: Math.min(requestTimeoutMs, 30000),
    maxRecords,
  }
}

/** Normalize a policy resolved by `ctx.sandboxPolicy` or fall back safely. */
function normalizePolicy(rawPolicy, cwd) {
  const mode = rawPolicy !== null && typeof rawPolicy === 'object' && SANDBOX_MODES.has(rawPolicy.mode)
    ? rawPolicy.mode
    : 'workspace-write'
  let workspaceRoot = cwd
  if (rawPolicy !== null && typeof rawPolicy === 'object'
    && typeof rawPolicy.workspaceRoot === 'string' && rawPolicy.workspaceRoot.length > 0) {
    try {
      workspaceRoot = path.resolve(rawPolicy.workspaceRoot)
    } catch {
      workspaceRoot = cwd
    }
  }
  let additionalWritableRoots = []
  if (rawPolicy !== null && typeof rawPolicy === 'object' && Array.isArray(rawPolicy.additionalWritableRoots)) {
    additionalWritableRoots = rawPolicy.additionalWritableRoots
      .filter(root => typeof root === 'string' && root.length > 0)
      .map(root => {
        try {
          return path.resolve(root)
        } catch {
          return null
        }
      })
      .filter(root => root !== null)
  }
  return { mode, workspaceRoot, additionalWritableRoots }
}
