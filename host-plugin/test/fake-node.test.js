/**
 * fake-node.mjs CLI test: run the delivered fake node against a local channel
 * Host, pair with a real one-time code, exercise representative ops through the
 * channel and verify the script's JSON-line protocol output.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { Registry } from '../lib/registry.js'
import { ChannelServer } from '../lib/channel.js'
import {
  delay,
  makeTempDir,
  silentLogger,
  waitFor,
} from './helpers/ws-client.mjs'

const FAKE_NODE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-node.mjs')

async function startHost() {
  const temp = await makeTempDir()
  const registry = new Registry({ stateFile: temp.stateFile, logger: silentLogger() })
  await registry.ready
  const channel = new ChannelServer({
    registry,
    logger: silentLogger(),
    config: { reconnectGraceMs: 2000, helloTimeoutMs: 2000 },
  })
  const server = http.createServer((_req, res) => {
    res.writeHead(426)
    res.end()
  })
  server.on('upgrade', (req, socket, head) => channel.handleUpgrade(req, socket, head))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    temp,
    registry,
    channel,
    url: `ws://127.0.0.1:${server.address().port}/remote-nodes/channel`,
    async close() {
      channel.dispose()
      server.closeAllConnections?.()
      await new Promise(resolve => server.close(resolve))
      await registry.dispose()
      await temp.cleanup()
    },
  }
}

/** Spawn the fake node CLI and collect its JSON lines. */
function startFakeNode(args) {
  const child = spawn(process.execPath, [FAKE_NODE, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env },
  })
  const lines = []
  const stderr = []
  let buffered = ''
  child.stdout.on('data', chunk => {
    buffered += chunk.toString('utf8')
    for (;;) {
      const newline = buffered.indexOf('\n')
      if (newline < 0) break
      const line = buffered.slice(0, newline).trim()
      buffered = buffered.slice(newline + 1)
      if (line.length === 0) continue
      try {
        lines.push(JSON.parse(line))
      } catch {
        lines.push({ event: 'unparsed', line })
      }
    }
  })
  child.stderr.on('data', chunk => stderr.push(chunk.toString('utf8')))
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })))
  return { child, lines, stderr, exited }
}

function findLine(lines, event, predicate = () => true) {
  return lines.find(line => line.event === event && predicate(line))
}

test('fake-node CLI pairs, stays connected and answers the documented ops', async t => {
  const host = await startHost()
  t.after(() => host.close())
  const pairing = host.registry.beginPairing({ ip: '127.0.0.1' })
  const fake = startFakeNode([
    '--url', host.url,
    '--pair', pairing.pairing_code,
    '--name', 'DESKTOP-01',
    '--run-id', 'run_fake_1',
    '--exit-after', '15000',
  ])
  t.after(() => {
    if (fake.child.exitCode === null) fake.child.kill('SIGKILL')
  })

  await waitFor(() => findLine(fake.lines, 'hello_ok') !== undefined, { label: 'fake node paired', timeoutMs: 8000 })
  const helloOk = findLine(fake.lines, 'hello_ok')
  assert.match(helloOk.node_id, /^node_[0-9a-f]{16}$/)
  assert.equal(helloOk.paired, true)
  assert.equal(helloOk.new_run, true)
  const nodeId = helloOk.node_id
  await waitFor(() => host.channel.isOnline(nodeId), { label: 'fake node online' })

  // Shell round trip.
  const opened = await host.channel.request(nodeId, 'sess_cli', 'shell.open', {})
  assert.equal(opened.ok, true)
  assert.match(opened.result.shell_id, /^shell_fake_/)
  const exec = await host.channel.request(nodeId, 'sess_cli', 'shell.exec', {
    shell_id: opened.result.shell_id,
    command: 'echo hello from E2E',
  })
  assert.equal(exec.ok, true)
  assert.equal(exec.result.status, 'completed')
  assert.match(exec.result.output, /echo hello from E2E/)
  const read = await host.channel.request(nodeId, 'sess_cli', 'shell.read', { shell_id: opened.result.shell_id })
  assert.equal(read.ok, true)
  assert.match(read.result.data, /fake-node>/)

  // Filesystem round trip.
  const write = await host.channel.request(nodeId, 'sess_cli', 'fs.write', {
    path: 'C:\\Users\\DESKTOP-01\\e2e.txt',
    data: 'hello e2e',
  })
  assert.equal(write.ok, true)
  assert.equal(write.result.bytes_written, 9)
  const fileRead = await host.channel.request(nodeId, 'sess_cli', 'fs.read', { path: 'C:\\Users\\DESKTOP-01\\e2e.txt' })
  assert.equal(fileRead.ok, true)
  assert.match(fileRead.result.data, /e2e\.txt/)

  // Browser + desktop.
  const browser = await host.channel.request(nodeId, 'sess_cli', 'browser.status', {})
  assert.equal(browser.ok, true)
  assert.equal(browser.result.extension_connected, true)
  assert.equal(browser.result.browsers[0].tabs[0].tab_id, 1)

  const screenshot = await host.channel.request(nodeId, 'sess_cli', 'desktop.screenshot', {}, { timeoutMs: 15000 })
  assert.equal(screenshot.ok, true)
  assert.equal(screenshot.result.media_type, 'image/png')
  assert.equal(screenshot.result.session_locked, false)
  const png = Buffer.from(screenshot.result.data_b64, 'base64')
  assert.deepEqual(png.subarray(0, 8), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  assert.ok(png.length > 100, 'canned screenshot is a real PNG')
  assert.equal(screenshot.result.width, 320)
  assert.equal(screenshot.result.height, 180)

  // The script prints a JSON line for every request it answers.
  await waitFor(() => fake.lines.filter(line => line.event === 'result').length >= 7, { label: 'result lines printed' })
  const requestOps = fake.lines.filter(line => line.event === 'request').map(line => line.op)
  for (const op of ['shell.open', 'shell.exec', 'shell.read', 'fs.write', 'fs.read', 'browser.status', 'desktop.screenshot']) {
    assert.ok(requestOps.includes(op), `fake node printed a request line for ${op}`)
  }
  for (const line of fake.lines.filter(entry => entry.event === 'result')) {
    assert.equal(line.ok, true)
    assert.match(line.request_id, /^req_/)
  }

  // Graceful shutdown announces going_offline and exits 0.
  fake.child.kill('SIGINT')
  const exit = await fake.exited
  assert.equal(exit.code, 0)
})

test('fake-node CLI reports a bad pairing code and exits non-zero', async t => {
  const host = await startHost()
  t.after(() => host.close())
  const fake = startFakeNode([
    '--url', host.url,
    '--pair', 'ZZZZ-ZZZZ',
    '--name', 'BADCODE',
    '--exit-after', '10000',
    '--no-reconnect',
  ])
  const exit = await fake.exited
  assert.equal(exit.code, 1)
  const helloError = findLine(fake.lines, 'hello_error')
  assert.ok(helloError, 'hello_error JSON line was printed')
  assert.equal(helloError.code, 'bad_pairing')
})

test('fake-node CLI register mode reconnects with stored credentials', async t => {
  const host = await startHost()
  t.after(() => host.close())
  const temp = await makeTempDir()
  t.after(() => temp.cleanup())
  const stateFile = path.join(temp.dir, 'fake-node-state.json')
  const pairing = host.registry.beginPairing({ ip: '127.0.0.1' })

  const first = startFakeNode([
    '--url', host.url,
    '--pair', pairing.pairing_code,
    '--state', stateFile,
    '--name', 'PERSIST',
    '--run-id', 'run_persist',
    '--exit-after', '15000',
  ])
  t.after(() => {
    if (first.child.exitCode === null) first.child.kill('SIGKILL')
  })
  await waitFor(() => findLine(first.lines, 'hello_ok') !== undefined, { label: 'first pairing', timeoutMs: 8000 })
  const nodeId = findLine(first.lines, 'hello_ok').node_id
  await waitFor(() => host.channel.isOnline(nodeId), { label: 'node online' })

  // Simulate a host-side disconnect (e.g. plugin reload) and let the fake node reconnect.
  host.channel.kick(nodeId, 'state_changed')
  await waitFor(() => !host.channel.isOnline(nodeId), { label: 'node disconnected' })
  await waitFor(() => host.channel.isOnline(nodeId), { label: 'node reconnected', timeoutMs: 8000 })
  await waitFor(
    () => first.lines.filter(line => line.event === 'hello_ok').length >= 2,
    { label: 'reconnect hello_ok line printed', timeoutMs: 5000 },
  )
  const helloOks = first.lines.filter(line => line.event === 'hello_ok')
  assert.equal(helloOks.at(-1).new_run, false, 'same node_run_id is reused for a reconnect')

  // A fresh process can register using the persisted state file.
  const second = startFakeNode([
    '--url', host.url,
    '--state', stateFile,
    '--name', 'PERSIST',
    '--run-id', 'run_persist_2',
    '--exit-after', '12000',
  ])
  t.after(() => {
    if (second.child.exitCode === null) second.child.kill('SIGKILL')
  })
  await waitFor(() => findLine(second.lines, 'hello_ok') !== undefined, { label: 'register via state file', timeoutMs: 8000 })
  assert.equal(findLine(second.lines, 'hello_ok').node_id, nodeId)
  await delay(50)
  first.child.kill('SIGINT')
  second.child.kill('SIGINT')
  await Promise.all([first.exited, second.exited])
})
