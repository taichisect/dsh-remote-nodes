/**
 * Channel state-machine tests against a real lib/ws.js server on an ephemeral
 * local HTTP port: pairing and register authentication paths, request
 * multiplexing, reconnect probe replay (cached vs unknown), reconnect grace,
 * duplicate node ids, heartbeat death, going_offline, limits and disposal.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import { Registry } from '../lib/registry.js'
import { ChannelServer, HostBusyError, NodeOfflineError } from '../lib/channel.js'
import {
  RawWebSocketClient,
  TestNode,
  delay,
  errorResult,
  makeTempDir,
  okResult,
  silentLogger,
  waitFor,
} from './helpers/ws-client.mjs'

/** Start a Host with a real HTTP upgrade route in front of ChannelServer. */
async function startHost(overrides = {}) {
  const temp = await makeTempDir()
  const registry = new Registry({ stateFile: temp.stateFile, logger: silentLogger() })
  await registry.ready
  const channel = new ChannelServer({
    registry,
    logger: silentLogger(),
    config: {
      reconnectGraceMs: 250,
      helloTimeoutMs: 400,
      maxPendingPerSession: 8,
      maxPendingPerNode: 16,
      ...overrides,
    },
  })
  const server = http.createServer((_req, res) => {
    res.writeHead(426, { 'content-type': 'text/plain' })
    res.end('WebSocket upgrade required')
  })
  server.on('upgrade', (req, socket, head) => channel.handleUpgrade(req, socket, head))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = server.address().port
  return {
    temp,
    registry,
    channel,
    port,
    url: `ws://127.0.0.1:${port}/remote-nodes/channel`,
    async close() {
      channel.dispose()
      server.closeAllConnections?.()
      await new Promise(resolve => server.close(resolve))
      await registry.dispose()
      await temp.cleanup()
    },
  }
}

/** Pair a fresh test node and return its credentials. */
async function pairNode(host, { name = 'DESKTOP-01', nodeRunId = 'run_test_1' } = {}) {
  const pairing = host.registry.beginPairing({ ip: '127.0.0.1' })
  const node = await TestNode.connect(host.url)
  const helloOk = await node.helloPair({ pairingCode: pairing.pairing_code, nodeRunId, name })
  // Drain the initial host_state snapshot sent right after hello_ok.
  const initialHostState = await node.nextType('host_state')
  return {
    node,
    helloOk,
    initialHostState,
    nodeId: helloOk.node_id,
    token: helloOk.token,
    instanceId: helloOk.instance_id,
    pairing,
  }
}

test('pair mode issues a token, persists the node and sends host_state', async t => {
  const host = await startHost()
  t.after(() => host.close())
  const paired = await pairNode(host)

  assert.match(paired.nodeId, /^node_[0-9a-f]{16}$/)
  assert.ok(paired.token.length >= 40)
  assert.equal(paired.helloOk.instance_id, host.registry.instanceId)
  assert.equal(paired.helloOk.new_run, true)
  assert.equal(paired.helloOk.heartbeat_ms, 20000)
  assert.equal(paired.helloOk.v, 1)
  assert.equal(paired.helloOk.type, 'hello_ok')

  assert.equal(paired.initialHostState.pending_requests, 0)
  assert.deepEqual(paired.initialHostState.sessions, [])
  assert.equal(typeof paired.initialHostState.server_time_ms, 'number')

  assert.equal(host.channel.isOnline(paired.nodeId), true)
  assert.equal(host.channel.connectionCount, 1)
  assert.equal(host.registry.verifyToken(paired.nodeId, paired.token).ok, true)
  assert.equal(host.registry.getNode(paired.nodeId).name, 'DESKTOP-01')
  assert.equal(host.registry.listNodes().length, 1)
})

test('pair mode rejects invalid or already-used pairing codes', async t => {
  const host = await startHost()
  t.after(() => host.close())
  const pairing = host.registry.beginPairing({ ip: '127.0.0.1' })
  const node = await TestNode.connect(host.url)

  node.send({
    v: 1,
    type: 'hello',
    mode: 'pair',
    pairing_code: 'ZZZZ-ZZZZ',
    node_run_id: 'run_bad',
  })
  const helloError = await node.nextType('hello_error')
  assert.equal(helloError.code, 'bad_pairing')
  const closed = await node.closed
  assert.equal(closed.code, 1008)

  // Consume the real code, then try it again.
  const good = await TestNode.connect(host.url)
  const helloOk = await good.helloPair({ pairingCode: pairing.pairing_code, nodeRunId: 'run_good' })
  assert.equal(helloOk.type, 'hello_ok')
  const reused = await TestNode.connect(host.url)
  reused.send({
    v: 1,
    type: 'hello',
    mode: 'pair',
    pairing_code: pairing.pairing_code,
    node_run_id: 'run_reuse',
  })
  assert.equal((await reused.nextType('hello_error')).code, 'bad_pairing')
})

test('register mode accepts credentials, updates new_run and never echoes the token', async t => {
  const host = await startHost()
  t.after(() => host.close())
  const paired = await pairNode(host, { nodeRunId: 'run_first' })
  await paired.node.close()
  await waitFor(() => !host.channel.isOnline(paired.nodeId), { label: 'node offline' })

  const reconnect = await TestNode.connect(host.url)
  const helloOk = await reconnect.helloRegister({
    nodeId: paired.nodeId,
    token: paired.token,
    instanceId: paired.instanceId,
    nodeRunId: 'run_first',
  })
  assert.equal(helloOk.node_id, paired.nodeId)
  assert.equal('token' in helloOk, false, 'register hello_ok never carries the token')
  assert.equal(helloOk.new_run, false)

  const hostState = await reconnect.nextType('host_state')
  assert.equal(hostState.pending_requests, 0)

  // A different node_run_id means the pools were lost.
  await reconnect.close()
  await waitFor(() => !host.channel.isOnline(paired.nodeId), { label: 'node offline again' })
  const restarted = await TestNode.connect(host.url)
  const restartedHello = await restarted.helloRegister({
    nodeId: paired.nodeId,
    token: paired.token,
    instanceId: paired.instanceId,
    nodeRunId: 'run_second',
  })
  assert.equal(restartedHello.new_run, true)
})

test('register mode rejects unknown nodes, bad tokens, instance mismatches, deleted nodes and legacy revoked rows', async t => {
  const host = await startHost()
  t.after(() => host.close())
  const paired = await pairNode(host)
  await paired.node.close()

  async function attemptRegister(fields) {
    const client = await TestNode.connect(host.url)
    client.send({
      v: 1,
      type: 'hello',
      mode: 'register',
      node_run_id: 'run_attempt',
      app: 'DshRemoteNode/1.0.0',
      os: 'Windows 10.0.19045',
      name: 'DESKTOP-01',
      capabilities: ['shell'],
      ...fields,
    })
    const helloError = await client.nextType('hello_error')
    const closed = await client.closed
    return { code: helloError.code, closeCode: closed.code }
  }

  assert.equal((await attemptRegister({
    node_id: 'node_ffffffffffffffff',
    token: 'x',
    instance_id: paired.instanceId,
  })).code, 'unknown_node')

  assert.equal((await attemptRegister({
    node_id: paired.nodeId,
    token: 'not-the-token',
    instance_id: paired.instanceId,
  })).code, 'unauthorized')

  assert.equal((await attemptRegister({
    node_id: paired.nodeId,
    token: paired.token,
    instance_id: 'inst_ffffffffffffffff',
  })).code, 'instance_mismatch')

  await host.registry.deleteNode(paired.nodeId)
  assert.equal((await attemptRegister({
    node_id: paired.nodeId,
    token: paired.token,
    instance_id: paired.instanceId,
  })).code, 'unknown_node')

  // Rows archived by plugin 1.1.0 keep rejecting their old token until deleted.
  const legacy = await pairNode(host)
  await legacy.node.close()
  host.registry._state.nodes[legacy.nodeId].revoked = true
  assert.equal((await attemptRegister({
    node_id: legacy.nodeId,
    token: legacy.token,
    instance_id: legacy.instanceId,
  })).code, 'revoked')
  await host.registry.deleteNode(legacy.nodeId)
  assert.equal((await attemptRegister({
    node_id: legacy.nodeId,
    token: legacy.token,
    instance_id: legacy.instanceId,
  })).code, 'unknown_node')
})

test('the first frame must be hello and hello has a timeout', async t => {
  const host = await startHost({ helloTimeoutMs: 300 })
  t.after(() => host.close())

  const early = await TestNode.connect(host.url)
  early.send({ v: 1, type: 'ping', nonce: '1' })
  assert.equal((await early.nextType('hello_error')).code, 'bad_hello')
  assert.equal((await early.closed).code, 1008)

  const silent = await TestNode.connect(host.url)
  const error = await silent.nextType('hello_error', 2000)
  assert.equal(error.code, 'bad_protocol')
  assert.equal((await silent.closed).code, 1008)
})

test('a second hello after authentication closes the connection', async t => {
  const host = await startHost()
  t.after(() => host.close())
  const paired = await pairNode(host)
  paired.node.send({ v: 1, type: 'hello', mode: 'register' })
  assert.equal((await paired.node.closed).code, 1008)
})

test('multiplexes concurrent requests and returns node errors as values', async t => {
  const host = await startHost()
  t.after(() => host.close())
  const paired = await pairNode(host)
  const seen = []
  paired.node.requestHandler = request => {
    seen.push(request)
    if (request.op === 'shell.fail') return errorResult(request.request_id, 'shell_not_found', 'no shell')
    return okResult(request.request_id, { op: request.op, params: request.params })
  }

  const [first, second] = await Promise.all([
    host.channel.request(paired.nodeId, 'sess_1', 'shell.exec', { command: 'dir' }),
    host.channel.request(paired.nodeId, 'sess_1', 'fs.read', { path: 'C:\\a.txt' }),
  ])
  assert.equal(first.ok, true)
  assert.equal(first.result.op, 'shell.exec')
  assert.deepEqual(first.result.params, { command: 'dir' })
  assert.equal(second.ok, true)
  assert.equal(second.result.op, 'fs.read')

  const envelope = seen[0]
  assert.equal(envelope.v, 1)
  assert.equal(envelope.type, 'request')
  assert.match(envelope.request_id, /^req_/)
  assert.equal(envelope.dsh_session_id, 'sess_1')
  assert.equal(envelope.deadline_ms, 120000)

  const failure = await host.channel.request(paired.nodeId, 'sess_1', 'shell.fail', {})
  assert.deepEqual(failure, { ok: false, error: { code: 'shell_not_found', message: 'no shell' } })

  // Requests to an unknown/offline node never leave the host.
  await assert.rejects(
    host.channel.request('node_ffffffffffffffff', 'sess_1', 'shell.list', {}),
    error => error instanceof NodeOfflineError && error.code === 'offline',
  )
})

test('reconnect probing replays cached results and settles evicted ones as unknown', async t => {
  const host = await startHost({ reconnectGraceMs: 3000 })
  t.after(() => host.close())
  const paired = await pairNode(host, { nodeRunId: 'run_probe' })

  let capturedRequest = null
  paired.node.requestHandler = request => new Promise(resolve => {
    capturedRequest = { request, resolve }
  })
  const pending = host.channel.request(paired.nodeId, 'sess_1', 'shell.exec', { command: 'ping' })
  await waitFor(() => capturedRequest !== null, { label: 'request delivered' })
  assert.equal(capturedRequest.request.op, 'shell.exec')

  await paired.node.close()
  await waitFor(() => !host.channel.isOnline(paired.nodeId), { label: 'node offline' })

  const reconnect = await TestNode.connect(host.url)
  await reconnect.helloRegister({
    nodeId: paired.nodeId,
    token: paired.token,
    instanceId: paired.instanceId,
    nodeRunId: 'run_probe',
  })
  const probe = await reconnect.nextType('probe')
  assert.deepEqual(probe.request_ids, [capturedRequest.request.request_id])
  reconnect.send({
    v: 1,
    type: 'probe_result',
    results: [okResult(capturedRequest.request.request_id, { status: 'completed', output: 'pong' })],
    unknown: [],
  })
  const outcome = await pending
  assert.equal(outcome.ok, true)
  assert.equal(outcome.result.status, 'completed')

  // Unknown branch: node restarted and no longer holds the result.
  let secondRequest = null
  reconnect.requestHandler = request => new Promise(resolve => {
    secondRequest = { request, resolve }
  })
  const pendingUnknown = host.channel.request(paired.nodeId, 'sess_1', 'shell.exec', { command: 'dir' })
  await waitFor(() => secondRequest !== null, { label: 'second request delivered' })

  await reconnect.close()
  await waitFor(() => !host.channel.isOnline(paired.nodeId), { label: 'second node offline' })
  const reconnectAgain = await TestNode.connect(host.url)
  await reconnectAgain.helloRegister({
    nodeId: paired.nodeId,
    token: paired.token,
    instanceId: paired.instanceId,
    nodeRunId: 'run_probe_restarted',
  })
  const probeAgain = await reconnectAgain.nextType('probe')
  assert.deepEqual(probeAgain.request_ids, [secondRequest.request.request_id])
  reconnectAgain.send({
    v: 1,
    type: 'probe_result',
    results: [],
    unknown: [secondRequest.request.request_id],
  })
  const unknownOutcome = await pendingUnknown
  assert.equal(unknownOutcome.ok, false)
  assert.equal(unknownOutcome.status, 'unknown')
  assert.equal(unknownOutcome.error.code, 'unknown')
})

test('a reconnect probe may arrive in several bounded probe_result frames', async t => {
  const host = await startHost({ reconnectGraceMs: 3000 })
  t.after(() => host.close())
  const paired = await pairNode(host, { nodeRunId: 'run_probe_batches' })
  const held = []
  paired.node.requestHandler = request => new Promise(resolve => held.push({ request, resolve }))
  const first = host.channel.request(paired.nodeId, 'sess_1', 'shell.exec', { command: 'one' })
  const second = host.channel.request(paired.nodeId, 'sess_1', 'shell.exec', { command: 'two' })
  await waitFor(() => held.length === 2, { label: 'two requests delivered' })
  const firstId = held[0].request.request_id
  const secondId = held[1].request.request_id

  await paired.node.close()
  await waitFor(() => !host.channel.isOnline(paired.nodeId), { label: 'node offline' })
  const reconnect = await TestNode.connect(host.url)
  t.after(() => reconnect.close())
  await reconnect.helloRegister({
    nodeId: paired.nodeId,
    token: paired.token,
    instanceId: paired.instanceId,
    nodeRunId: 'run_probe_batches',
  })
  const probe = await reconnect.nextType('probe')
  assert.deepEqual(new Set(probe.request_ids), new Set([firstId, secondId]))

  // A node budget-splits one probe into multiple frames. The host settles each
  // id independently and accepts unknown in a later frame.
  reconnect.send({
    v: 1,
    type: 'probe_result',
    results: [okResult(firstId, { status: 'completed', output: 'one' })],
    unknown: [],
  })
  reconnect.send({ v: 1, type: 'probe_result', results: [], unknown: [secondId] })

  const firstOutcome = await first
  assert.equal(firstOutcome.ok, true)
  assert.equal(firstOutcome.result.output, 'one')
  const secondOutcome = await second
  assert.equal(secondOutcome.ok, false)
  assert.equal(secondOutcome.status, 'unknown')
  assert.equal(host.channel.isOnline(paired.nodeId), true)
})

test('pending requests fail with connection_lost after the reconnect grace expires', async t => {
  const host = await startHost({ reconnectGraceMs: 120 })
  t.after(() => host.close())
  const paired = await pairNode(host)
  let delivered = null
  paired.node.requestHandler = request => new Promise(resolve => {
    delivered = { request, resolve }
  })
  const pending = host.channel.request(paired.nodeId, 'sess_1', 'fs.stat', { path: 'C:\\x' })
  await waitFor(() => delivered !== null, { label: 'request delivered' })
  const startedAt = Date.now()
  await paired.node.close()
  const outcome = await pending
  assert.equal(outcome.ok, false)
  assert.equal(outcome.status, 'unknown')
  assert.equal(outcome.error.code, 'connection_lost')
  assert.ok(Date.now() - startedAt >= 100, 'grace period was actually awaited')
})

test('a new connection for the same node id replaces the previous one', async t => {
  const host = await startHost()
  t.after(() => host.close())
  const paired = await pairNode(host)
  const firstNode = paired.node

  const replacement = await TestNode.connect(host.url)
  const helloOk = await replacement.helloRegister({
    nodeId: paired.nodeId,
    token: paired.token,
    instanceId: paired.instanceId,
    nodeRunId: 'run_test_1',
  })
  assert.equal(helloOk.type, 'hello_ok')
  const closed = await firstNode.closed
  assert.equal(closed.code, 4001)
  assert.equal(host.channel.isOnline(paired.nodeId), true)
})

test('going_offline notify settles pending work as unknown and closes cleanly', async t => {
  const host = await startHost()
  t.after(() => host.close())
  const paired = await pairNode(host)
  let delivered = null
  paired.node.requestHandler = request => new Promise(resolve => {
    delivered = { request, resolve }
  })
  const pending = host.channel.request(paired.nodeId, 'sess_1', 'desktop.screenshot', {})
  await waitFor(() => delivered !== null, { label: 'request delivered' })

  paired.node.send({
    v: 1,
    type: 'notify',
    kind: 'going_offline',
    state: 'offline',
    queued: 0,
    running: 0,
    desktop_busy: false,
  })
  const outcome = await pending
  assert.equal(outcome.ok, false)
  assert.equal(outcome.status, 'unknown')
  assert.equal(outcome.error.code, 'unknown')
  const closed = await paired.node.closed
  assert.equal(closed.code, 1000)
  await waitFor(() => !host.channel.isOnline(paired.nodeId), { label: 'node offline' })
})

test('notify updates live status fields exposed by statusOf', async t => {
  const host = await startHost()
  t.after(() => host.close())
  const paired = await pairNode(host)
  paired.node.send({
    v: 1,
    type: 'notify',
    kind: 'state_changed',
    state: 'connected',
    queued: 3,
    running: 2,
    desktop_busy: true,
    browser: { bridge_port: 47831, extension_connected: true },
  })
  await waitFor(async () => host.channel.statusOf(paired.nodeId).running === 2, { label: 'notify applied' })
  const status = host.channel.statusOf(paired.nodeId)
  assert.equal(status.online, true)
  assert.equal(status.queued, 3)
  assert.equal(status.desktop_busy, true)
  assert.equal(status.browser.extension_connected, true)
  assert.equal(status.node_run_id, 'run_test_1')
  assert.equal(status.state, 'connected')
  assert.equal(status.pending_requests, 0)
})

test('per-session and per-node pending limits reject with busy errors', async t => {
  const host = await startHost({ maxPendingPerSession: 2, maxPendingPerNode: 3 })
  t.after(() => host.close())
  const paired = await pairNode(host)
  const held = []
  paired.node.requestHandler = request => new Promise(resolve => held.push({ request, resolve }))

  const first = host.channel.request(paired.nodeId, 'sess_1', 'shell.exec', { command: '1' })
  const second = host.channel.request(paired.nodeId, 'sess_1', 'shell.exec', { command: '2' })
  await waitFor(() => held.length === 2, { label: 'two pending requests' })
  await assert.rejects(
    host.channel.request(paired.nodeId, 'sess_1', 'shell.exec', { command: '3' }),
    error => error instanceof HostBusyError && error.code === 'busy',
  )

  // Another session can still use the node until the node-wide limit is hit.
  const third = host.channel.request(paired.nodeId, 'sess_2', 'shell.exec', { command: '4' })
  await waitFor(() => held.length === 3, { label: 'three pending requests' })
  await assert.rejects(
    host.channel.request(paired.nodeId, 'sess_2', 'shell.exec', { command: '5' }),
    error => error instanceof HostBusyError && error.code === 'busy',
  )

  for (const item of held) item.resolve(okResult(item.request.request_id, { status: 'completed' }))
  const outcomes = await Promise.all([first, second, third])
  assert.equal(outcomes.every(outcome => outcome.ok === true), true)
})

test('aborting a request settles it and leaves the channel usable', async t => {
  const host = await startHost()
  t.after(() => host.close())
  const paired = await pairNode(host)
  paired.node.requestHandler = request => okResult(request.request_id, { status: 'completed' })
  const controller = new AbortController()
  const pending = host.channel.request(paired.nodeId, 'sess_1', 'shell.exec', { command: 'slow' }, { signal: controller.signal })
  controller.abort()
  await assert.rejects(pending, error => error.code === 'aborted')

  const next = await host.channel.request(paired.nodeId, 'sess_1', 'shell.list', {})
  assert.equal(next.ok, true)
})

test('heartbeat closes a connection that stops answering pings', async t => {
  const host = await startHost({ heartbeatMs: 40, deadAfterMs: 120 })
  t.after(() => host.close())
  const paired = await pairNode(host)
  paired.node.autoReply = false
  const closed = await paired.node.closed
  assert.equal(closed.code, 1008)
  await waitFor(() => !host.channel.isOnline(paired.nodeId), { label: 'node offline' })
})

test('a >1 MiB inbound frame closes the channel connection with 1009', async t => {
  const host = await startHost()
  t.after(() => host.close())
  const client = await RawWebSocketClient.connect({ port: host.port, path: '/remote-nodes/channel' })
  assert.equal(client.handshake.statusCode, 101)
  client.sendFrame(0x1, Buffer.alloc(1024 * 1024 + 2, 0x61))
  const closeFrame = await client.nextFrame(10000)
  assert.equal(closeFrame.opcode, 0x8)
  assert.equal(closeFrame.payload.readUInt16BE(0), 1009)
  client.destroy()
})

test('dispose settles pending requests with host_reloading and closes sockets', async t => {
  const host = await startHost()
  t.after(() => host.close())
  const paired = await pairNode(host)
  let delivered = null
  paired.node.requestHandler = request => new Promise(resolve => {
    delivered = { request, resolve }
  })
  const pending = host.channel.request(paired.nodeId, 'sess_1', 'shell.exec', { command: 'x' })
  await waitFor(() => delivered !== null, { label: 'request delivered' })
  const result = host.channel.dispose()
  assert.equal(result.pending, 1)
  await assert.rejects(pending, error => error.code === 'host_reloading')
  await assert.rejects(
    host.channel.request(paired.nodeId, 'sess_1', 'shell.list', {}),
    error => error.code === 'host_reloading',
  )
  const closed = await paired.node.closed
  assert.equal(closed.code, 1001)
})

test('kick settles pending requests and notifies the node before closing', async t => {
  const host = await startHost()
  t.after(() => host.close())
  const paired = await pairNode(host)
  let delivered = null
  paired.node.requestHandler = request => new Promise(resolve => {
    delivered = { request, resolve }
  })
  const pending = host.channel.request(paired.nodeId, 'sess_1', 'shell.exec', { command: 'x' })
  await waitFor(() => delivered !== null, { label: 'request delivered' })

  assert.equal(host.channel.kick(paired.nodeId, 'pairing_revoked'), true)
  const outcome = await pending
  assert.equal(outcome.ok, false)
  assert.equal(outcome.status, 'unknown')
  const notify = await paired.node.nextType('notify')
  assert.equal(notify.kind, 'pairing_revoked')
  assert.equal((await paired.node.closed).code, 1008)
  assert.equal(host.channel.isOnline(paired.nodeId), false)
})

test('dropNode settles pending requests as pairing_deleted and closes the live connection', async t => {
  const host = await startHost()
  t.after(() => host.close())
  const paired = await pairNode(host)
  let delivered = null
  paired.node.requestHandler = request => new Promise(resolve => {
    delivered = { request, resolve }
  })
  const pending = host.channel.request(paired.nodeId, 'sess_1', 'shell.exec', { command: 'x' })
  await waitFor(() => delivered !== null, { label: 'request delivered' })

  assert.equal(host.channel.dropNode(paired.nodeId), true)
  const outcome = await pending
  assert.equal(outcome.ok, false)
  assert.equal(outcome.status, 'unknown')
  assert.equal(outcome.error.code, 'pairing_deleted')
  const notify = await paired.node.nextType('notify')
  assert.equal(notify.kind, 'pairing_revoked')
  assert.equal((await paired.node.closed).code, 1008)
  assert.equal(host.channel.isOnline(paired.nodeId), false)

  // Dropping an already disconnected pairing is a no-op, not an error.
  assert.equal(host.channel.dropNode(paired.nodeId), false)
  await host.registry.deleteNode(paired.nodeId)
})

test('host_state reflects pending requests and their sessions', async t => {
  const host = await startHost()
  t.after(() => host.close())
  const paired = await pairNode(host)
  let delivered = null
  paired.node.requestHandler = request => new Promise(resolve => {
    delivered = { request, resolve }
  })
  const pending = host.channel.request(paired.nodeId, 'sess_alice', 'shell.exec', { command: 'x' })
  await waitFor(() => delivered !== null, { label: 'request delivered' })
  const hostState = await paired.node.nextType('host_state')
  assert.equal(hostState.pending_requests, 1)
  assert.deepEqual(hostState.sessions, ['sess_alice'])
  delivered.resolve(okResult(delivered.request.request_id, { status: 'completed' }))
  await pending
  const idleState = await paired.node.nextType('host_state')
  assert.equal(idleState.pending_requests, 0)
  assert.deepEqual(idleState.sessions, [])
})

test('unknown message types are ignored and late results are dropped', async t => {
  const host = await startHost()
  t.after(() => host.close())
  const paired = await pairNode(host)
  paired.node.requestHandler = request => okResult(request.request_id, { status: 'completed' })
  paired.node.send({ v: 1, type: 'future_message', payload: { any: 'thing' } })
  const outcome = await host.channel.request(paired.nodeId, 'sess_1', 'shell.list', {})
  assert.equal(outcome.ok, true)
  // A late/unknown result must not crash the connection.
  paired.node.send({ v: 1, type: 'result', request_id: 'req_late', ok: true, result: {} })
  await delay(20)
  assert.equal(host.channel.isOnline(paired.nodeId), true)
})
