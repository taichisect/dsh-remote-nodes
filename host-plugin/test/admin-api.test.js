/**
 * Owner console API tests: admission (owner-only, method, JSON, same-origin),
 * request/response contract for state, pairing, rename and delete, and the
 * console state snapshot built from the real registry.
 *
 * Nothing here touches the network: handlers are called with request streams
 * and response recorders, which is exactly what the Web server passes them.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { apply } from '../index.js'
import {
  createAdminApi,
  STATE_PATH,
  PAIR_BEGIN_PATH,
  RENAME_PATH,
  DELETE_PATH,
} from '../lib/admin-api.js'
import { RemoteNodesController, ControllerError } from '../lib/controller.js'
import { Registry } from '../lib/registry.js'
import { createFakeContext, makeTempDir, silentLogger } from './helpers/ws-client.mjs'
import { TERMINAL_ASSET_PREFIX } from '../lib/terminal-assets.js'
import { TERMINAL_PATH } from '../lib/terminal-bridge.js'

const OWNER = { principal: { kind: 'owner' } }
const GUEST = { principal: { kind: 'guest' } }
const PAIRING = {
  instance_id: 'inst_test',
  pairing_code: 'ABCD-EFGH',
  channel_path: '/remote-nodes/channel',
  expires_at_ms: 1_700_000_600_000,
  ttl_ms: 600_000,
}

/** Response recorder standing in for a ServerResponse. */
function makeRes() {
  const record = { statusCode: 200, headers: {}, body: '' }
  return {
    record,
    statusCode: 200,
    setHeader(name, value) {
      record.headers[name.toLowerCase()] = value
    },
    end(chunk) {
      record.statusCode = this.statusCode
      record.body = chunk === undefined ? '' : String(chunk)
    },
  }
}

/** Request stream standing in for an IncomingMessage. */
function makeReq({ method = 'GET', headers = {}, body = null } = {}) {
  const req = Readable.from(body === null ? [] : [Buffer.from(body, 'utf8')])
  req.method = method
  req.headers = { host: 'dsh.example:9090', 'sec-fetch-site': 'same-origin', ...headers }
  req.url = '/'
  return req
}

/** Call one handler and return the recorded response. */
async function call(handler, { peer = OWNER, ...request } = {}) {
  const res = makeRes()
  await handler(makeReq(request), res, peer)
  return res.record
}

/** Controller stand-in with the operations the console API uses. */
function createFakeController(overrides = {}) {
  return {
    async adminState() {
      return {
        instance_id: 'inst_test',
        channel_path: '/remote-nodes/channel',
        channel: { online: 1, pending_requests: 0 },
        nodes: [{ node_id: 'node_1', name: 'DESKTOP-01', online: true, revoked: false }],
        pairings: [{ code: 'ABCD-EFGH', created_at_ms: 1, expires_at_ms: 2 }],
        now_ms: 1_700_000_000_000,
      }
    },
    async pairBegin() {
      return PAIRING
    },
    async rename(nodeId, name) {
      if (nodeId === 'node_missing') throw new ControllerError('unknown_node', 'unknown node "node_missing"')
      if (!name.trim()) throw new ControllerError('bad_request', 'node name must be 1-128 characters')
      return { node_id: nodeId, name }
    },
    async deleteNode(nodeId) {
      if (nodeId === 'node_missing') throw new ControllerError('unknown_node', 'unknown node "node_missing"')
      return { node_id: nodeId, name: 'DESKTOP-01', deleted: true, was_online: true }
    },
    ...overrides,
  }
}

/** Build the API under test with a fake controller and a silent logger. */
function makeApi(controller = createFakeController()) {
  return createAdminApi({ controller, logger: silentLogger() })
}

test('state: returns the owner console snapshot with no-store and JSON headers', async () => {
  const api = makeApi()
  const response = await call(api.state)
  assert.equal(response.statusCode, 200)
  assert.equal(response.headers['content-type'], 'application/json; charset=utf-8')
  assert.equal(response.headers['cache-control'], 'no-store')
  const body = JSON.parse(response.body)
  assert.equal(body.instance_id, 'inst_test')
  assert.equal(body.nodes[0].node_id, 'node_1')
  assert.equal(body.pairings[0].code, 'ABCD-EFGH')
  assert.equal(body.now_ms, 1_700_000_000_000)
})

test('state: non-owner Peers are refused', async () => {
  const response = await call(makeApi().state, { peer: GUEST })
  assert.equal(response.statusCode, 403)
  assert.equal(JSON.parse(response.body).code, 'forbidden')
})

test('state: a missing Peer is refused', async () => {
  const response = await call(makeApi().state, { peer: null })
  assert.equal(response.statusCode, 403)
})

test('state: wrong method yields 405 with Allow', async () => {
  const response = await call(makeApi().state, { method: 'POST' })
  assert.equal(response.statusCode, 405)
  assert.equal(response.headers.allow, 'GET')
})

test('pair-begin: issues a code for an owner POST', async () => {
  const response = await call(makeApi().pairBegin, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
  assert.equal(response.statusCode, 200)
  const body = JSON.parse(response.body)
  assert.equal(body.pairing_code, 'ABCD-EFGH')
  assert.equal(body.channel_path, '/remote-nodes/channel')
  assert.equal(body.ttl_ms, 600_000)
})

test('pair-begin: an empty body is accepted', async () => {
  const response = await call(makeApi().pairBegin, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': '0' },
  })
  assert.equal(response.statusCode, 200)
})

test('pair-begin: GET is refused', async () => {
  const response = await call(makeApi().pairBegin)
  assert.equal(response.statusCode, 405)
  assert.equal(response.headers.allow, 'POST')
})

test('mutations: a non-JSON content type is refused', async () => {
  const response = await call(makeApi().pairBegin, {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: 'hello',
  })
  assert.equal(response.statusCode, 415)
})

test('mutations: cross-origin and cross-site requests are refused', async () => {
  const crossOrigin = await call(makeApi().pairBegin, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
    body: '{}',
  })
  assert.equal(crossOrigin.statusCode, 403)
  const crossSite = await call(makeApi().pairBegin, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' },
    body: '{}',
  })
  assert.equal(crossSite.statusCode, 403)
})

test('mutations: an unparsable body is refused', async () => {
  const response = await call(makeApi().pairBegin, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{not json',
  })
  assert.equal(response.statusCode, 400)
})

test('mutations: an oversized body is refused with 413', async () => {
  const response = await call(makeApi().pairBegin, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ filler: 'x'.repeat(17 * 1024) }),
  })
  assert.equal(response.statusCode, 413)
})

test('rename: changes the name and rejects a missing name', async () => {
  const api = makeApi()
  const ok = await call(api.rename, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ node_id: 'node_1', name: '工作电脑' }),
  })
  assert.equal(ok.statusCode, 200)
  assert.deepEqual(JSON.parse(ok.body), { node_id: 'node_1', name: '工作电脑' })

  const missingName = await call(api.rename, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ node_id: 'node_1' }),
  })
  assert.equal(missingName.statusCode, 400)
  assert.equal(JSON.parse(missingName.body).code, 'bad-request')
})

test('rename: an unknown node becomes 404 with the controller code', async () => {
  const response = await call(makeApi().rename, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ node_id: 'node_missing', name: 'x' }),
  })
  assert.equal(response.statusCode, 404)
  assert.equal(JSON.parse(response.body).code, 'unknown_node')
})

test('delete: reports the removal and requires a node id', async () => {
  const api = makeApi()
  const ok = await call(api.deleteNode, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ node_id: 'node_1' }),
  })
  assert.equal(ok.statusCode, 200)
  assert.deepEqual(JSON.parse(ok.body), {
    node_id: 'node_1',
    name: 'DESKTOP-01',
    deleted: true,
    was_online: true,
  })
  const missingId = await call(api.deleteNode, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
  assert.equal(missingId.statusCode, 400)
})

test('delete: an unknown node becomes 404 with the controller code', async () => {
  const response = await call(makeApi().deleteNode, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ node_id: 'node_missing' }),
  })
  assert.equal(response.statusCode, 404)
  assert.equal(JSON.parse(response.body).code, 'unknown_node')
})

test('delete: a non-owner Peer is refused', async () => {
  const response = await call(makeApi().deleteNode, {
    peer: GUEST,
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ node_id: 'node_1' }),
  })
  assert.equal(response.statusCode, 403)
})

test('controller.adminState: pairing codes are listed but never leak into listNodes', async () => {
  const temp = await makeTempDir()
  const clock = { now: 1_700_000_000_000 }
  const registry = new Registry({ stateFile: temp.stateFile, logger: silentLogger(), now: () => clock.now })
  try {
    await registry.ready
    const pairing = registry.beginPairing()
    const controller = new RemoteNodesController({
      registry,
      channel: {
        statusOf: () => ({ online: false, pending_requests: 0, state: 'offline' }),
        channelStats: () => ({ online: 0, pending_requests: 0 }),
      },
      logger: silentLogger(),
    })
    const state = await controller.adminState()
    assert.equal(state.instance_id, registry.instanceId)
    assert.equal(state.pairings.length, 1)
    assert.equal(state.pairings[0].code, pairing.pairing_code)
    assert.equal(state.pairings[0].expires_at_ms, pairing.expires_at_ms)
    assert.equal(state.now_ms, clock.now)

    const toolFacing = JSON.stringify(await controller.listNodes())
    assert.equal(toolFacing.includes(pairing.pairing_code), false)
    assert.equal(toolFacing.includes('pairings'), false)
  } finally {
    await registry.dispose()
    await temp.cleanup()
  }
})

test('controller.adminState: expired pairing codes are omitted', async () => {
  const temp = await makeTempDir()
  const clock = { now: 1_700_000_000_000 }
  const registry = new Registry({ stateFile: temp.stateFile, logger: silentLogger(), now: () => clock.now })
  try {
    await registry.ready
    registry.beginPairing()
    clock.now += 601_000
    const controller = new RemoteNodesController({
      registry,
      channel: {
        statusOf: () => ({ online: false, pending_requests: 0, state: 'offline' }),
        channelStats: () => ({ online: 0, pending_requests: 0 }),
      },
      logger: silentLogger(),
    })
    const state = await controller.adminState()
    assert.deepEqual(state.pairings, [])
  } finally {
    await registry.dispose()
    await temp.cleanup()
  }
})

test('activation: the console routes are registered owner-only beside the channel', async () => {
  const temp = await makeTempDir()
  const fake = createFakeContext()
  try {
    apply(fake.ctx, { stateFile: temp.stateFile })
    assert.deepEqual([...fake.routes.keys()].sort(), [
      STATE_PATH,
      PAIR_BEGIN_PATH,
      RENAME_PATH,
      DELETE_PATH,
      `${TERMINAL_ASSET_PREFIX}/xterm.js`,
      `${TERMINAL_ASSET_PREFIX}/xterm.css`,
      `${TERMINAL_ASSET_PREFIX}/addon-fit.js`,
    ].sort())
    for (const route of fake.routes.values()) {
      assert.equal(route.kind, 'exact')
      assert.equal(route.auth, 'required')
      assert.equal(typeof route.handler, 'function')
    }
    assert.equal(fake.upgrades.has('/remote-nodes/channel'), true)
    assert.equal(fake.upgrades.has(TERMINAL_PATH), true)
  } finally {
    await fake.disposeAll()
    await temp.cleanup()
  }
})
