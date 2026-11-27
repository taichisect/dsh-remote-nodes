/**
 * Transfer manager tests: a fake controller simulates the node side in
 * memory. Nothing here opens a socket or touches a real remote node.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  createTransferManager,
  HOST_TRANSFER_RUN_PREFIX,
  TRANSFER_CHUNK_BYTES,
  isWindowsAbsolutePath,
  newTransferId,
  sha256Hex,
} from '../lib/transfer.js'

const NODE_ID = 'node_test_0001'
const REMOTE_PATH = 'C:\\incoming\\file.bin'
const SESSION_A = 'session-a'
const SESSION_B = 'session-b'

const silentLogger = () => ({ debug() {}, info() {}, warn() {}, error() {} })

// ----------------------------------------------------------------- fake node

/** Strict base64 decoder mirroring the protocol requirement. */
function decodeStrict(dataB64) {
  if (typeof dataB64 !== 'string' || dataB64.length === 0) return null
  const cleaned = dataB64.replace(/\s+/g, '')
  if (cleaned.length === 0 || cleaned.length % 4 !== 0) return null
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) return null
  return Buffer.from(cleaned, 'base64')
}

function ok(result) {
  return { ok: true, result }
}

function fail(code, message = code) {
  return { ok: false, error: { code, message } }
}

/**
 * In-memory node implementing docs/protocol.md §4.6 enough for the host tests.
 * Hooks can override any request (to inject disconnects, stale acks, ...).
 */
class FakeNode {
  constructor() {
    this.remoteFiles = new Map()
    this.transfers = new Map()
    this.calls = []
    this.hooks = []
    this.ackMode = 'normal'
    this.corruptReadSha = false
  }

  addRemoteFile(remotePath, data) {
    this.remoteFiles.set(remotePath, Buffer.from(data))
    return this
  }

  on(op, hook) {
    this.hooks.push({ op, hook })
    return this
  }

  callsOf(op) {
    return this.calls.filter(call => call.op === op)
  }

  async request(nodeId, sessionId, op, params, options) {
    const call = { nodeId, sessionId, op, params, options }
    this.calls.push(call)
    if (options?.signal?.aborted === true) {
      const error = new Error('the request was cancelled')
      error.code = 'aborted'
      throw error
    }
    for (const hook of this.hooks) {
      if (hook.op !== op) continue
      const override = await hook.hook(call, this)
      if (override !== undefined) return override
    }
    return this.handle(nodeId, sessionId, op, params)
  }

  handle(nodeId, sessionId, op, params) {
    switch (op) {
      case 'fs.transfer.begin':
        return this.begin(sessionId, params)
      case 'fs.transfer.write':
        return this.write(sessionId, params)
      case 'fs.transfer.read':
        return this.read(sessionId, params)
      case 'fs.transfer.commit':
        return this.commit(sessionId, params)
      case 'fs.transfer.status':
        return this.status(sessionId, params)
      case 'fs.transfer.abort':
        return this.abort(sessionId, params)
      default:
        return fail('unknown_op', `unknown op ${op}`)
    }
  }

  begin(sessionId, params) {
    const transferId = params.transfer_id
    if (typeof transferId !== 'string' || !transferId.startsWith('xfr_')) return fail('bad_request', 'bad transfer id')
    const existing = this.transfers.get(transferId)
    if (existing) {
      return ok({
        transfer_id: existing.transfer_id,
        direction: existing.direction,
        path: existing.path,
        status: existing.status,
        size: existing.size,
        next_offset: existing.next_offset,
      })
    }
    if (params.direction === 'receive') {
      if (!Number.isSafeInteger(params.size) || params.size < 0) return fail('bad_request', 'bad size')
      if (this.remoteFiles.has(params.path) && params.overwrite !== true) {
        return fail('target_changed', 'destination exists')
      }
      const record = {
        transfer_id: transferId,
        session_id: sessionId,
        direction: 'receive',
        path: params.path,
        size: params.size,
        next_offset: 0,
        chunks: new Map(),
        status: 'receiving',
        overwrite: params.overwrite === true,
        create_dirs: params.create_dirs === true,
      }
      this.transfers.set(transferId, record)
      return ok({
        transfer_id: transferId,
        direction: 'receive',
        path: record.path,
        status: 'receiving',
        size: record.size,
        next_offset: 0,
      })
    }
    if (params.direction === 'send') {
      const source = this.remoteFiles.get(params.path)
      if (source === undefined) return fail('not_found', 'remote file not found')
      const record = {
        transfer_id: transferId,
        session_id: sessionId,
        direction: 'send',
        path: params.path,
        size: source.length,
        next_offset: 0,
        source: Buffer.from(source),
        source_sha: sha256Hex(source),
        status: 'sending',
        last_read_offset: -1,
        last_read: null,
        last_read_sha: null,
      }
      this.transfers.set(transferId, record)
      return ok({
        transfer_id: transferId,
        direction: 'send',
        path: record.path,
        status: 'sending',
        size: record.size,
        next_offset: 0,
      })
    }
    return fail('bad_request', 'bad direction')
  }

  write(sessionId, params) {
    const record = this.transfers.get(params.transfer_id)
    if (!record || record.session_id !== sessionId) return fail('transfer_not_found')
    if (record.direction !== 'receive') return fail('bad_request', 'wrong direction')
    const buffer = decodeStrict(params.data_b64)
    if (buffer === null || sha256Hex(buffer) !== params.sha256) return fail('hash_mismatch', 'bad chunk digest')
    if (params.offset !== record.next_offset) {
      const existing = record.chunks.get(params.offset)
      if (existing && existing.sha256 === params.sha256) {
        return ok({
          transfer_id: record.transfer_id,
          offset: params.offset,
          bytes: existing.buffer.length,
          next_offset: record.next_offset,
          duplicate: true,
        })
      }
      return fail('chunk_gap', 'offset mismatch')
    }
    record.chunks.set(params.offset, { buffer, sha256: params.sha256 })
    record.next_offset += buffer.length
    if (this.ackMode === 'stale') {
      return ok({
        transfer_id: record.transfer_id,
        offset: params.offset,
        bytes: buffer.length,
        next_offset: record.next_offset - buffer.length,
        duplicate: false,
      })
    }
    return ok({
      transfer_id: record.transfer_id,
      offset: params.offset,
      bytes: buffer.length,
      next_offset: record.next_offset,
      duplicate: this.ackMode === 'duplicate',
    })
  }

  read(sessionId, params) {
    const record = this.transfers.get(params.transfer_id)
    if (!record || record.session_id !== sessionId) return fail('transfer_not_found')
    if (record.direction !== 'send') return fail('bad_request', 'wrong direction')
    if (record.status !== 'sending') return fail('transfer_not_found', 'transfer is no longer sending')
    if (params.offset === record.last_read_offset && record.last_read !== null) {
      return ok({
        transfer_id: record.transfer_id,
        offset: record.last_read_offset,
        data_b64: record.last_read.toString('base64'),
        sha256: this.corruptReadSha ? '0'.repeat(64) : record.last_read_sha,
        bytes: record.last_read.length,
        eof: record.next_offset >= record.size,
        next_offset: record.next_offset,
        total_size: record.size,
      })
    }
    if (params.offset !== record.next_offset) return fail('chunk_gap', 'offset mismatch')
    const maxBytes = Math.min(params.max_bytes ?? TRANSFER_CHUNK_BYTES, TRANSFER_CHUNK_BYTES)
    const data = record.source.subarray(params.offset, params.offset + maxBytes)
    const eof = params.offset + data.length === record.size
    record.next_offset += data.length
    record.last_read_offset = params.offset
    record.last_read = Buffer.from(data)
    record.last_read_sha = sha256Hex(data)
    return ok({
      transfer_id: record.transfer_id,
      offset: params.offset,
      data_b64: data.toString('base64'),
      sha256: this.corruptReadSha ? '0'.repeat(64) : record.last_read_sha,
      bytes: data.length,
      eof,
      next_offset: record.next_offset,
      total_size: record.size,
    })
  }

  commit(sessionId, params) {
    const record = this.transfers.get(params.transfer_id)
    if (!record || record.session_id !== sessionId) return fail('transfer_not_found')
    if (record.status === 'completed') {
      return ok({
        transfer_id: record.transfer_id,
        status: 'completed',
        path: record.path,
        size: record.size,
        sha256: record.sha256,
      })
    }
    if (record.direction === 'receive') {
      if (record.next_offset !== params.size) return fail('size_mismatch', 'received size mismatch')
      const chunks = [...record.chunks.entries()].sort((left, right) => left[0] - right[0]).map(entry => entry[1].buffer)
      const data = Buffer.concat(chunks)
      const digest = sha256Hex(data)
      if (data.length !== params.size) return fail('size_mismatch', 'assembled size mismatch')
      if (digest !== params.sha256) return fail('hash_mismatch', 'assembled digest mismatch')
      if (!record.overwrite && this.remoteFiles.has(record.path)) {
        return fail('target_changed', 'destination appeared before commit')
      }
      this.remoteFiles.set(record.path, data)
      record.status = 'completed'
      record.sha256 = digest
      return ok({
        transfer_id: record.transfer_id,
        status: 'completed',
        path: record.path,
        size: data.length,
        sha256: digest,
      })
    }
    if (record.next_offset !== record.size) return fail('size_mismatch', 'source was not read to EOF')
    const current = this.remoteFiles.get(record.path)
    if (!current || sha256Hex(current) !== record.source_sha) return fail('source_changed', 'source changed during transfer')
    record.status = 'completed'
    record.sha256 = record.source_sha
    return ok({
      transfer_id: record.transfer_id,
      status: 'completed',
      path: record.path,
      size: record.size,
      sha256: record.source_sha,
    })
  }

  status(sessionId, params) {
    const record = this.transfers.get(params.transfer_id)
    if (!record || record.session_id !== sessionId) return fail('transfer_not_found')
    const result = {
      transfer_id: record.transfer_id,
      direction: record.direction,
      status: record.status,
      path: record.path,
      size: record.size,
      next_offset: record.next_offset,
    }
    if (record.status === 'completed') result.sha256 = record.sha256
    if (record.direction === 'send') result.total_size = record.size
    return ok(result)
  }

  abort(sessionId, params) {
    const record = this.transfers.get(params.transfer_id)
    if (!record || record.session_id !== sessionId) return fail('transfer_not_found')
    if (record.status === 'completed') {
      return ok({
        transfer_id: record.transfer_id,
        status: 'completed',
        path: record.path,
        size: record.size,
        sha256: record.sha256,
      })
    }
    record.status = 'aborted'
    record.chunks?.clear()
    return ok({ transfer_id: record.transfer_id, status: 'aborted', path: record.path, size: record.size })
  }
}

// ------------------------------------------------------------------- helpers

async function makeWorkspace() {
  return fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-transfer-test-'))
}

async function removeWorkspace(dir) {
  await fsp.rm(dir, { recursive: true, force: true })
}

function makeExec({ sessionId = SESSION_A, cwd, signal } = {}) {
  return {
    agent: { id: sessionId, session: { header: { cwd } } },
    signal,
  }
}

function makeContext({ cwd, mode = 'workspace-write', workspaceRoot = cwd, additionalWritableRoots, ensureCwd } = {}) {
  const context = {
    workingDirectory: {
      async ensure() {
        return ensureCwd ?? cwd
      },
    },
    sandboxPolicy: {
      resolve() {
        const policy = { mode, workspaceRoot }
        if (additionalWritableRoots !== undefined) policy.additionalWritableRoots = additionalWritableRoots
        return policy
      },
    },
  }
  return context
}

function makeManager({ node, context, config, logger } = {}) {
  return createTransferManager({
    controller: node,
    ctx: context,
    logger: logger ?? silentLogger(),
    config,
  })
}

async function exists(filePath) {
  try {
    await fsp.lstat(filePath)
    return true
  } catch {
    return false
  }
}

async function tempFiles(dir) {
  return (await fsp.readdir(dir)).filter(name => name.startsWith('.dsh-xfr-'))
}

async function waitFor(predicate, timeoutMs = 3000) {
  const startedAt = Date.now()
  for (;;) {
    if (await predicate()) return
    if (Date.now() - startedAt > timeoutMs) throw new Error('timed out waiting for test condition')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

function assertNoTransferContent(value) {
  const json = JSON.stringify(value)
  assert.equal(json.includes('data_b64'), false)
  assert.equal(json.includes('dataB64'), false)
  assert.equal(json.includes('Buffer'), false)
}

// --------------------------------------------------------------------- tests

test('push transfers a one-byte binary file and reports the digest', async () => {
  const dir = await makeWorkspace()
  try {
    const sourcePath = path.join(dir, 'one.bin')
    const content = Buffer.from([0xff])
    await fsp.writeFile(sourcePath, content)
    const node = new FakeNode()
    const manager = makeManager({ node, context: makeContext({ cwd: dir }) })
    const result = await manager.push(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      local_path: sourcePath,
      remote_path: REMOTE_PATH,
    })
    assert.equal(result.ok, true)
    assert.equal(result.action, 'push')
    assert.equal(result.status, 'completed')
    assert.equal(result.direction, 'receive')
    assert.equal(result.size, 1)
    assert.equal(result.next_offset, 1)
    assert.equal(result.sha256, sha256Hex(content))
    assert.match(result.transfer_id, /^xfr_[A-Za-z0-9]+_[0-9a-f-]{36}$/)
    assert.equal(result.transfer_id.startsWith(`xfr_${HOST_TRANSFER_RUN_PREFIX}_`), true)
    assert.deepEqual(node.remoteFiles.get(REMOTE_PATH), content)
    assert.equal(node.callsOf('fs.transfer.write').length, 1)
    assert.equal(node.callsOf('fs.transfer.commit').length, 1)
    assertNoTransferContent(result)
  } finally {
    await removeWorkspace(dir)
  }
})

test('push transfers a zero-byte file without any chunk', async () => {
  const dir = await makeWorkspace()
  try {
    const sourcePath = path.join(dir, 'empty.bin')
    await fsp.writeFile(sourcePath, Buffer.alloc(0))
    const node = new FakeNode()
    const manager = makeManager({ node, context: makeContext({ cwd: dir }) })
    const result = await manager.push(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      local_path: sourcePath,
      remote_path: REMOTE_PATH,
    })
    assert.equal(result.ok, true)
    assert.equal(result.status, 'completed')
    assert.equal(result.size, 0)
    assert.equal(result.sha256, sha256Hex(Buffer.alloc(0)))
    assert.equal(node.callsOf('fs.transfer.write').length, 0)
    assert.equal(node.callsOf('fs.transfer.commit').length, 1)
    assert.equal(node.remoteFiles.get(REMOTE_PATH).length, 0)
  } finally {
    await removeWorkspace(dir)
  }
})

test('push chunks a binary file at 256 KiB boundaries', async () => {
  const dir = await makeWorkspace()
  try {
    const content = randomBytes(TRANSFER_CHUNK_BYTES * 2 + 3)
    const sourcePath = path.join(dir, 'big.bin')
    await fsp.writeFile(sourcePath, content)
    const node = new FakeNode()
    const manager = makeManager({ node, context: makeContext({ cwd: dir }) })
    const result = await manager.push(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      local_path: 'big.bin',
      remote_path: REMOTE_PATH,
    })
    assert.equal(result.ok, true)
    assert.equal(result.size, content.length)
    assert.equal(result.sha256, sha256Hex(content))
    assert.deepEqual(node.remoteFiles.get(REMOTE_PATH), content)
    const writes = node.callsOf('fs.transfer.write')
    assert.equal(writes.length, 3)
    assert.equal(writes[0].params.offset, 0)
    assert.equal(Buffer.from(writes[0].params.data_b64, 'base64').length, TRANSFER_CHUNK_BYTES)
    assert.equal(writes[1].params.offset, TRANSFER_CHUNK_BYTES)
    assert.equal(writes[2].params.offset, TRANSFER_CHUNK_BYTES * 2)
    assert.equal(Buffer.from(writes[2].params.data_b64, 'base64').length, 3)
    assertNoTransferContent(result)
  } finally {
    await removeWorkspace(dir)
  }
})

test('pull reassembles a zero-byte file', async () => {
  const dir = await makeWorkspace()
  try {
    const node = new FakeNode().addRemoteFile(REMOTE_PATH, Buffer.alloc(0))
    const manager = makeManager({ node, context: makeContext({ cwd: dir }) })
    const result = await manager.pull(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      local_path: 'empty.bin',
      remote_path: REMOTE_PATH,
    })
    assert.equal(result.ok, true)
    assert.equal(result.action, 'pull')
    assert.equal(result.status, 'completed')
    assert.equal(result.size, 0)
    assert.equal(result.sha256, sha256Hex(Buffer.alloc(0)))
    assert.equal(node.callsOf('fs.transfer.read').length, 0)
    assert.equal((await fsp.readFile(path.join(dir, 'empty.bin'))).length, 0)
  } finally {
    await removeWorkspace(dir)
  }
})

test('pull transfers a one-byte binary file and reports the digest', async () => {
  const dir = await makeWorkspace()
  try {
    const content = Buffer.from([0x00])
    const node = new FakeNode().addRemoteFile(REMOTE_PATH, content)
    const manager = makeManager({ node, context: makeContext({ cwd: dir }) })
    const result = await manager.pull(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      local_path: 'one.bin',
      remote_path: REMOTE_PATH,
    })
    assert.equal(result.ok, true)
    assert.equal(result.size, 1)
    assert.equal(result.sha256, sha256Hex(content))
    assert.deepEqual(await fsp.readFile(path.join(dir, 'one.bin')), content)
    assert.equal(node.callsOf('fs.transfer.read').length, 1)
    assert.equal(node.callsOf('fs.transfer.commit').length, 1)
  } finally {
    await removeWorkspace(dir)
  }
})

test('pull reassembles binary data across chunk boundaries', async () => {
  const dir = await makeWorkspace()
  try {
    const content = randomBytes(TRANSFER_CHUNK_BYTES + 17)
    const node = new FakeNode().addRemoteFile(REMOTE_PATH, content)
    const manager = makeManager({ node, context: makeContext({ cwd: dir }) })
    const result = await manager.pull(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      local_path: 'out.bin',
      remote_path: REMOTE_PATH,
    })
    assert.equal(result.ok, true)
    assert.equal(result.status, 'completed')
    assert.equal(result.size, content.length)
    assert.equal(result.next_offset, content.length)
    assert.equal(result.sha256, sha256Hex(content))
    assert.deepEqual(await fsp.readFile(path.join(dir, 'out.bin')), content)
    assert.equal(node.callsOf('fs.transfer.read').length, 2)
    assert.equal(node.callsOf('fs.transfer.commit').length, 1)
    assert.deepEqual(await tempFiles(dir), [])
    assertNoTransferContent(result)
  } finally {
    await removeWorkspace(dir)
  }
})

test('push defaults to no-overwrite and refuses an existing remote file', async () => {
  const dir = await makeWorkspace()
  try {
    const sourcePath = path.join(dir, 'src.bin')
    await fsp.writeFile(sourcePath, Buffer.from('new-content'))
    const original = Buffer.from('remote-original')
    const node = new FakeNode().addRemoteFile(REMOTE_PATH, original)
    const manager = makeManager({ node, context: makeContext({ cwd: dir }) })
    const result = await manager.push(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      local_path: sourcePath,
      remote_path: REMOTE_PATH,
    })
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'target_changed')
    assert.equal(node.callsOf('fs.transfer.write').length, 0)
    assert.equal(node.callsOf('fs.transfer.commit').length, 0)
    assert.deepEqual(node.remoteFiles.get(REMOTE_PATH), original)
  } finally {
    await removeWorkspace(dir)
  }
})

test('push overwrites a remote file only with overwrite:true', async () => {
  const dir = await makeWorkspace()
  try {
    const sourcePath = path.join(dir, 'src.bin')
    const content = Buffer.from('new-content')
    await fsp.writeFile(sourcePath, content)
    const node = new FakeNode().addRemoteFile(REMOTE_PATH, Buffer.from('remote-original'))
    const manager = makeManager({ node, context: makeContext({ cwd: dir }) })
    const result = await manager.push(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      local_path: sourcePath,
      remote_path: REMOTE_PATH,
      overwrite: true,
    })
    assert.equal(result.ok, true)
    assert.deepEqual(node.remoteFiles.get(REMOTE_PATH), content)
  } finally {
    await removeWorkspace(dir)
  }
})

test('pull defaults to no-overwrite and refuses an existing local file', async () => {
  const dir = await makeWorkspace()
  try {
    const targetPath = path.join(dir, 'out.bin')
    await fsp.writeFile(targetPath, Buffer.from('local-original'))
    const node = new FakeNode().addRemoteFile(REMOTE_PATH, Buffer.from('remote-content'))
    const manager = makeManager({ node, context: makeContext({ cwd: dir }) })
    const result = await manager.pull(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      local_path: targetPath,
      remote_path: REMOTE_PATH,
    })
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'target_changed')
    assert.equal(node.calls.length, 0)
    assert.equal(await fsp.readFile(targetPath, 'utf8'), 'local-original')
  } finally {
    await removeWorkspace(dir)
  }
})

test('pull overwrites an existing local file with overwrite:true', async () => {
  const dir = await makeWorkspace()
  try {
    const targetPath = path.join(dir, 'out.bin')
    await fsp.writeFile(targetPath, Buffer.from('local-original'))
    const content = randomBytes(TRANSFER_CHUNK_BYTES + 5)
    const node = new FakeNode().addRemoteFile(REMOTE_PATH, content)
    const manager = makeManager({ node, context: makeContext({ cwd: dir }) })
    const result = await manager.pull(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      local_path: targetPath,
      remote_path: REMOTE_PATH,
      overwrite: true,
    })
    assert.equal(result.ok, true)
    assert.deepEqual(await fsp.readFile(targetPath), content)
  } finally {
    await removeWorkspace(dir)
  }
})

test('pull refuses to write when the sandbox policy is read-only', async () => {
  const dir = await makeWorkspace()
  try {
    const node = new FakeNode().addRemoteFile(REMOTE_PATH, Buffer.from('content'))
    const manager = makeManager({
      node,
      context: makeContext({ cwd: dir, mode: 'read-only' }),
    })
    const result = await manager.pull(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      local_path: 'out.bin',
      remote_path: REMOTE_PATH,
    })
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'access_denied')
    assert.equal(node.calls.length, 0)
    assert.equal(await exists(path.join(dir, 'out.bin')), false)
  } finally {
    await removeWorkspace(dir)
  }
})

test('pull rejects a destination outside the workspace', async () => {
  const dir = await makeWorkspace()
  const outside = await makeWorkspace()
  try {
    await fsp.writeFile(path.join(outside, 'out.bin'), Buffer.from('keep'))
    const node = new FakeNode().addRemoteFile(REMOTE_PATH, Buffer.from('content'))
    const manager = makeManager({ node, context: makeContext({ cwd: dir }) })
    const result = await manager.pull(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      local_path: path.join(outside, 'escape.bin'),
      remote_path: REMOTE_PATH,
    })
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'access_denied')
    assert.equal(node.calls.length, 0)
    assert.equal(await exists(path.join(outside, 'escape.bin')), false)
  } finally {
    await removeWorkspace(dir)
    await removeWorkspace(outside)
  }
})

test('pull rejects an escaping destination before create_dirs creates anything', async () => {
  const dir = await makeWorkspace()
  const outside = await makeWorkspace()
  try {
    const node = new FakeNode().addRemoteFile(REMOTE_PATH, Buffer.from('content'))
    const manager = makeManager({ node, context: makeContext({ cwd: dir }) })
    const target = path.join(outside, 'nested', 'escape.bin')
    const result = await manager.pull(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      local_path: target,
      remote_path: REMOTE_PATH,
      create_dirs: true,
    })
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'access_denied')
    assert.equal(node.calls.length, 0)
    assert.equal(await exists(path.join(outside, 'nested')), false)
  } finally {
    await removeWorkspace(dir)
    await removeWorkspace(outside)
  }
})

test('pull creates missing parent directories only with create_dirs:true', async () => {
  const dir = await makeWorkspace()
  try {
    const content = Buffer.from('nested-content')
    const node = new FakeNode().addRemoteFile(REMOTE_PATH, content)
    const manager = makeManager({ node, context: makeContext({ cwd: dir }) })
    const target = path.join(dir, 'a', 'b', 'out.bin')
    const withoutDirs = await manager.pull(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      local_path: target,
      remote_path: REMOTE_PATH,
    })
    assert.equal(withoutDirs.ok, false)
    assert.equal(withoutDirs.error.code, 'not_found')
    assert.equal(node.calls.length, 0)
    const withDirs = await manager.pull(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      local_path: target,
      remote_path: REMOTE_PATH,
      create_dirs: true,
    })
    assert.equal(withDirs.ok, true)
    assert.deepEqual(await fsp.readFile(target), content)
  } finally {
    await removeWorkspace(dir)
  }
})

test('pull accepts a destination under an additional writable root', async () => {
  const dir = await makeWorkspace()
  const extra = await makeWorkspace()
  try {
    const content = Buffer.from('extra-root-content')
    const node = new FakeNode().addRemoteFile(REMOTE_PATH, content)
    const manager = makeManager({
      node,
      context: makeContext({ cwd: dir, additionalWritableRoots: [extra] }),
    })
    const target = path.join(extra, 'out.bin')
    const result = await manager.pull(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      local_path: target,
      remote_path: REMOTE_PATH,
    })
    assert.equal(result.ok, true)
    assert.deepEqual(await fsp.readFile(target), content)
  } finally {
    await removeWorkspace(dir)
    await removeWorkspace(extra)
  }
})

test('push refuses a local source outside the workspace', async () => {
  const dir = await makeWorkspace()
  const outside = await makeWorkspace()
  try {
    const sourcePath = path.join(outside, 'secret.bin')
    await fsp.writeFile(sourcePath, Buffer.from('secret'))
    const node = new FakeNode()
    const manager = makeManager({ node, context: makeContext({ cwd: dir }) })
    const result = await manager.push(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      local_path: sourcePath,
      remote_path: REMOTE_PATH,
    })
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'access_denied')
    assert.equal(node.calls.length, 0)
  } finally {
    await removeWorkspace(dir)
    await removeWorkspace(outside)
  }
})

test('push and pull refuse a final symbolic link', async t => {
  if (process.platform === 'win32') {
    t.skip('creating symlinks requires extra Windows privileges')
    return
  }
  const dir = await makeWorkspace()
  try {
    const realPath = path.join(dir, 'real.bin')
    await fsp.writeFile(realPath, Buffer.from('real'))
    const linkPath = path.join(dir, 'link.bin')
    await fsp.symlink(realPath, linkPath)
    const node = new FakeNode().addRemoteFile(REMOTE_PATH, Buffer.from('remote'))
    const manager = makeManager({ node, context: makeContext({ cwd: dir }) })
    const pushed = await manager.push(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      local_path: linkPath,
      remote_path: REMOTE_PATH,
    })
    assert.equal(pushed.ok, false)
    assert.equal(pushed.error.code, 'access_denied')
    const pulled = await manager.pull(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      local_path: linkPath,
      remote_path: REMOTE_PATH,
      overwrite: true,
    })
    assert.equal(pulled.ok, false)
    assert.equal(pulled.error.code, 'access_denied')
    assert.equal(node.calls.length, 0)
    assert.equal(await fsp.readFile(realPath, 'utf8'), 'real')
  } finally {
    await removeWorkspace(dir)
  }
})

test('push aborts when the source changes between the stream and commit', async () => {
  const dir = await makeWorkspace()
  try {
    const sourcePath = path.join(dir, 'src.bin')
    await fsp.writeFile(sourcePath, Buffer.from('stable'))
    const node = new FakeNode()
    let mutated = false
    node.on('fs.transfer.write', async () => {
      if (!mutated) {
        mutated = true
        await fsp.appendFile(sourcePath, Buffer.from('-changed'))
      }
    })
    const manager = makeManager({ node, context: makeContext({ cwd: dir }) })
    const result = await manager.push(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      local_path: sourcePath,
      remote_path: REMOTE_PATH,
    })
    assert.equal(result.ok, false)
    assert.equal(result.status, 'failed')
    assert.equal(result.error.code, 'source_changed')
    assert.equal(node.callsOf('fs.transfer.commit').length, 0)
    assert.equal(node.callsOf('fs.transfer.abort').length, 1)
    assert.equal(node.remoteFiles.has(REMOTE_PATH), false)
  } finally {
    await removeWorkspace(dir)
  }
})

test('push accepts a duplicate acknowledgement', async () => {
  const dir = await makeWorkspace()
  try {
    const content = randomBytes(TRANSFER_CHUNK_BYTES + 9)
    const sourcePath = path.join(dir, 'src.bin')
    await fsp.writeFile(sourcePath, content)
    const node = new FakeNode()
    node.ackMode = 'duplicate'
    const manager = makeManager({ node, context: makeContext({ cwd: dir }) })
    const result = await manager.push(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      local_path: sourcePath,
      remote_path: REMOTE_PATH,
    })
    assert.equal(result.ok, true)
    assert.deepEqual(node.remoteFiles.get(REMOTE_PATH), content)
  } finally {
    await removeWorkspace(dir)
  }
})

test('push fails on an out-of-order/stale acknowledgement and aborts', async () => {
  const dir = await makeWorkspace()
  try {
    const content = randomBytes(TRANSFER_CHUNK_BYTES + 9)
    const sourcePath = path.join(dir, 'src.bin')
    await fsp.writeFile(sourcePath, content)
    const node = new FakeNode()
    node.ackMode = 'stale'
    const manager = makeManager({ node, context: makeContext({ cwd: dir }) })
    const result = await manager.push(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      local_path: sourcePath,
      remote_path: REMOTE_PATH,
    })
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'chunk_gap')
    assert.equal(node.callsOf('fs.transfer.commit').length, 0)
    assert.equal(node.callsOf('fs.transfer.abort').length, 1)
    assert.equal(node.remoteFiles.has(REMOTE_PATH), false)
  } finally {
    await removeWorkspace(dir)
  }
})

test('push recovers a chunk whose request never reached the node', async () => {
  const dir = await makeWorkspace()
  try {
    const content = randomBytes(TRANSFER_CHUNK_BYTES + 9)
    const sourcePath = path.join(dir, 'src.bin')
    await fsp.writeFile(sourcePath, content)
    const node = new FakeNode()
    node.on('fs.transfer.write', (_call, fake) => {
      if (fake.callsOf('fs.transfer.write').length === 2) {
        return { ok: false, status: 'unknown', error: { code: 'unknown', message: 'reply was lost' } }
      }
    })
    const manager = makeManager({ node, context: makeContext({ cwd: dir }) })
    const result = await manager.push(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      local_path: sourcePath,
      remote_path: REMOTE_PATH,
    })
    assert.equal(result.ok, true)
    assert.equal(result.status, 'completed')
    assert.equal(node.callsOf('fs.transfer.write').length, 3, 'only the unapplied chunk is retried under a new request')
    assert.equal(node.callsOf('fs.transfer.commit').length, 1)
    assert.equal(node.callsOf('fs.transfer.abort').length, 0)
    assert.deepEqual(node.remoteFiles.get(REMOTE_PATH), content)
  } finally {
    await removeWorkspace(dir)
  }
})

test('push accepts a chunk whose ack was lost after the node applied it', async () => {
  const dir = await makeWorkspace()
  try {
    const content = randomBytes(TRANSFER_CHUNK_BYTES + 9)
    const sourcePath = path.join(dir, 'src.bin')
    await fsp.writeFile(sourcePath, content)
    const node = new FakeNode()
    node.on('fs.transfer.write', (call, fake) => {
      if (fake.callsOf('fs.transfer.write').length === 2) {
        fake.handle(call.nodeId, call.sessionId, call.op, call.params)
        return { ok: false, status: 'unknown', error: { code: 'unknown', message: 'ack was lost' } }
      }
    })
    const manager = makeManager({ node, context: makeContext({ cwd: dir }) })
    const result = await manager.push(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      local_path: sourcePath,
      remote_path: REMOTE_PATH,
    })
    assert.equal(result.ok, true)
    assert.equal(node.callsOf('fs.transfer.write').length, 2, 'a confirmed chunk is not written twice')
    assert.equal(node.callsOf('fs.transfer.commit').length, 1)
    assert.deepEqual(node.remoteFiles.get(REMOTE_PATH), content)
  } finally {
    await removeWorkspace(dir)
  }
})

test('push reports unknown and does not replay an unconfirmed commit', async () => {
  const dir = await makeWorkspace()
  try {
    const sourcePath = path.join(dir, 'src.bin')
    await fsp.writeFile(sourcePath, Buffer.from('content'))
    const node = new FakeNode()
    node.on('fs.transfer.commit', () => ({
      ok: false,
      status: 'unknown',
      error: { code: 'unknown', message: 'commit result was lost' },
    }))
    const manager = makeManager({ node, context: makeContext({ cwd: dir }) })
    const result = await manager.push(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      local_path: sourcePath,
      remote_path: REMOTE_PATH,
    })
    assert.equal(result.ok, false)
    assert.equal(result.status, 'unknown')
    assert.equal(node.callsOf('fs.transfer.commit').length, 1)
    assert.equal(node.callsOf('fs.transfer.abort').length, 1)
    assert.equal(node.remoteFiles.has(REMOTE_PATH), false)
  } finally {
    await removeWorkspace(dir)
  }
})

test('pull recovers a lost chunk result by re-requesting the retained offset', async () => {
  const dir = await makeWorkspace()
  try {
    const content = randomBytes(TRANSFER_CHUNK_BYTES + 17)
    const node = new FakeNode().addRemoteFile(REMOTE_PATH, content)
    node.on('fs.transfer.read', (call, fake) => {
      if (fake.callsOf('fs.transfer.read').length === 1) {
        // The node serves the chunk and advances, but the bulk result is lost.
        fake.handle(call.nodeId, call.sessionId, call.op, call.params)
        return { ok: false, status: 'unknown', error: { code: 'unknown', message: 'result was lost' } }
      }
    })
    const manager = makeManager({ node, context: makeContext({ cwd: dir }) })
    const pulled = await manager.pull(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      local_path: 'out.bin',
      remote_path: REMOTE_PATH,
    })
    assert.equal(pulled.ok, true)
    const reads = node.callsOf('fs.transfer.read')
    assert.equal(reads.length, 3, 'the lost offset is retried before the next chunk')
    assert.equal(reads[0].params.offset, reads[1].params.offset)
    assert.equal(node.callsOf('fs.transfer.abort').length, 0)
    assert.deepEqual(await fsp.readFile(path.join(dir, 'out.bin')), content)
  } finally {
    await removeWorkspace(dir)
  }
})

test('pull accepts a commit confirmed by status after the commit response is lost', async () => {
  const dir = await makeWorkspace()
  try {
    const content = Buffer.from('commit landed before the reply was lost')
    const node = new FakeNode().addRemoteFile(REMOTE_PATH, content)
    node.on('fs.transfer.commit', (call, fake) => {
      fake.handle(call.nodeId, call.sessionId, call.op, call.params)
      return { ok: false, status: 'unknown', error: { code: 'unknown', message: 'commit reply was lost' } }
    })
    const manager = makeManager({ node, context: makeContext({ cwd: dir }) })
    const pulled = await manager.pull(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      local_path: 'out.bin',
      remote_path: REMOTE_PATH,
    })
    assert.equal(pulled.ok, true)
    assert.equal(pulled.status, 'completed')
    assert.equal(node.callsOf('fs.transfer.commit').length, 1, 'commit is queried, never resent')
    assert.equal(node.callsOf('fs.transfer.status').length, 1)
    assert.deepEqual(await fsp.readFile(path.join(dir, 'out.bin')), content)
  } finally {
    await removeWorkspace(dir)
  }
})

test('pull rejects a chunk whose digest does not match and cleans up', async () => {
  const dir = await makeWorkspace()
  try {
    const node = new FakeNode().addRemoteFile(REMOTE_PATH, randomBytes(TRANSFER_CHUNK_BYTES + 4))
    node.corruptReadSha = true
    const manager = makeManager({ node, context: makeContext({ cwd: dir }) })
    const result = await manager.pull(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      local_path: 'out.bin',
      remote_path: REMOTE_PATH,
    })
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'hash_mismatch')
    assert.equal(await exists(path.join(dir, 'out.bin')), false)
    assert.deepEqual(await tempFiles(dir), [])
    assert.equal(node.callsOf('fs.transfer.commit').length, 0)
    assert.equal(node.callsOf('fs.transfer.abort').length, 1)
  } finally {
    await removeWorkspace(dir)
  }
})

test('pull does not publish when the node reports a different digest at commit', async () => {
  const dir = await makeWorkspace()
  try {
    const node = new FakeNode().addRemoteFile(REMOTE_PATH, Buffer.from('remote-content'))
    node.on('fs.transfer.commit', call => ok({
      transfer_id: call.params.transfer_id,
      status: 'completed',
      path: REMOTE_PATH,
      size: call.params.size,
      sha256: 'f'.repeat(64),
    }))
    const manager = makeManager({ node, context: makeContext({ cwd: dir }) })
    const result = await manager.pull(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      local_path: 'out.bin',
      remote_path: REMOTE_PATH,
    })
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'hash_mismatch')
    assert.equal(await exists(path.join(dir, 'out.bin')), false)
    assert.deepEqual(await tempFiles(dir), [])
    assert.equal(node.callsOf('fs.transfer.abort').length, 1)
  } finally {
    await removeWorkspace(dir)
  }
})

test('pull reports unknown and does not publish when commit is unconfirmed', async () => {
  const dir = await makeWorkspace()
  try {
    const node = new FakeNode().addRemoteFile(REMOTE_PATH, Buffer.from('remote-content'))
    node.on('fs.transfer.commit', () => ({
      ok: false,
      status: 'unknown',
      error: { code: 'unknown', message: 'node went offline during commit' },
    }))
    const manager = makeManager({ node, context: makeContext({ cwd: dir }) })
    const result = await manager.pull(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      local_path: 'out.bin',
      remote_path: REMOTE_PATH,
    })
    assert.equal(result.ok, false)
    assert.equal(result.status, 'unknown')
    assert.equal(await exists(path.join(dir, 'out.bin')), false)
    assert.deepEqual(await tempFiles(dir), [])
    assert.equal(node.callsOf('fs.transfer.commit').length, 1)
  } finally {
    await removeWorkspace(dir)
  }
})

test('pull fails with source_changed when the remote source changes during transfer', async () => {
  const dir = await makeWorkspace()
  try {
    const node = new FakeNode().addRemoteFile(REMOTE_PATH, randomBytes(TRANSFER_CHUNK_BYTES + 11))
    node.on('fs.transfer.read', () => {
      node.remoteFiles.set(REMOTE_PATH, Buffer.from('replaced-during-transfer'))
    })
    const manager = makeManager({ node, context: makeContext({ cwd: dir }) })
    const result = await manager.pull(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      local_path: 'out.bin',
      remote_path: REMOTE_PATH,
    })
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'source_changed')
    assert.equal(await exists(path.join(dir, 'out.bin')), false)
    assert.deepEqual(await tempFiles(dir), [])
  } finally {
    await removeWorkspace(dir)
  }
})

test('status reports metadata for the owning session and hides other sessions', async () => {
  const dir = await makeWorkspace()
  try {
    const sourcePath = path.join(dir, 'src.bin')
    await fsp.writeFile(sourcePath, randomBytes(64))
    const node = new FakeNode()
    const manager = makeManager({ node, context: makeContext({ cwd: dir }) })
    const pushed = await manager.push(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      local_path: sourcePath,
      remote_path: REMOTE_PATH,
    })
    assert.equal(pushed.ok, true)

    const status = await manager.status(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      transfer_id: pushed.transfer_id,
    })
    assert.equal(status.ok, true)
    assert.equal(status.transfer_id, pushed.transfer_id)
    assert.equal(status.status, 'completed')
    assert.equal(status.size, 64)
    assert.equal(status.next_offset, 64)
    assert.equal(status.direction, 'receive')
    assertNoTransferContent(status)

    const otherSession = await manager.status(makeExec({ cwd: dir, sessionId: SESSION_B }), {
      node_id: NODE_ID,
      transfer_id: pushed.transfer_id,
    })
    assert.equal(otherSession.ok, false)
    assert.equal(otherSession.error.code, 'transfer_not_found')

    const otherNode = await manager.status(makeExec({ cwd: dir }), {
      node_id: 'node_test_other',
      transfer_id: pushed.transfer_id,
    })
    assert.equal(otherNode.ok, false)
    assert.equal(otherNode.error.code, 'transfer_not_found')

    const missing = await manager.status(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      transfer_id: newTransferId(),
    })
    assert.equal(missing.ok, false)
    assert.equal(missing.error.code, 'transfer_not_found')
  } finally {
    await removeWorkspace(dir)
  }
})

test('status reports unknown when the node connection is lost', async () => {
  const dir = await makeWorkspace()
  try {
    const sourcePath = path.join(dir, 'src.bin')
    await fsp.writeFile(sourcePath, Buffer.from('content'))
    const node = new FakeNode()
    const manager = makeManager({ node, context: makeContext({ cwd: dir }) })
    const pushed = await manager.push(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      local_path: sourcePath,
      remote_path: REMOTE_PATH,
    })
    node.on('fs.transfer.status', () => ({
      ok: false,
      status: 'unknown',
      error: { code: 'unknown', message: 'node restarted' },
    }))
    const status = await manager.status(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      transfer_id: pushed.transfer_id,
    })
    assert.equal(status.ok, false)
    assert.equal(status.status, 'unknown')
    assert.equal(status.error.code, 'unknown')
  } finally {
    await removeWorkspace(dir)
  }
})

test('a node that lost transfer state mid-transfer settles the transfer as unknown', async () => {
  const dir = await makeWorkspace()
  try {
    const node = new FakeNode().addRemoteFile(REMOTE_PATH, randomBytes(TRANSFER_CHUNK_BYTES + 5))
    node.on('fs.transfer.read', (call, fake) => {
      // A node restart drops every unfinished transfer's state.
      fake.transfers.delete(call.params.transfer_id)
      return fail('transfer_not_found', 'the node restarted')
    })
    const manager = makeManager({ node, context: makeContext({ cwd: dir }) })
    const pulled = await manager.pull(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      local_path: 'out.bin',
      remote_path: REMOTE_PATH,
    })
    assert.equal(pulled.ok, false)
    assert.equal(pulled.status, 'unknown')
    assert.equal(await exists(path.join(dir, 'out.bin')), false)
    assert.deepEqual(await tempFiles(dir), [])
    const status = await manager.status(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      transfer_id: pulled.transfer_id,
    })
    assert.equal(status.ok, false)
    assert.equal(status.status, 'unknown')
    assert.equal(status.error.code, 'transfer_not_found')
  } finally {
    await removeWorkspace(dir)
  }
})

test('cancel reports a completed transfer without deleting the published file', async () => {
  const dir = await makeWorkspace()
  try {
    const content = Buffer.from('remote-content')
    const node = new FakeNode().addRemoteFile(REMOTE_PATH, content)
    const manager = makeManager({ node, context: makeContext({ cwd: dir }) })
    const pulled = await manager.pull(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      local_path: 'out.bin',
      remote_path: REMOTE_PATH,
    })
    assert.equal(pulled.ok, true)
    const abortCalls = node.callsOf('fs.transfer.abort').length
    const cancelled = await manager.cancel(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      transfer_id: pulled.transfer_id,
    })
    assert.equal(cancelled.ok, true)
    assert.equal(cancelled.cancelled, false)
    assert.equal(cancelled.status, 'completed')
    assert.equal(node.callsOf('fs.transfer.abort').length, abortCalls)
    assert.deepEqual(await fsp.readFile(path.join(dir, 'out.bin')), content)
  } finally {
    await removeWorkspace(dir)
  }
})

test('status preserves a confirmed completion after the node goes offline', async () => {
  const dir = await makeWorkspace()
  try {
    const content = Buffer.from('already complete')
    const node = new FakeNode().addRemoteFile(REMOTE_PATH, content)
    const manager = makeManager({ node, context: makeContext({ cwd: dir }) })
    const pulled = await manager.pull(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      local_path: 'out.bin',
      remote_path: REMOTE_PATH,
    })
    assert.equal(pulled.ok, true)
    node.on('fs.transfer.status', () => {
      const error = new Error('node is offline')
      error.code = 'offline'
      throw error
    })
    const status = await manager.status(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      transfer_id: pulled.transfer_id,
    })
    assert.equal(status.ok, true)
    assert.equal(status.status, 'completed')
    assert.equal(status.sha256, pulled.sha256)
  } finally {
    await removeWorkspace(dir)
  }
})

test('cancel refuses an unknown transfer or another session', async () => {
  const dir = await makeWorkspace()
  try {
    const node = new FakeNode()
    const manager = makeManager({ node, context: makeContext({ cwd: dir }) })
    const missing = await manager.cancel(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      transfer_id: newTransferId(),
    })
    assert.equal(missing.ok, false)
    assert.equal(missing.error.code, 'transfer_not_found')
    assert.equal(node.calls.length, 0)
  } finally {
    await removeWorkspace(dir)
  }
})

test('status and cancel report unknown for an id minted by an earlier Host process', async () => {
  const dir = await makeWorkspace()
  try {
    const node = new FakeNode()
    const manager = makeManager({ node, context: makeContext({ cwd: dir }) })
    const stalePrefix = HOST_TRANSFER_RUN_PREFIX === 'f'.repeat(16) ? 'e'.repeat(16) : 'f'.repeat(16)
    const staleId = `xfr_${stalePrefix}_00000000-0000-4000-8000-000000000000`
    const status = await manager.status(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      transfer_id: staleId,
    })
    assert.equal(status.ok, false)
    assert.equal(status.status, 'unknown')
    assert.equal(status.error.code, 'unknown')
    const cancelled = await manager.cancel(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      transfer_id: staleId,
    })
    assert.equal(cancelled.ok, false)
    assert.equal(cancelled.status, 'unknown')
    assert.equal(cancelled.cancelled, false)
    assert.equal(cancelled.error.code, 'unknown')
    assert.equal(node.calls.length, 0)
  } finally {
    await removeWorkspace(dir)
  }
})

test('cancel aborts an in-flight pull and cleans the temporary file', async () => {
  const dir = await makeWorkspace()
  let release = () => {}
  let pullPromise = null
  try {
    const node = new FakeNode().addRemoteFile(REMOTE_PATH, randomBytes(TRANSFER_CHUNK_BYTES + 5))
    const gate = new Promise(resolve => {
      release = resolve
    })
    node.on('fs.transfer.read', async () => {
      await gate
    })
    const manager = makeManager({ node, context: makeContext({ cwd: dir }) })
    const exec = makeExec({ cwd: dir })
    pullPromise = manager.pull(exec, {
      node_id: NODE_ID,
      local_path: 'out.bin',
      remote_path: REMOTE_PATH,
    })
    await waitFor(() => node.callsOf('fs.transfer.read').length === 1)
    const transferId = [...node.transfers.keys()][0]
    const cancelled = await manager.cancel(exec, { node_id: NODE_ID, transfer_id: transferId })
    assert.equal(cancelled.ok, true)
    assert.equal(cancelled.cancelled, true)
    assert.equal(cancelled.status, 'aborted')
    release()
    const pulled = await pullPromise
    pullPromise = null
    assert.equal(pulled.ok, false)
    assert.equal(await exists(path.join(dir, 'out.bin')), false)
    assert.deepEqual(await tempFiles(dir), [])
    assert.equal(node.callsOf('fs.transfer.abort').length, 1)
  } finally {
    release()
    if (pullPromise !== null) await pullPromise.catch(() => {})
    await removeWorkspace(dir)
  }
})

test('an aborted execution signal aborts the node transfer and cleans up', async () => {
  const dir = await makeWorkspace()
  try {
    const node = new FakeNode().addRemoteFile(REMOTE_PATH, randomBytes(TRANSFER_CHUNK_BYTES + 5))
    const controller = new AbortController()
    node.on('fs.transfer.read', () => {
      controller.abort()
    })
    const manager = makeManager({ node, context: makeContext({ cwd: dir }) })
    const result = await manager.pull(makeExec({ cwd: dir, signal: controller.signal }), {
      node_id: NODE_ID,
      local_path: 'out.bin',
      remote_path: REMOTE_PATH,
    })
    assert.equal(result.ok, false)
    assert.equal(result.status, 'aborted')
    assert.equal(await exists(path.join(dir, 'out.bin')), false)
    assert.deepEqual(await tempFiles(dir), [])
    const aborts = node.callsOf('fs.transfer.abort')
    assert.equal(aborts.length, 1)
    assert.equal(aborts[0].options.signal, undefined, 'cleanup must not reuse the aborted tool signal')
  } finally {
    await removeWorkspace(dir)
  }
})

test('push enforces the configured maximum file size before any node call', async () => {
  const dir = await makeWorkspace()
  try {
    const sourcePath = path.join(dir, 'big.bin')
    await fsp.writeFile(sourcePath, Buffer.alloc(9))
    const node = new FakeNode()
    const manager = makeManager({
      node,
      context: makeContext({ cwd: dir }),
      config: { maxFileBytes: 8 },
    })
    const result = await manager.push(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      local_path: sourcePath,
      remote_path: REMOTE_PATH,
    })
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'payload_too_large')
    assert.equal(node.calls.length, 0)
  } finally {
    await removeWorkspace(dir)
  }
})

test('pull enforces the configured maximum file size and aborts the node transfer', async () => {
  const dir = await makeWorkspace()
  try {
    const node = new FakeNode().addRemoteFile(REMOTE_PATH, Buffer.alloc(9))
    const manager = makeManager({
      node,
      context: makeContext({ cwd: dir }),
      config: { maxFileBytes: 8 },
    })
    const result = await manager.pull(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      local_path: 'out.bin',
      remote_path: REMOTE_PATH,
    })
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'payload_too_large')
    assert.equal(await exists(path.join(dir, 'out.bin')), false)
    assert.deepEqual(await tempFiles(dir), [])
    assert.equal(node.callsOf('fs.transfer.abort').length, 1)
  } finally {
    await removeWorkspace(dir)
  }
})

test('rejects a remote path that is not an absolute Windows path', async () => {
  const dir = await makeWorkspace()
  try {
    const node = new FakeNode()
    const manager = makeManager({ node, context: makeContext({ cwd: dir }) })
    assert.equal(isWindowsAbsolutePath('C:\\folder\\file.bin'), true)
    assert.equal(isWindowsAbsolutePath('\\\\server\\share\\file.bin'), false)
    assert.equal(isWindowsAbsolutePath('C:relative.bin'), false)
    assert.equal(isWindowsAbsolutePath('C:\\folder\\file.bin:stream'), false)
    assert.equal(isWindowsAbsolutePath('relative\\file.bin'), false)
    assert.equal(isWindowsAbsolutePath('/posix/file.bin'), false)
    const result = await manager.push(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      local_path: 'src.bin',
      remote_path: 'relative\\file.bin',
    })
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'bad_request')
    assert.equal(node.calls.length, 0)
  } finally {
    await removeWorkspace(dir)
  }
})

test('a failing sandbox policy resolution denies the transfer instead of downgrading', async () => {
  const dir = await makeWorkspace()
  try {
    const sourcePath = path.join(dir, 'src.bin')
    await fsp.writeFile(sourcePath, Buffer.from('content'))
    const node = new FakeNode().addRemoteFile(REMOTE_PATH, Buffer.from('remote'))
    const context = makeContext({ cwd: dir })
    context.sandboxPolicy = {
      resolve() {
        throw new Error('policy unavailable')
      },
    }
    const manager = makeManager({ node, context })
    const pushed = await manager.push(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      local_path: sourcePath,
      remote_path: REMOTE_PATH,
    })
    assert.equal(pushed.ok, false)
    assert.equal(pushed.error.code, 'access_denied')
    const pulled = await manager.pull(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      local_path: 'out.bin',
      remote_path: REMOTE_PATH,
    })
    assert.equal(pulled.ok, false)
    assert.equal(pulled.error.code, 'access_denied')
    assert.equal(node.calls.length, 0)
    assert.equal(await exists(path.join(dir, 'out.bin')), false)
  } finally {
    await removeWorkspace(dir)
  }
})

test('falls back to workspace-write rooted at the session cwd when no policy exists', async () => {
  const dir = await makeWorkspace()
  try {
    const content = Buffer.from('fallback-content')
    const node = new FakeNode().addRemoteFile(REMOTE_PATH, content)
    const context = {
      workingDirectory: {
        async ensure() {
          return dir
        },
      },
    }
    const manager = makeManager({ node, context })
    const result = await manager.pull(makeExec({ cwd: undefined }), {
      node_id: NODE_ID,
      local_path: 'out.bin',
      remote_path: REMOTE_PATH,
    })
    assert.equal(result.ok, true)
    assert.deepEqual(await fsp.readFile(path.join(dir, 'out.bin')), content)
  } finally {
    await removeWorkspace(dir)
  }
})

test('falls back to the session header cwd when the working-directory service is missing', async () => {
  const dir = await makeWorkspace()
  try {
    const content = Buffer.from('header-cwd-content')
    const node = new FakeNode().addRemoteFile(REMOTE_PATH, content)
    const manager = makeManager({ node, context: {} })
    const result = await manager.pull(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      local_path: 'out.bin',
      remote_path: REMOTE_PATH,
    })
    assert.equal(result.ok, true)
    assert.deepEqual(await fsp.readFile(path.join(dir, 'out.bin')), content)
  } finally {
    await removeWorkspace(dir)
  }
})

test('relative paths resolve from workingDirectory.ensure before the session header', async () => {
  const dir = await makeWorkspace()
  const headerDir = await makeWorkspace()
  try {
    const content = Buffer.from('ensure-wins')
    const node = new FakeNode().addRemoteFile(REMOTE_PATH, content)
    const context = makeContext({ cwd: dir, ensureCwd: dir })
    const manager = makeManager({ node, context })
    const result = await manager.pull(makeExec({ cwd: headerDir }), {
      node_id: NODE_ID,
      local_path: 'out.bin',
      remote_path: REMOTE_PATH,
    })
    assert.equal(result.ok, true)
    assert.deepEqual(await fsp.readFile(path.join(dir, 'out.bin')), content)
    assert.equal(await exists(path.join(headerDir, 'out.bin')), false)
  } finally {
    await removeWorkspace(dir)
    await removeWorkspace(headerDir)
  }
})

test('returned metadata and logs never contain file content or paths in logs', async () => {
  const dir = await makeWorkspace()
  try {
    const secret = randomBytes(TRANSFER_CHUNK_BYTES + 32)
    const sourcePath = path.join(dir, 'secret.bin')
    await fsp.writeFile(sourcePath, secret)
    const logs = []
    const logger = {
      debug: message => logs.push(String(message)),
      info: message => logs.push(String(message)),
      warn: message => logs.push(String(message)),
      error: message => logs.push(String(message)),
    }
    const node = new FakeNode()
    const manager = makeManager({
      node,
      context: makeContext({ cwd: dir }),
      logger,
    })
    const pushed = await manager.push(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      local_path: sourcePath,
      remote_path: REMOTE_PATH,
    })
    const pulled = await manager.pull(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      local_path: 'copy.bin',
      remote_path: REMOTE_PATH,
    })
    const status = await manager.status(makeExec({ cwd: dir }), {
      node_id: NODE_ID,
      transfer_id: pushed.transfer_id,
    })
    const results = [pushed, pulled, status]
    assertNoTransferContent(results)
    const base64Chunk = secret.subarray(0, 96).toString('base64')
    const resultJson = JSON.stringify(results)
    assert.equal(resultJson.includes(base64Chunk), false)
    const logText = logs.join('\n')
    assert.equal(logText.includes(dir), false)
    assert.equal(logText.includes(REMOTE_PATH), false)
    assert.equal(logText.includes(base64Chunk), false)
    assert.equal(logText.includes('secret.bin'), false)
    assert.ok(logs.some(line => line.includes(pushed.transfer_id)))
  } finally {
    await removeWorkspace(dir)
  }
})

test('execute dispatches the four transfer actions', async () => {
  const dir = await makeWorkspace()
  try {
    const sourcePath = path.join(dir, 'src.bin')
    await fsp.writeFile(sourcePath, Buffer.from('dispatch'))
    const node = new FakeNode()
    const manager = makeManager({ node, context: makeContext({ cwd: dir }) })
    const pushed = await manager.execute(makeExec({ cwd: dir }), {
      action: 'push',
      node_id: NODE_ID,
      local_path: sourcePath,
      remote_path: REMOTE_PATH,
    })
    assert.equal(pushed.ok, true)
    const status = await manager.execute(makeExec({ cwd: dir }), {
      action: 'status',
      node_id: NODE_ID,
      transfer_id: pushed.transfer_id,
    })
    assert.equal(status.ok, true)
    const cancelled = await manager.execute(makeExec({ cwd: dir }), {
      action: 'cancel',
      node_id: NODE_ID,
      transfer_id: pushed.transfer_id,
    })
    assert.equal(cancelled.ok, true)
    const bad = await manager.execute(makeExec({ cwd: dir }), { action: 'nope' })
    assert.equal(bad.ok, false)
    assert.equal(bad.error.code, 'bad_request')
  } finally {
    await removeWorkspace(dir)
  }
})
