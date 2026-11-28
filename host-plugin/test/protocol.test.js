/**
 * Protocol module tests: envelope parsing, hello validation for both modes,
 * result/probe/notify validation, error normalization, pairing-code helpers and
 * message builders.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as P from '../lib/protocol.js'

const VALID_RUN_ID = 'run_0123456789abcdef'

function registerHello(overrides = {}) {
  return {
    v: 1,
    type: 'hello',
    mode: 'register',
    node_id: 'node_0123456789abcdef',
    token: 'a'.repeat(43),
    instance_id: 'inst_0123456789abcdef',
    node_run_id: VALID_RUN_ID,
    app: 'DshRemoteNode/1.0.0',
    os: 'Windows 10.0.19045',
    name: 'DESKTOP-01',
    capabilities: ['shell', 'fs', 'browser', 'desktop'],
    browser: { bridge_port: 47831, extension_connected: true },
    elevated: true,
    state: 'connected',
    queued: 0,
    running: 0,
    desktop_busy: false,
    ...overrides,
  }
}

function pairHello(overrides = {}) {
  const message = registerHello()
  delete message.node_id
  delete message.token
  delete message.instance_id
  message.mode = 'pair'
  message.pairing_code = 'ABCD-EFGH'
  return { ...message, ...overrides }
}

test('parseEnvelope accepts v1 objects and rejects malformed frames', () => {
  const ok = P.parseEnvelope('{"v":1,"type":"hello"}')
  assert.equal(ok.ok, true)
  assert.equal(ok.message.type, 'hello')

  const unknownType = P.parseEnvelope('{"v":1,"type":"future_message","x":1}')
  assert.equal(unknownType.ok, true, 'unknown types stay forward compatible')

  assert.equal(P.parseEnvelope('not json').ok, false)
  assert.equal(P.parseEnvelope('not json').fatal, true)
  assert.equal(P.parseEnvelope('[]').ok, false)
  assert.equal(P.parseEnvelope('{"v":2,"type":"hello"}').code, 'bad_protocol')
  assert.equal(P.parseEnvelope('{"v":1}').code, 'bad_protocol')
  assert.equal(P.parseEnvelope('{"type":"hello"}').code, 'bad_protocol')
  assert.equal(P.parseEnvelope('{"v":1,"type":""}').ok, false)
})

test('validateHello accepts and normalizes register and pair hellos', () => {
  const register = P.validateHello(registerHello())
  assert.equal(register.ok, true)
  assert.equal(register.hello.mode, 'register')
  assert.equal(register.hello.nodeId, 'node_0123456789abcdef')
  assert.equal(register.hello.instanceId, 'inst_0123456789abcdef')
  assert.deepEqual(register.hello.capabilities, ['shell', 'fs', 'browser', 'desktop'])
  assert.deepEqual(register.hello.browser, { bridge_port: 47831, extension_connected: true })
  assert.equal(register.hello.elevated, true)
  assert.deepEqual(register.hello.terminal, null)
  assert.deepEqual(register.hello.terminals, [])
  assert.deepEqual(register.hello.features, [])

  const withTerminal = P.validateHello(registerHello({
    terminal: { type: 'PowerShell', version: '5.1.19041.7802', label: 'Windows PowerShell 5.1' },
    terminals: [{ type: 'cmd' }, { type: 'powershell' }],
    features: ['Terminal.Profiles.V1', 'terminal.profiles.v1'],
  }))
  assert.equal(withTerminal.ok, true)
  assert.equal(withTerminal.hello.terminal.type, 'powershell')
  assert.equal(withTerminal.hello.terminal.version, '5.1.19041.7802')
  assert.deepEqual(withTerminal.hello.terminals.map(entry => entry.type), ['cmd', 'powershell'])
  assert.deepEqual(withTerminal.hello.features, ['terminal.profiles.v1'])

  const pair = P.validateHello(pairHello({ pairing_code: 'abcd efgh' }))
  assert.equal(pair.ok, true)
  assert.equal(pair.hello.pairingCode, 'ABCD-EFGH')
  assert.equal(pair.hello.mode, 'pair')

  // Permissive defaults for optional metadata.
  const minimal = P.validateHello({
    v: 1,
    type: 'hello',
    mode: 'register',
    node_id: 'node_0123456789abcdef',
    token: 'x',
    node_run_id: 'run_1',
  })
  assert.equal(minimal.ok, true)
  assert.equal(minimal.hello.name, 'Windows node')
  assert.equal(minimal.hello.instanceId, null)
})

test('validateHello reports stable error codes', () => {
  assert.equal(P.validateHello(registerHello({ node_run_id: undefined })).code, 'bad_hello')
  assert.equal(P.validateHello(registerHello({ node_run_id: 'nope' })).code, 'bad_hello')
  assert.equal(P.validateHello(registerHello({ mode: 'other' })).code, 'bad_hello')
  assert.equal(P.validateHello(registerHello({ node_id: 'bad' })).code, 'bad_hello')
  assert.equal(P.validateHello(registerHello({ token: undefined })).code, 'bad_hello')
  const badPair = P.validateHello(pairHello({ pairing_code: 'XYZ' }))
  assert.equal(badPair.code, 'bad_pairing')
  assert.equal(P.validateHello(pairHello({ pairing_code: undefined })).code, 'bad_pairing')
})

test('validateResult normalizes success and failure messages', () => {
  const success = P.validateResult({ v: 1, type: 'result', request_id: 'req_1', ok: true, result: { status: 'completed' } })
  assert.equal(success.ok, true)
  assert.equal(success.result.ok, true)
  assert.deepEqual(success.result.result, { status: 'completed' })

  const scalar = P.validateResult({ v: 1, type: 'result', request_id: 'req_1', ok: true, result: 'done' })
  assert.deepEqual(scalar.result.result, { value: 'done' })

  const failure = P.validateResult({
    v: 1,
    type: 'result',
    request_id: 'req_1',
    ok: false,
    error: { code: 'shell_not_found', message: 'no such shell' },
  })
  assert.equal(failure.result.ok, false)
  assert.deepEqual(failure.result.error, { code: 'shell_not_found', message: 'no such shell' })

  // Unknown error codes are mapped to internal (the model must not trust them).
  const unknownCode = P.validateResult({
    v: 1,
    type: 'result',
    request_id: 'req_1',
    ok: false,
    error: { code: 'made_up', message: 'oops' },
  })
  assert.equal(unknownCode.result.error.code, 'internal')

  assert.equal(P.validateResult({ v: 1, type: 'result', request_id: 'nope', ok: true }).ok, false)
  assert.equal(P.validateResult({ v: 1, type: 'result', request_id: 'req_1' }).ok, false)
})

test('validateProbeResult accepts cached results and unknown ids', () => {
  const probe = P.validateProbeResult({
    v: 1,
    type: 'probe_result',
    results: [{ request_id: 'req_1', ok: true, result: { status: 'completed' } }],
    unknown: ['req_2', 42],
  })
  assert.equal(probe.ok, true)
  assert.equal(probe.probe.results.length, 1)
  assert.deepEqual(probe.probe.unknown, ['req_2'])
  assert.equal(P.validateProbeResult({ v: 1, type: 'probe_result', results: 'nope' }).ok, false)
})

test('validateNotify and validatePingPong handle advisory fields', () => {
  const notify = P.validateNotify({
    v: 1,
    type: 'notify',
    kind: 'state_changed',
    state: 'connected',
    queued: 2,
    running: 1,
    desktop_busy: true,
    browser: { bridge_port: 47831, extension_connected: false },
    terminal: { type: 'cmd', label: 'Command Prompt' },
    terminals: [{ type: 'cmd' }, { type: 'powershell' }],
  })
  assert.equal(notify.ok, true)
  assert.equal(notify.notify.queued, 2)
  assert.equal(notify.notify.desktopBusy, true)
  assert.equal(notify.notify.browser.extension_connected, false)
  assert.equal(notify.notify.terminal.type, 'cmd')
  assert.deepEqual(notify.notify.terminals.map(entry => entry.type), ['cmd', 'powershell'])

  const unknownKind = P.validateNotify({ v: 1, type: 'notify', kind: 'future_kind' })
  assert.equal(unknownKind.ok, true, 'unknown notify kinds stay forward compatible')
  assert.equal(P.validateNotify({ v: 1, type: 'notify' }).ok, false)

  assert.deepEqual(P.validatePingPong({ type: 'ping', nonce: '42' }).nonce, '42')
  assert.equal(P.validatePingPong({ type: 'ping' }).ok, false)
})

test('pairing codes use Crockford base32, format XXXX-XXXX and accept typing variants', () => {
  for (let index = 0; index < 25; index += 1) {
    const code = P.generatePairingCode()
    assert.match(code, /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/)
    assert.equal(P.normalizePairingCode(code.toLowerCase()), code)
    assert.equal(P.normalizePairingCode(code.replace('-', '')), code)
  }
  // Crockford confusables are folded.
  assert.equal(P.normalizePairingCode('abcd-efgh'), 'ABCD-EFGH')
  assert.equal(P.normalizePairingCode('I0O-1IL0Q'), '1001-110Q')
  assert.equal(P.normalizePairingCode('U'), null)
  assert.equal(P.normalizePairingCode('ABCD-EFG'), null)
  assert.equal(P.normalizePairingCode('ABCD-EFGU'), null)
  assert.equal(P.normalizePairingCode(42), null)
})

test('builders emit protocol v1 envelopes with the documented fields', () => {
  const helloOk = P.buildHelloOk({
    instanceId: 'inst_1',
    nodeId: 'node_1',
    token: 'secret',
    heartbeatMs: 20000,
    newRun: true,
  })
  assert.equal(helloOk.v, 1)
  assert.equal(helloOk.type, 'hello_ok')
  assert.equal(helloOk.token, 'secret')
  assert.equal(helloOk.new_run, true)
  assert.equal(helloOk.heartbeat_ms, 20000)
  assert.equal(helloOk.features.includes('terminal.profiles.v1'), true)

  const registerHelloOk = P.buildHelloOk({ instanceId: 'inst_1', nodeId: 'node_1' })
  assert.equal('token' in registerHelloOk, false, 'register hello_ok never carries a token')

  const helloError = P.buildHelloError('bogus_code', 'nope')
  assert.equal(helloError.code, 'internal', 'unknown hello_error codes are replaced')

  const request = P.buildRequest({ requestId: 'req_1', dshSessionId: 'sess_1', op: 'shell.exec', params: { command: 'dir' } })
  assert.equal(request.type, 'request')
  assert.equal(request.v, 1)
  assert.equal(request.dsh_session_id, 'sess_1')
  assert.equal(request.deadline_ms, P.DEFAULT_REQUEST_DEADLINE_MS)
  assert.deepEqual(request.params, { command: 'dir' })

  const hostState = P.buildHostState({ pendingRequests: 2, sessions: ['a', 'a', 'b'] })
  assert.equal(hostState.pending_requests, 2)
  assert.deepEqual(hostState.sessions, ['a', 'b'])

  const probe = P.buildProbe(['req_1', 'req_2', 42])
  assert.deepEqual(probe.request_ids, ['req_1', 'req_2'])

  const result = P.buildResult({ requestId: 'req_1', ok: false, error: { code: 'timeout', message: 'slow' } })
  assert.equal(result.ok, false)
  assert.deepEqual(result.error, { code: 'timeout', message: 'slow' })
})

test('helpers enforce bounded channel paths and sane ids', () => {
  assert.equal(P.isValidChannelPath('/remote-nodes/channel'), true)
  assert.equal(P.isValidChannelPath('remote-nodes/channel'), false)
  assert.equal(P.isValidChannelPath('/remote-nodes/channel/'), false)
  assert.equal(P.isValidChannelPath('/remote nodes'), false)
  assert.match(P.newRequestId(), /^req_[0-9a-z-]{8,}$/)
  assert.equal(P.clampInt(undefined, 0, 10, 5), 5)
  assert.equal(P.clampInt(11, 0, 10, 5), 10)
  assert.equal(P.clampInt(-1, 0, 10, 5), 0)
})
