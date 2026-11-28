/**
 * Registry tests: instance identity persistence, node CRUD, token hashing and
 * verification, pairing-code lifecycle (TTL, single use, attempts, rate limit),
 * atomic writes and corrupt-file recovery.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, writeFile, access, readdir, mkdir } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { Registry, hashToken, defaultStateFile } from '../lib/registry.js'
import { makeTempDir, silentLogger } from './helpers/ws-client.mjs'

async function exists(file) {
  try {
    await access(file)
    return true
  } catch {
    return false
  }
}

function createRegistry(temp, options = {}) {
  return new Registry({
    stateFile: temp.stateFile,
    logger: silentLogger(),
    ...options,
  })
}

test('registry persists a stable instance id and starts empty', async () => {
  const temp = await makeTempDir()
  try {
    const registry = createRegistry(temp)
    await registry.ready
    assert.match(registry.instanceId, /^inst_[0-9a-f]{16}$/)
    assert.deepEqual(registry.listNodes(), [])

    const onDisk = JSON.parse(await readFile(temp.stateFile, 'utf8'))
    assert.equal(onDisk.version, 1)
    assert.equal(onDisk.instance_id, registry.instanceId)
    assert.deepEqual(onDisk.nodes, {})

    const reopened = createRegistry(temp)
    await reopened.ready
    assert.equal(reopened.instanceId, registry.instanceId, 'instance id survives a reload')
    await registry.dispose()
    await reopened.dispose()
  } finally {
    await temp.cleanup()
  }
})

test('defaultStateFile honours DSH_HOME', () => {
  const previous = process.env.DSH_HOME
  try {
    process.env.DSH_HOME = '/tmp/example-dsh-home'
    assert.equal(defaultStateFile(), path.join('/tmp/example-dsh-home', 'remote-nodes', 'state.json'))
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('issued tokens are stored only as sha256 hashes and verify in constant time', async () => {
  const temp = await makeTempDir()
  try {
    const registry = createRegistry(temp)
    await registry.ready
    const created = await registry.createPairedNode({
      name: 'DESKTOP-01',
      platform: 'Windows 10.0.19045',
      appVersion: 'DshRemoteNode/1.0.0',
      capabilities: ['shell', 'fs'],
      nodeRunId: 'run_aaaaaaaa',
    })
    assert.match(created.nodeId, /^node_[0-9a-f]{16}$/)
    assert.ok(created.token.length >= 40, 'token is a long random secret')

    const fileText = await readFile(temp.stateFile, 'utf8')
    assert.equal(fileText.includes(created.token), false, 'raw token must never reach disk')
    assert.ok(fileText.includes(hashToken(created.token)), 'sha256 digest is persisted')

    assert.equal(registry.verifyToken(created.nodeId, created.token).ok, true)
    assert.equal(registry.verifyToken(created.nodeId, `${created.token}x`).code, 'unauthorized')
    assert.equal(registry.verifyToken('node_missing', created.token).code, 'unknown_node')

    const node = registry.getNode(created.nodeId)
    assert.equal(node.name, 'DESKTOP-01')
    assert.deepEqual(registry.publicNode(node).capabilities, ['shell', 'fs'])
    assert.equal('token_sha256' in registry.publicNode(node), false)

    await registry.dispose()

    // Credentials still verify after a host restart.
    const reopened = createRegistry(temp)
    await reopened.ready
    assert.equal(reopened.verifyToken(created.nodeId, created.token).ok, true)
    await reopened.dispose()
  } finally {
    await temp.cleanup()
  }
})

test('new_run detection follows node_run_id changes', async () => {
  const temp = await makeTempDir()
  try {
    const registry = createRegistry(temp)
    await registry.ready
    const created = await registry.createPairedNode({ name: 'DESKTOP-01', nodeRunId: 'run_first' })
    const hello = {
      nodeRunId: 'run_first',
      name: 'DESKTOP-01',
      os: 'Windows 11.0.22631',
      app: 'DshRemoteNode/1.0.1',
      capabilities: ['shell', 'browser'],
    }
    assert.equal(registry.markConnected(created.nodeId, hello).newRun, false, 'same run is a reconnect')
    assert.equal(registry.getNode(created.nodeId).platform, 'Windows 11.0.22631')
    assert.equal(registry.getNode(created.nodeId).app_version, 'DshRemoteNode/1.0.1')

    const newRun = registry.markConnected(created.nodeId, { ...hello, nodeRunId: 'run_second' })
    assert.equal(newRun.newRun, true)
    assert.equal(registry.getNode(created.nodeId).last_run_id, 'run_second')

    // A Host-side rename is not reverted by the node's hello name on reconnect.
    await registry.rename(created.nodeId, 'Renamed by user')
    registry.markConnected(created.nodeId, { ...hello, nodeRunId: 'run_third' })
    assert.equal(registry.getNode(created.nodeId).name, 'Renamed by user')
    await registry.dispose()
  } finally {
    await temp.cleanup()
  }
})

test('rename and delete mutate and persist the node row', async () => {
  const temp = await makeTempDir()
  try {
    const registry = createRegistry(temp)
    await registry.ready
    const created = await registry.createPairedNode({ name: 'DESKTOP-01' })

    assert.equal((await registry.rename(created.nodeId, '  Desk PC  ')).ok, true)
    assert.equal(registry.getNode(created.nodeId).name, 'Desk PC')
    assert.equal((await registry.rename(created.nodeId, '   ')).code, 'bad_request')
    assert.equal((await registry.rename('node_missing', 'x')).code, 'unknown_node')

    const deleted = await registry.deleteNode(created.nodeId)
    assert.equal(deleted.ok, true)
    assert.equal(deleted.node.node_id, created.nodeId)
    assert.equal(deleted.node.name, 'Desk PC')
    assert.equal(registry.getNode(created.nodeId), undefined)
    assert.equal(registry.verifyToken(created.nodeId, created.token).code, 'unknown_node')
    assert.equal((await registry.deleteNode(created.nodeId)).code, 'unknown_node')

    await registry.dispose()
    const reopened = createRegistry(temp)
    await reopened.ready
    assert.equal(reopened.getNode(created.nodeId), undefined)
    const onDisk = JSON.parse(await readFile(temp.stateFile, 'utf8'))
    assert.equal(Object.hasOwn(onDisk.nodes, created.nodeId), false, 'no archived row survives the delete')
    assert.equal(reopened.verifyToken(created.nodeId, created.token).code, 'unknown_node')
    await reopened.dispose()
  } finally {
    await temp.cleanup()
  }
})

test('legacy revoked rows stay unauthenticatable and can be deleted', async () => {
  const temp = await makeTempDir()
  try {
    const registry = createRegistry(temp)
    await registry.ready
    const created = await registry.createPairedNode({ name: 'DESKTOP-02' })
    await registry.dispose()

    // A 1.1.0 state file archived revoked rows instead of deleting them.
    const onDisk = JSON.parse(await readFile(temp.stateFile, 'utf8'))
    onDisk.nodes[created.nodeId].revoked = true
    onDisk.nodes[created.nodeId].revoked_at_ms = 1_700_000_000_000
    await writeFile(temp.stateFile, JSON.stringify(onDisk))

    const reopened = createRegistry(temp)
    await reopened.ready
    assert.equal(reopened.getNode(created.nodeId).revoked, true)
    assert.equal(reopened.verifyToken(created.nodeId, created.token).code, 'revoked')
    const deleted = await reopened.deleteNode(created.nodeId)
    assert.equal(deleted.ok, true)
    assert.equal(reopened.getNode(created.nodeId), undefined)
    await reopened.dispose()
  } finally {
    await temp.cleanup()
  }
})

test('pairing codes are one-time, case-insensitive and expire', async () => {
  const temp = await makeTempDir()
  try {
    let now = 1_000_000
    const registry = createRegistry(temp, { now: () => now })
    await registry.ready

    const pairing = registry.beginPairing({ ip: '10.0.0.1' })
    assert.match(pairing.pairing_code, /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/)
    assert.equal(pairing.expires_at_ms, now + 10 * 60 * 1000)
    assert.equal(pairing.instance_id, registry.instanceId)

    // Formatting/case variants are accepted.
    const taken = registry.takePairing({ code: pairing.pairing_code.toLowerCase().replace('-', ''), ip: '10.0.0.1' })
    assert.equal(taken.ok, true)
    assert.equal(taken.pairing.usedAt, now)

    // Single use.
    assert.equal(registry.takePairing({ code: pairing.pairing_code, ip: '10.0.0.1' }).code, 'bad_pairing')

    // TTL expiry.
    const second = registry.beginPairing({ ip: '10.0.0.2' })
    now += 10 * 60 * 1000 + 1
    assert.equal(registry.takePairing({ code: second.pairing_code, ip: '10.0.0.2' }).code, 'pairing_expired')

    await registry.dispose()
  } finally {
    await temp.cleanup()
  }
})

test('pairing code is burned after 5 failed attempts from the same address', async () => {
  const temp = await makeTempDir()
  try {
    const registry = createRegistry(temp)
    await registry.ready
    const pairing = registry.beginPairing({ ip: '10.0.0.9' })
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      assert.equal(registry.takePairing({ code: 'ZZZZ-ZZZZ', ip: '10.0.0.9' }).code, 'bad_pairing')
    }
    // The issued code was burned by the typos.
    assert.equal(registry.takePairing({ code: pairing.pairing_code, ip: '10.0.0.9' }).code, 'bad_pairing')
    assert.equal(registry.pairingStats().active, 0)
    await registry.dispose()
  } finally {
    await temp.cleanup()
  }
})

test('pairing attempts are rate limited per source address', async () => {
  const temp = await makeTempDir()
  try {
    const registry = createRegistry(temp)
    await registry.ready
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const result = registry.takePairing({ code: 'ZZZZ-ZZZZ', ip: '10.0.0.42' })
      assert.equal(result.code, 'bad_pairing')
    }
    const limited = registry.takePairing({ code: 'ZZZZ-ZZZZ', ip: '10.0.0.42' })
    assert.equal(limited.code, 'host_busy')
    // A different address is unaffected.
    assert.equal(registry.takePairing({ code: 'ZZZZ-ZZZZ', ip: '10.0.0.43' }).code, 'bad_pairing')
    await registry.dispose()
  } finally {
    await temp.cleanup()
  }
})

test('state writes are atomic and leave no temporary file', async () => {
  const temp = await makeTempDir()
  try {
    const registry = createRegistry(temp)
    await registry.ready
    await registry.createPairedNode({ name: 'A' })
    const files = await readdir(path.dirname(temp.stateFile))
    assert.equal(files.includes('state.json.tmp'), false, 'temp file is renamed away')
    assert.equal(files.includes('state.json'), true)
    assert.doesNotThrow(() => JSON.parse(readFileSync(temp.stateFile, 'utf8')), 'state file is valid JSON')
    await registry.dispose()
  } finally {
    await temp.cleanup()
  }
})

test('a corrupt state file is preserved and the registry starts empty', async () => {
  const temp = await makeTempDir()
  try {
    await mkdir(path.dirname(temp.stateFile), { recursive: true })
    await writeFile(temp.stateFile, '{ this is not json', 'utf8')
    const registry = createRegistry(temp)
    await registry.ready
    assert.deepEqual(registry.listNodes(), [])
    assert.match(registry.instanceId, /^inst_/)
    assert.equal(await exists(`${temp.stateFile}.corrupt`), true)
    assert.equal(await readFile(`${temp.stateFile}.corrupt`, 'utf8'), '{ this is not json')
    // A fresh valid state was written in its place.
    const recovered = JSON.parse(await readFile(temp.stateFile, 'utf8'))
    assert.equal(recovered.version, 1)
    assert.deepEqual(recovered.nodes, {})
    await registry.dispose()
  } finally {
    await temp.cleanup()
  }
})

test('terminal profiles, lists and features persist and update', async () => {
  const temp = await makeTempDir()
  try {
    const registry = createRegistry(temp)
    await registry.ready
    const created = await registry.createPairedNode({
      name: 'DESKTOP-TERM',
      appVersion: 'DshRemoteNode/1.2.0',
      terminal: { type: 'powershell', variant: 'windows-powershell', label: 'Windows PowerShell 5.1', version: '5.1.19041.7802' },
      terminals: [{ type: 'cmd' }, { type: 'powershell' }],
      features: ['terminal.profiles.v1'],
      nodeRunId: 'run_terminal_1',
    })
    assert.equal(created.node.terminal.type, 'powershell')
    assert.equal(created.node.terminals.length, 2)
    assert.deepEqual(created.node.features, ['terminal.profiles.v1'])

    const connected = registry.markConnected(created.nodeId, {
      nodeRunId: 'run_terminal_1',
      os: 'Windows 10.0.19045',
      app: 'DshRemoteNode/1.2.0',
      capabilities: ['shell'],
      terminal: { type: 'cmd', label: 'Command Prompt' },
      terminals: [{ type: 'cmd' }],
      features: [],
    })
    assert.equal(connected.node.terminal.type, 'cmd')
    assert.deepEqual(connected.node.features, [])

    const updated = registry.updateTerminal(created.nodeId, {
      type: 'powershell', label: 'Windows PowerShell 5.1', version: '5.1.19041.7802',
    }, [{ type: 'cmd' }, { type: 'powershell' }])
    assert.equal(updated.terminal.type, 'powershell')
    assert.equal(updated.terminals.length, 2)

    const reopened = createRegistry(temp)
    await reopened.ready
    const persisted = reopened.listNodes().find(node => node.node_id === created.nodeId)
    assert.equal(persisted.terminal.type, 'powershell')
    assert.equal(persisted.terminal.version, '5.1.19041.7802')
    await registry.dispose()
    await reopened.dispose()
  } finally {
    await temp.cleanup()
  }
})
