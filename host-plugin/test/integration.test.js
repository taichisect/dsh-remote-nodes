/**
 * End-to-end integration test of the whole plugin bundle in-process:
 * apply() against a fake Cordis context, a real HTTP upgrade route, fake nodes
 * speaking the wire protocol, and every remote_* tool driven through its
 * ToolDefinition.execute with a fake agent execution context.
 *
 * Covers: pair → register → request → result, reconnect probe replay, two nodes
 * multiplexing, node-side errors as values, DSH-side errors as throws, image
 * attachments, output schema/render validity, config validation and disposal.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { readFile, writeFile } from 'node:fs/promises'
import { apply, inject, name as pluginName } from '../index.js'
import { createRemoteTools, REMOTE_TOOL_NAMES } from '../lib/tools.js'
import { createNodeTargetResolver, formatRemoteNodeReference } from '../lib/node-refs.js'
import { saveImageAttachment, renderImageValue } from '../lib/images.js'
import {
  TestNode,
  createFakeContext,
  delay,
  errorResult,
  makeTempDir,
  okResult,
  waitFor,
} from './helpers/ws-client.mjs'

/** A real 1x1 PNG, used for screenshot results. */
const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

/** Fake attachment service that records saved images. */
function createFakeAttachments() {
  const saved = []
  return {
    saved,
    async saveImage({ data, mediaType, name: imageName }) {
      saved.push({ data, mediaType, name: imageName })
      return {
        attachmentId: `att_test_${saved.length}`,
        mediaType,
        bytes: data.byteLength,
        width: 1,
        height: 1,
        ...(imageName === undefined ? {} : { name: imageName }),
      }
    },
  }
}

/** Result map for the fake node ops used below. */
function createFakeNodeResponder(label) {
  return (op, params) => {
    switch (op) {
      case 'shell.open':
        return { shell_id: `shell_${label}_1`, cwd: params.cwd ?? 'C:\\Users\\fake', title: params.title ?? 'fake shell', shell_kind: 'cmd' }
      case 'shell.exec':
        return { request_id: `exec_${label}`, status: 'completed', exit_code: 0, output: `${label}: ${params.command}` }
      case 'shell.read':
        return { data: `${label} output`, eof: false, gap: false, unread_bytes: 0, status: 'completed' }
      case 'shell.result':
        return { status: 'completed', exit_code: 0 }
      case 'shell.write':
        return { written: params.data.length }
      case 'shell.signal':
        return { delivered: true }
      case 'shell.list':
        return { shells: [] }
      case 'shell.close':
        return { closed: true }
      case 'fs.read':
        return { path: params.path, data: `${label} file contents`, encoding: 'utf-8', eof: true, size: 20 }
      case 'fs.write':
        return { path: params.path, bytes_written: Buffer.byteLength(params.data) }
      case 'fs.list':
        return { path: params.path, entries: [], truncated: false }
      case 'fs.stat':
        return { path: params.path, type: 'file', size: 10, mtime_ms: 1, created_ms: 1, attributes: [] }
      case 'fs.mkdir':
        return { path: params.path, created: true }
      case 'fs.move':
        return { from: params.from, to: params.to }
      case 'fs.delete':
        return { path: params.path, deleted: true }
      case 'fs.search':
        return { matches: [{ path: 'C:\\fake.log', line: 1, text: 'match' }], truncated: false }
      case 'browser.status':
        return {
          extension_connected: true,
          browsers: [{ browser_id: 'br_fake', name: 'Chrome', version: '158.0', tabs: [{ tab_id: 7, title: 'Example', url: 'https://example.com', active: true }] }],
        }
      case 'browser.screenshot':
        return { data_b64: TINY_PNG_B64, media_type: 'image/png', width: 1, height: 1 }
      case 'desktop.screenshot':
        return { data_b64: TINY_PNG_B64, media_type: 'image/png', width: 1, height: 1, session_locked: false }
      case 'desktop.state':
        return { session_locked: false, session_id: 1, has_desktop: true, dpi_scale: 1 }
      case 'desktop.windows':
        return { windows: [{ hwnd: 1, title: 'Notepad', class: 'Notepad', rect: { x: 0, y: 0, w: 100, h: 100 }, visible: true, minimized: false, process_name: 'notepad.exe', pid: 42 }] }
      case 'desktop.click':
        return { clicked: true }
      case 'desktop.move':
        return { moved: true }
      case 'desktop.type':
        return { typed_chars: params.text.length }
      case 'desktop.key':
        return { dispatched: true }
      case 'desktop.scroll':
        return { scrolled: true }
      case 'desktop.focus':
        return { focused: true, hwnd: params.hwnd ?? 1 }
      case 'node.resources':
        return { shells: [], tasks: [], browsers: [], sessions: [], desktop_lock: { held: false } }
      case 'node.release':
        return { released: { shells: 1, tabs: 0, tasks: 0 } }
      case 'node.cancel':
        return { cancelled: true }
      default:
        return { op, params, fake: true }
    }
  }
}

/** In-memory node-side implementation of the transfer ops used by the E2E test. */
function createFakeTransferNode() {
  const transfers = new Map()
  const digest = data => createHash('sha256').update(data).digest('hex')
  return {
    transfers,
    handle(op, params) {
      if (op === 'fs.transfer.begin') {
        const existing = transfers.get(params.transfer_id)
        if (existing !== undefined) {
          return {
            transfer_id: params.transfer_id,
            direction: existing.direction,
            path: existing.path,
            status: existing.direction === 'receive' ? 'receiving' : 'sending',
            size: existing.size,
            next_offset: existing.next_offset,
          }
        }
        if (params.direction === 'receive') {
          const transfer = {
            direction: 'receive',
            path: params.path,
            size: params.size,
            next_offset: 0,
            chunks: [],
            status: 'receiving',
          }
          transfers.set(params.transfer_id, transfer)
          return {
            transfer_id: params.transfer_id,
            direction: 'receive',
            path: params.path,
            status: 'receiving',
            size: params.size,
            next_offset: 0,
          }
        }
        const source = params.path === 'C:\\remote\\pull.bin' ? this.pullBytes : Buffer.alloc(0)
        const transfer = {
          direction: 'send',
          path: params.path,
          size: source.length,
          next_offset: 0,
          source,
          chunks: [],
          status: 'sending',
        }
        transfers.set(params.transfer_id, transfer)
        return {
          transfer_id: params.transfer_id,
          direction: 'send',
          path: params.path,
          status: 'sending',
          size: source.length,
          next_offset: 0,
        }
      }
      const transfer = transfers.get(params.transfer_id)
      if (transfer === undefined) {
        const error = new Error('no transfer')
        error.code = 'transfer_not_found'
        throw error
      }
      if (op === 'fs.transfer.write') {
        const chunk = Buffer.from(params.data_b64, 'base64')
        if (params.offset === transfer.next_offset) {
          transfer.chunks.push(chunk)
          transfer.next_offset += chunk.length
        }
        return {
          transfer_id: params.transfer_id,
          offset: params.offset,
          bytes: chunk.length,
          next_offset: transfer.next_offset,
          duplicate: false,
        }
      }
      if (op === 'fs.transfer.read') {
        const chunk = transfer.source.subarray(params.offset, params.offset + Math.min(262144, params.max_bytes))
        transfer.next_offset = params.offset + chunk.length
        return {
          transfer_id: params.transfer_id,
          offset: params.offset,
          data_b64: chunk.toString('base64'),
          sha256: digest(chunk),
          bytes: chunk.length,
          eof: transfer.next_offset === transfer.size,
          next_offset: transfer.next_offset,
          total_size: transfer.size,
        }
      }
      if (op === 'fs.transfer.commit') {
        let bytes
        if (transfer.direction === 'receive') bytes = Buffer.concat(transfer.chunks)
        else bytes = transfer.source
        if (bytes.length !== params.size || digest(bytes) !== params.sha256) {
          const error = new Error('digest mismatch')
          error.code = 'hash_mismatch'
          throw error
        }
        transfer.status = 'completed'
        transfer.next_offset = bytes.length
        if (transfer.direction === 'receive') this.remoteBytes = bytes
        return {
          transfer_id: params.transfer_id,
          status: 'completed',
          path: transfer.path,
          size: bytes.length,
          sha256: params.sha256,
        }
      }
      if (op === 'fs.transfer.status') {
        return {
          transfer_id: params.transfer_id,
          direction: transfer.direction,
          status: transfer.status,
          path: transfer.path,
          size: transfer.size,
          next_offset: transfer.next_offset,
          sha256: transfer.status === 'completed' ? digest(transfer.direction === 'receive' ? Buffer.concat(transfer.chunks) : transfer.source) : undefined,
        }
      }
      if (op === 'fs.transfer.abort') {
        transfer.status = transfer.status === 'completed' ? 'completed' : 'aborted'
        return { transfer_id: params.transfer_id, status: transfer.status, cancelled: transfer.status === 'aborted' }
      }
      throw new Error(`unexpected transfer op ${op}`)
    },
    pullBytes: Buffer.alloc(0),
    remoteBytes: null,
  }
}

/** Wrap a synchronous responder into a protocol result message. */
function responderAsHandler(responder) {
  return request => {
    try {
      return okResult(request.request_id, responder(request.op, request.params ?? {}))
    } catch (error) {
      return errorResult(request.request_id, 'internal', String(error?.message ?? error))
    }
  }
}

/** Assert a value survives the lossless-JSON tool-output contract. */
function assertLossless(value, label) {
  const json = JSON.stringify(value)
  assert.equal(typeof json, 'string', `${label}: value must be JSON serializable`)
  assert.deepEqual(JSON.parse(json), value, `${label}: value must be lossless JSON`)
}

/** Assert every declared schema stays in the JSON-Schema subset DSH enforces. */
function assertSupportedSchema(schema, label) {
  const allowed = new Set(['type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const', 'description', 'title', 'default', 'examples'])
  const scalarTypes = new Set(['string', 'number', 'integer', 'boolean', 'null', 'object', 'array'])
  for (const key of Object.keys(schema)) assert.ok(allowed.has(key), `${label}: unsupported schema keyword ${key}`)
  if (schema.type !== undefined) assert.ok(scalarTypes.has(schema.type), `${label}: unsupported type ${schema.type}`)
  if (schema.properties !== undefined) {
    for (const [key, child] of Object.entries(schema.properties)) assertSupportedSchema(child, `${label}.${key}`)
  }
  if (schema.items !== undefined) assertSupportedSchema(schema.items, `${label}.items`)
  if (schema.oneOf !== undefined) for (const [index, child] of schema.oneOf.entries()) assertSupportedSchema(child, `${label}.oneOf[${index}]`)
}

/** Start an HTTP server whose upgrade route is the plugin-registered handler. */
async function startRouteServer(route) {
  const server = http.createServer((_req, res) => {
    res.writeHead(400, { 'content-type': 'text/plain' })
    res.end('upgrade only')
  })
  const sockets = new Set()
  server.on('connection', socket => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  server.on('upgrade', (req, socket, head) => route.handler(req, socket, head))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = server.address().port
  return {
    port,
    url: `ws://127.0.0.1:${port}${route.path}`,
    async close() {
      for (const socket of sockets) socket.destroy()
      sockets.clear()
      server.closeAllConnections?.()
      await new Promise(resolve => server.close(resolve))
    },
  }
}

/** One fully wired plugin instance for a test. */
async function startPlugin({
  temp,
  channelPath = '/remote-nodes/channel',
  reconnectGraceMs = 3000,
  attachments,
  cwd = temp.dir,
  sandboxMode = 'workspace-write',
} = {}) {
  const workingDirectory = { ensure: async () => cwd }
  const sandboxPolicy = {
    resolve: () => ({ mode: sandboxMode, workspaceRoot: cwd }),
  }
  const fake = createFakeContext({ attachments, workingDirectory, sandboxPolicy })
  const config = {
    channelPath,
    reconnectGraceMs,
    stateFile: path.join(temp.dir, 'state.json'),
  }
  apply(fake.ctx, config)
  const route = fake.upgrades.get(channelPath)
  assert.ok(route, 'plugin registered the channel upgrade route')
  assert.equal(route.auth, 'anonymous')
  const routeServer = await startRouteServer(route)
  const signal = new AbortController().signal
  return {
    fake,
    config,
    cwd,
    url: routeServer.url,
    tools: fake.tools,
    async runTool(toolName, args, {
      sessionId = 'sess_integration',
      execSignal = signal,
      callId = `call_${sessionId}`,
      events = [],
    } = {}) {
      const tool = fake.tools.get(toolName)
      assert.ok(tool, `tool ${toolName} is registered`)
      return tool.execute(args, {
        agent: { id: sessionId, session: { header: { cwd }, events } },
        signal: execSignal,
        callId,
        rootCallId: callId,
      })
    },
    async close() {
      await fake.disposeAll()
      await routeServer.close()
    },
  }
}

/** Pair a fake node through the real pairing tool and connect it. */
async function pairAndConnect(plugin, {
  label = 'A', nodeRunId = 'run_A', capabilities,
  app, terminal, terminals, features,
} = {}) {
  const pairing = await plugin.runTool('remote_node_admin', { action: 'pair_begin' })
  assert.equal(pairing.ok, true)
  assert.match(pairing.pairing_code, /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/)
  const node = await TestNode.connect(plugin.url)
  node.requestHandler = responderAsHandler(createFakeNodeResponder(label))
  const helloOk = await node.helloPair({
    pairingCode: pairing.pairing_code,
    nodeRunId,
    name: `FAKE-${label}`,
    ...(capabilities === undefined ? {} : { capabilities }),
    ...(app === undefined ? {} : { app }),
    ...(terminal === undefined ? {} : { terminal }),
    ...(terminals === undefined ? {} : { terminals }),
    ...(features === undefined ? {} : { features }),
  })
  return { node, helloOk, pairing }
}

test('bundle exports the expected Host plugin shape', () => {
  assert.equal(pluginName, 'remote-nodes')
  assert.deepEqual(inject, ['tools', 'webServer', 'workingDirectory', 'sandboxPolicy'])
  assert.equal(typeof apply, 'function')
})

test('config validation fails activation with clear messages', async t => {
  const temp = await makeTempDir()
  t.after(() => temp.cleanup())
  const fake = createFakeContext({ attachments: createFakeAttachments() })
  const base = { stateFile: path.join(temp.dir, 'state.json') }
  assert.throws(() => apply(fake.ctx, { ...base, channelPath: 'relative' }), /channelPath/)
  assert.throws(() => apply(fake.ctx, { ...base, channelPath: '/a/' }), /channelPath/)
  assert.throws(() => apply(fake.ctx, { ...base, reconnectGraceMs: 10 }), /reconnectGraceMs/)
  assert.throws(() => apply(fake.ctx, { ...base, maxPendingPerSession: 0 }), /maxPendingPerSession/)
  assert.throws(() => apply(fake.ctx, { ...base, stateFile: '' }), /stateFile/)
  assert.throws(() => apply(fake.ctx, { ...base, unexpected: true }), /unknown config key/)
  assert.throws(() => apply(fake.ctx, 'not-an-object'), /config/)
})

test('tool definitions expose the protocol surface and valid schemas', async t => {
  const temp = await makeTempDir()
  t.after(() => temp.cleanup())
  const plugin = await startPlugin({ temp, attachments: createFakeAttachments() })
  t.after(() => plugin.close())

  assert.deepEqual([...plugin.tools.keys()].sort(), [...REMOTE_TOOL_NAMES].sort())
  for (const [toolName, tool] of plugin.tools) {
    assert.equal(typeof tool.description, 'string')
    assert.ok(tool.description.length > 20, `${toolName}: description is meaningful`)
    assert.equal(tool.parameters.type, 'object')
    assert.equal(tool.parameters.additionalProperties, false)
    assert.equal('dsh_session_id' in tool.parameters.properties, false, `${toolName}: dsh_session_id must not be model-supplied`)
    assertSupportedSchema(tool.parameters, `${toolName}.parameters`)
    assertSupportedSchema(tool.output.schema, `${toolName}.output.schema`)
    assert.equal(typeof tool.output.render, 'function')
    // The renderers are total for a representative value.
    const rendered = tool.output.render({}, { node_id: 'node_x', ok: false, error: { code: 'internal', message: 'x' } })
    assert.ok(Array.isArray(rendered) && rendered.length > 0)
    for (const block of rendered) {
      if (block.type === 'text') assert.equal(typeof block.text, 'string')
      else if (block.type === 'image') assert.equal(typeof block.attachment, 'object')
      else assert.fail(`${toolName}: unexpected render block ${block.type}`)
    }
  }
  // Every tool needs an agent session.
  for (const [toolName, tool] of plugin.tools) {
    await assert.rejects(
      tool.execute({}, { signal: new AbortController().signal }),
      /agent session/,
      `${toolName} must fail without an agent session`,
    )
  }
})

test('pair → list → request tools → result round trip', async t => {
  const temp = await makeTempDir()
  t.after(() => temp.cleanup())
  const attachments = createFakeAttachments()
  const plugin = await startPlugin({ temp, attachments })
  t.after(() => plugin.close())

  const paired = await pairAndConnect(plugin, { label: 'A' })
  t.after(() => paired.node.close())
  const nodeId = paired.helloOk.node_id

  const list = await plugin.runTool('remote_node_list', {})
  assert.equal(list.nodes.length, 1)
  assert.equal(list.nodes[0].node_id, nodeId)
  assert.equal(list.nodes[0].online, true)
  assert.equal(list.nodes[0].name, 'FAKE-A')
  assert.equal(list.nodes[0].revoked, false)
  assert.equal(list.nodes[0].app, 'DshRemoteNode/1.0.0-test')
  assert.equal(JSON.stringify(list).includes(paired.helloOk.token), false, 'tokens never appear in tool output')
  assertLossless(list, 'remote_node_list')
  const listRendered = plugin.tools.get('remote_node_list').output.render({}, list)
  assert.match(listRendered[0].text, /FAKE-A/)

  const status = await plugin.runTool('remote_node_status', { node_id: nodeId })
  assert.equal(status.ok, true)
  assert.equal(status.online, true)
  assert.equal(status.node_run_id, 'run_A')
  assert.equal(status.desktop_busy, false)
  assert.equal(status.resources.desktop_lock.held, false)
  assert.deepEqual(status.resources.shells, [])
  assertLossless(status, 'remote_node_status')

  // Shell: open and exec.
  const opened = await plugin.runTool('remote_shell', { node_id: nodeId, action: 'open' })
  assert.equal(opened.ok, true)
  assert.equal(opened.shell_id, 'shell_A_1')
  assert.equal(opened.shell_kind, 'cmd')

  const exec = await plugin.runTool('remote_shell', {
    node_id: nodeId,
    action: 'exec',
    shell_id: opened.shell_id,
    command: 'echo hello',
  })
  assert.equal(exec.ok, true)
  assert.equal(exec.status, 'completed')
  assert.equal(exec.output, 'A: echo hello')
  assert.equal(exec.shell_id, opened.shell_id, 'exec echoes the shell id for follow-up calls')
  assert.equal(exec.node_id, nodeId)
  assertLossless(exec, 'remote_shell exec')
  plugin.tools.get('remote_shell').output.render({}, exec).forEach(block => assert.equal(block.type, 'text'))

  // Filesystem write/read.
  const written = await plugin.runTool('remote_fs', {
    node_id: nodeId,
    action: 'write',
    path: 'C:\\temp\\hello.txt',
    data: 'hello',
  })
  assert.equal(written.ok, true)
  assert.equal(written.bytes_written, 5)

  const read = await plugin.runTool('remote_fs', { node_id: nodeId, action: 'read', path: 'C:\\temp\\hello.txt' })
  assert.equal(read.ok, true)
  assert.equal(read.data, 'A file contents')

  // A single fs.read/write is intentionally frame-sized; larger content must
  // use the transfer tool instead of risking a >1 MiB channel message.
  await assert.rejects(
    plugin.runTool('remote_fs', {
      node_id: nodeId,
      action: 'read',
      path: 'C:\\temp\\large.bin',
      max_bytes: 1024 * 1024,
    }),
    /131072/,
  )
  await assert.rejects(
    plugin.runTool('remote_fs', {
      node_id: nodeId,
      action: 'write',
      path: 'C:\\temp\\large.txt',
      data: 'x'.repeat(131073),
    }),
    /131072/,
  )

  // Node-side error is a value, not a throw.
  paired.node.requestHandler = request => {
    if (request.op === 'fs.stat') return errorResult(request.request_id, 'not_found', 'no such file')
    return okResult(request.request_id, createFakeNodeResponder('A')(request.op, request.params ?? {}))
  }
  const missing = await plugin.runTool('remote_fs', { node_id: nodeId, action: 'stat', path: 'C:\\nope' })
  assert.equal(missing.ok, false)
  assert.deepEqual(missing.error, { code: 'not_found', message: 'no such file' })
  assert.equal(missing.node_id, nodeId)

  // Desktop state and resources passthrough.
  const desktopState = await plugin.runTool('remote_desktop', { node_id: nodeId, action: 'state' })
  assert.equal(desktopState.ok, true)
  assert.equal(desktopState.session_locked, false)
  const resources = await plugin.runTool('remote_node_resources', { node_id: nodeId })
  assert.equal(resources.ok, true)
  assert.equal(resources.desktop_lock.held, false)
  const released = await plugin.runTool('remote_node_release', { node_id: nodeId, scope: 'shell' })
  assert.equal(released.ok, true)
  assert.equal(released.released.shells, 1)
})

test('two nodes multiplex and images become attachments', async t => {
  const temp = await makeTempDir()
  t.after(() => temp.cleanup())
  const attachments = createFakeAttachments()
  const plugin = await startPlugin({ temp, attachments })
  t.after(() => plugin.close())

  const nodeA = await pairAndConnect(plugin, { label: 'A', nodeRunId: 'run_A' })
  const nodeB = await pairAndConnect(plugin, { label: 'B', nodeRunId: 'run_B' })
  t.after(() => nodeA.node.close())
  t.after(() => nodeB.node.close())
  assert.notEqual(nodeA.helloOk.node_id, nodeB.helloOk.node_id)

  const list = await plugin.runTool('remote_node_list', {})
  assert.equal(list.nodes.length, 2)
  assert.equal(list.nodes.every(node => node.online), true)

  const [resultA, resultB] = await Promise.all([
    plugin.runTool('remote_shell', { node_id: nodeA.helloOk.node_id, action: 'exec', shell_id: 'shell_A_1', command: 'a' }),
    plugin.runTool('remote_fs', { node_id: nodeB.helloOk.node_id, action: 'read', path: 'C:\\b.txt' }),
  ])
  assert.equal(resultA.output, 'A: a')
  assert.equal(resultB.data, 'B file contents')

  // Browser screenshot → attachment block.
  const browserShot = await plugin.runTool('remote_browser', {
    node_id: nodeA.helloOk.node_id,
    action: 'screenshot',
    tab_id: 7,
    format: 'jpeg',
  })
  assert.equal(browserShot.ok, true)
  assert.equal('data_b64' in browserShot, false, 'base64 bytes are not leaked into the tool value')
  assert.equal(browserShot.attachment.mediaType, 'image/png')
  assert.equal(browserShot.attachment.bytes, attachments.saved.at(-1).data.byteLength)
  assert.equal(browserShot.tab_id, 7)
  const browserBlocks = plugin.tools.get('remote_browser').output.render({}, browserShot)
  assert.equal(browserBlocks[0].type, 'image')
  assert.equal(browserBlocks[0].attachment.attachmentId, browserShot.attachment.attachmentId)
  assert.equal(browserBlocks[1].type, 'text')
  assertLossless(browserShot, 'remote_browser screenshot')

  // Desktop screenshot → attachment block.
  const desktopShot = await plugin.runTool('remote_desktop_screenshot', { node_id: nodeB.helloOk.node_id })
  assert.equal(desktopShot.ok, true)
  assert.equal('data_b64' in desktopShot, false)
  assert.equal(desktopShot.attachment.mediaType, 'image/png')
  assert.equal(desktopShot.session_locked, false)
  const desktopBlocks = plugin.tools.get('remote_desktop_screenshot').output.render({}, desktopShot)
  assert.equal(desktopBlocks[0].type, 'image')
  assert.match(desktopBlocks[1].text, /Desktop screenshot/)
  assertLossless(desktopShot, 'remote_desktop_screenshot')
})

test('remote_file_transfer moves binary files without exposing content', async t => {
  const temp = await makeTempDir()
  t.after(() => temp.cleanup())
  const plugin = await startPlugin({ temp, attachments: createFakeAttachments() })
  t.after(() => plugin.close())
  const paired = await pairAndConnect(plugin, { label: 'T', nodeRunId: 'run_transfer' })
  t.after(() => paired.node.close())
  const nodeId = paired.helloOk.node_id
  const transferNode = createFakeTransferNode()
  transferNode.handle = transferNode.handle.bind(transferNode)
  paired.node.requestHandler = request => {
    try {
      return okResult(request.request_id, transferNode.handle(request.op, request.params ?? {}))
    } catch (error) {
      return errorResult(request.request_id, error.code ?? 'internal', error.message)
    }
  }

  const pushBytes = randomBytes(300000)
  const pushPath = path.join(temp.dir, 'push-source.bin')
  await writeFile(pushPath, pushBytes)
  const pushed = await plugin.runTool('remote_file_transfer', {
    node_id: nodeId,
    action: 'push',
    local_path: 'push-source.bin',
    remote_path: 'C:\\remote\\push.bin',
  })
  assert.equal(pushed.ok, true)
  assert.equal(pushed.status, 'completed')
  assert.equal(pushed.size, pushBytes.length)
  assert.match(pushed.sha256, /^[0-9a-f]{64}$/)
  assert.equal('data_b64' in pushed, false)
  assert.deepEqual(transferNode.remoteBytes, pushBytes, 'the node received the exact bytes')

  const pullBytes = randomBytes(280001)
  transferNode.pullBytes = pullBytes
  const pullName = 'pulled.bin'
  const pulled = await plugin.runTool('remote_file_transfer', {
    node_id: nodeId,
    action: 'pull',
    remote_path: 'C:\\remote\\pull.bin',
    local_path: pullName,
  })
  assert.equal(pulled.ok, true)
  assert.equal(pulled.status, 'completed')
  assert.equal('data_b64' in pulled, false)
  assert.deepEqual(await readFile(path.join(temp.dir, pullName)), pullBytes)

  const status = await plugin.runTool('remote_file_transfer', {
    node_id: nodeId,
    action: 'status',
    transfer_id: pulled.transfer_id,
  })
  assert.equal(status.ok, true)
  assert.equal(status.status, 'completed')
  assert.equal(status.transfer_id, pulled.transfer_id)

  // The tool output is metadata only: no chunk payload may be rendered.
  const rendered = plugin.tools.get('remote_file_transfer').output.render({}, pulled)
  assert.equal(rendered.length, 1)
  assert.equal(rendered[0].type, 'text')
  assert.equal(rendered[0].text.includes(pullBytes.toString('base64').slice(0, 32)), false)
})

test('structured @node selection targets tools and rejects conflicts', async t => {
  const temp = await makeTempDir()
  t.after(() => temp.cleanup())
  const plugin = await startPlugin({ temp, attachments: createFakeAttachments() })
  t.after(() => plugin.close())
  const nodeA = await pairAndConnect(plugin, { label: 'A', nodeRunId: 'run_ref_A' })
  const nodeB = await pairAndConnect(plugin, { label: 'B', nodeRunId: 'run_ref_B' })
  t.after(() => nodeA.node.close())
  t.after(() => nodeB.node.close())
  const idA = nodeA.helloOk.node_id
  const idB = nodeB.helloOk.node_id

  const direct = {
    id: 'msg_direct_1',
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: `inspect ${formatRemoteNodeReference({ nodeId: idA, label: 'FAKE-A' })}` }],
  }
  const decision = await plugin.fake.ctx.emit('agent/pre-step', {
    turn: 1,
    step: 1,
    signal: new AbortController().signal,
  }, async () => ({ kind: 'enter', messages: [direct] }))
  assert.equal(decision.kind, 'enter')
  assert.equal(decision.messages.length, 2)
  assert.equal(decision.messages[1].source.kind, 'remote-nodes')

  // A later tool step in the same turn still inherits the user's choice.
  const events = [
    { type: 'user/message', data: decision.messages[1] },
    { type: 'tool/call', data: { turn: 1, step: 2, callId: 'call_ref_1', name: 'remote_node_status' } },
  ]
  const selected = await plugin.runTool('remote_node_status', {}, { events, callId: 'call_ref_1' })
  assert.equal(selected.ok, true)
  assert.equal(selected.node_id, idA)
  await assert.rejects(
    plugin.runTool('remote_node_status', { node_id: idB }, { events, callId: 'call_ref_1' }),
    error => error?.code === 'node_selection_conflict',
  )

  // Multiple references never pick a default. An explicit id in the referenced
  // set remains valid.
  const directMulti = {
    ...direct,
    id: 'msg_direct_2',
    content: [{
      type: 'text',
      text: `${formatRemoteNodeReference({ nodeId: idA, label: 'FAKE-A' })} `
        + `${formatRemoteNodeReference({ nodeId: idB, label: 'FAKE-B' })}`,
    }],
  }
  const multiDecision = await plugin.fake.ctx.emit('agent/pre-step', {
    turn: 2,
    step: 1,
    signal: new AbortController().signal,
  }, async () => ({ kind: 'enter', messages: [directMulti] }))
  const multiEvents = [
    { type: 'user/message', data: multiDecision.messages[1] },
    { type: 'tool/call', data: { turn: 2, step: 1, callId: 'call_ref_2', name: 'remote_node_status' } },
  ]
  await assert.rejects(
    plugin.runTool('remote_node_status', {}, { events: multiEvents, callId: 'call_ref_2' }),
    error => error?.code === 'node_selection_ambiguous',
  )
  const explicit = await plugin.runTool('remote_node_status', { node_id: idB }, {
    events: multiEvents,
    callId: 'call_ref_2',
  })
  assert.equal(explicit.node_id, idB)

  // A new turn without a structured reference does not inherit turn 1.
  const noRefEvents = [
    { type: 'tool/call', data: { turn: 3, step: 1, callId: 'call_ref_3', name: 'remote_node_status' } },
  ]
  await assert.rejects(
    plugin.runTool('remote_node_status', {}, { events: noRefEvents, callId: 'call_ref_3' }),
    error => error?.code === 'node_selection_required',
  )
})

test('remote_file_transfer rejects an older node before sending any op', async t => {
  const temp = await makeTempDir()
  t.after(() => temp.cleanup())
  const plugin = await startPlugin({ temp, attachments: createFakeAttachments() })
  t.after(() => plugin.close())
  const paired = await pairAndConnect(plugin, {
    label: 'OLD',
    nodeRunId: 'run_old',
    capabilities: ['shell', 'fs', 'browser', 'desktop'],
  })
  t.after(() => paired.node.close())
  let requests = 0
  paired.node.requestHandler = request => {
    requests += 1
    return okResult(request.request_id, {})
  }
  await assert.rejects(
    plugin.runTool('remote_file_transfer', {
      node_id: paired.helloOk.node_id,
      action: 'pull',
      remote_path: 'C:\\remote\\old.bin',
      local_path: 'old.bin',
    }),
    /does not support file transfer/,
  )
  assert.equal(requests, 0)
})

test('unknown and offline nodes throw; aborted execution throws', async t => {
  const temp = await makeTempDir()
  t.after(() => temp.cleanup())
  const plugin = await startPlugin({ temp, attachments: createFakeAttachments() })
  t.after(() => plugin.close())

  await assert.rejects(
    plugin.runTool('remote_node_status', { node_id: 'node_ffffffffffffffff' }),
    /unknown node/,
  )
  await assert.rejects(
    plugin.runTool('remote_shell', { node_id: 'node_ffffffffffffffff', action: 'list' }),
    /unknown node/,
  )

  const paired = await pairAndConnect(plugin, { label: 'A' })
  const nodeId = paired.helloOk.node_id
  await paired.node.close()
  await waitFor(async () => {
    try {
      const status = await plugin.runTool('remote_node_status', { node_id: nodeId })
      return status.online === false
    } catch {
      return false
    }
  }, { label: 'node offline' })
  await assert.rejects(
    plugin.runTool('remote_shell', { node_id: nodeId, action: 'list' }),
    /not connected/,
  )

  // An already-aborted DSH signal surfaces as a tool failure.
  const paired2 = await pairAndConnect(plugin, { label: 'C', nodeRunId: 'run_C' })
  t.after(() => paired2.node.close())
  const aborted = new AbortController()
  aborted.abort()
  await assert.rejects(
    plugin.runTool('remote_shell', { node_id: paired2.helloOk.node_id, action: 'list' }, { execSignal: aborted.signal }),
    /cancel/,
  )

  // Invalid arguments are reported before anything reaches the node.
  await assert.rejects(
    plugin.runTool('remote_shell', { node_id: paired2.helloOk.node_id, action: 'exec', shell_id: 'x' }),
    /requires "command"/,
  )
  await assert.rejects(
    plugin.runTool('remote_shell', { node_id: paired2.helloOk.node_id, action: 'nope' }),
    /action "nope"|must be one of/,
  )
  await assert.rejects(
    plugin.runTool('remote_shell', {
      node_id: paired2.helloOk.node_id,
      action: 'list',
      dsh_session_id: 'forged',
    }),
    /unknown parameter/,
  )
})

test('pairing, rename, delete through the admin tool', async t => {
  const temp = await makeTempDir()
  t.after(() => temp.cleanup())
  const plugin = await startPlugin({ temp, attachments: createFakeAttachments() })
  t.after(() => plugin.close())

  const paired = await pairAndConnect(plugin, { label: 'A' })
  const nodeId = paired.helloOk.node_id
  t.after(() => paired.node.close())

  const renamed = await plugin.runTool('remote_node_admin', { action: 'rename', node_id: nodeId, name: 'Desk PC' })
  assert.deepEqual({ ok: renamed.ok, node_id: renamed.node_id, name: renamed.name }, { ok: true, node_id: nodeId, name: 'Desk PC' })

  const deleted = await plugin.runTool('remote_node_admin', { action: 'delete', node_id: nodeId })
  assert.equal(deleted.ok, true)
  assert.equal(deleted.deleted, true)
  assert.equal(deleted.was_online, true)
  const notify = await paired.node.nextType('notify')
  assert.equal(notify.kind, 'pairing_revoked')
  await paired.node.closed
  assert.equal(paired.node.closeEvent.code, 1008)

  const list = await plugin.runTool('remote_node_list', {})
  assert.deepEqual(list.nodes, [], 'the registry row is deleted, not archived')
  const status = await assert.rejects(
    plugin.runTool('remote_node_status', { node_id: nodeId }),
    /unknown node/,
  )
  assert.equal(status, undefined)
  await assert.rejects(
    plugin.runTool('remote_shell', { node_id: nodeId, action: 'list' }),
    /unknown node/,
  )

  const another = await pairAndConnect(plugin, { label: 'B' })
  t.after(() => another.node.close())
  const after = await plugin.runTool('remote_node_list', {})
  assert.equal(after.nodes.length, 1, 'other nodes keep working after a delete')
  assert.equal(after.nodes[0].node_id, another.helloOk.node_id)
})

test('reconnect probe replay is visible through a tool call', async t => {
  const temp = await makeTempDir()
  t.after(() => temp.cleanup())
  const plugin = await startPlugin({ temp, attachments: createFakeAttachments(), reconnectGraceMs: 5000 })
  t.after(() => plugin.close())

  const paired = await pairAndConnect(plugin, { label: 'A', nodeRunId: 'run_probe' })
  const nodeId = paired.helloOk.node_id
  const token = paired.helloOk.token
  const instanceId = paired.helloOk.instance_id

  let heldRequest = null
  paired.node.requestHandler = request => new Promise(resolve => {
    heldRequest = { request, resolve }
  })
  const toolCall = plugin.runTool('remote_shell', {
    node_id: nodeId,
    action: 'exec',
    shell_id: 'shell_probe',
    command: 'slow',
  })
  await waitFor(() => heldRequest !== null, { label: 'tool request delivered' })
  const requestId = heldRequest.request.request_id

  // Disconnect the node while the tool call is pending.
  await paired.node.close()
  await delay(50)

  // Reconnect with the same credentials/run id; the host probes the cached result.
  const reconnect = await TestNode.connect(plugin.url)
  t.after(() => reconnect.close())
  const helloOk = await reconnect.helloRegister({
    nodeId,
    token,
    instanceId,
    nodeRunId: 'run_probe',
  })
  assert.equal(helloOk.type, 'hello_ok')
  const probe = await reconnect.nextType('probe')
  assert.deepEqual(probe.request_ids, [requestId])
  reconnect.send({
    v: 1,
    type: 'probe_result',
    results: [okResult(requestId, { request_id: 'exec_cached', status: 'completed', exit_code: 0, output: 'A: slow (cached)' })],
    unknown: [],
  })
  const outcome = await toolCall
  assert.equal(outcome.ok, true)
  assert.equal(outcome.output, 'A: slow (cached)')
  assert.equal(outcome.status, 'completed')
})

test('image helpers degrade gracefully when attachments are unavailable', async () => {
  const result = await saveImageAttachment({ get: () => undefined }, { dataB64: TINY_PNG_B64, mediaType: 'image/png' })
  assert.equal(result.ok, false)
  assert.match(result.reason, /unavailable/)
  const value = { node_id: 'node_x', ok: true, attachment: undefined, image_unavailable: true, image_error: result.reason }
  const blocks = renderImageValue(value, `Desktop screenshot: image unavailable (${result.reason})`)
  assert.equal(blocks[0].type, 'text')
  assert.match(blocks[0].text, /image unavailable/i)

  // Invalid base64 is rejected without throwing.
  const invalid = await saveImageAttachment(createFakeContext({ attachments: createFakeAttachments() }).ctx, {
    dataB64: 'not base64!!',
    mediaType: 'image/png',
  })
  assert.equal(invalid.ok, false)
})

test('unloading the plugin disposes the channel and flushes state', async t => {
  const temp = await makeTempDir()
  t.after(() => temp.cleanup())
  const plugin = await startPlugin({ temp, attachments: createFakeAttachments() })
  t.after(() => plugin.close())
  const paired = await pairAndConnect(plugin, { label: 'A' })
  const nodeClosed = paired.node.closed
  await plugin.fake.disposeAll()
  const closed = await nodeClosed
  assert.equal(closed.code, 1001)
  assert.equal(plugin.tools.size, 0, 'tools are unregistered on unload')

  const state = JSON.parse(await readFile(path.join(temp.dir, 'state.json'), 'utf8'))
  assert.equal(Object.keys(state.nodes).length, 1)
  const raw = JSON.stringify(state)
  assert.equal(raw.includes(paired.helloOk.token), false, 'state file holds only the token hash')
})

test('default state file path is used when config omits stateFile', async t => {
  const temp = await makeTempDir()
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = temp.dir
  t.after(async () => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await temp.cleanup()
  })
  const fake = createFakeContext({ attachments: createFakeAttachments() })
  apply(fake.ctx, { channelPath: '/custom/channel' })
  const route = fake.upgrades.get('/custom/channel')
  assert.ok(route)
  const routeServer = await startRouteServer(route)
  t.after(async () => {
    await fake.disposeAll()
    await routeServer.close()
  })
  const pairing = await fake.tools.get('remote_node_admin').execute(
    { action: 'pair_begin' },
    { agent: { id: 'sess_1' }, signal: new AbortController().signal },
  )
  const node = await TestNode.connect(routeServer.url)
  t.after(() => node.close())
  node.requestHandler = responderAsHandler(createFakeNodeResponder('A'))
  await node.helloPair({ pairingCode: pairing.pairing_code, nodeRunId: 'run_A' })
  await waitFor(async () => {
    try {
      const text = await readFile(path.join(temp.dir, 'remote-nodes', 'state.json'), 'utf8')
      return text.includes('nodes')
    } catch {
      return false
    }
  }, { label: 'state persisted under DSH_HOME' })
})

test('createRemoteTools rejects a missing controller', () => {
  assert.throws(() => createRemoteTools({ controller: undefined, ctx: {} }), /Controller/)
  assert.equal(REMOTE_TOOL_NAMES.length, 11)
})

test('terminal profiles are reported and a PowerShell shell opens with its dialect', async t => {
  const temp = await makeTempDir()
  t.after(() => temp.cleanup())
  const plugin = await startPlugin({ temp, attachments: createFakeAttachments() })
  t.after(() => plugin.close())

  const terminal = {
    profile_id: 'powershell-5.1',
    type: 'powershell',
    variant: 'windows-powershell',
    label: 'Windows PowerShell 5.1',
    version: '5.1.19041.7802',
  }
  const paired = await pairAndConnect(plugin, {
    label: 'PS',
    app: 'DshRemoteNode/1.2.0',
    terminal,
    terminals: [{ type: 'cmd' }, terminal],
    features: ['terminal.profiles.v1'],
  })
  t.after(() => paired.node.close())
  const nodeId = paired.helloOk.node_id

  paired.node.requestHandler = responderAsHandler((op, params) => {
    if (op === 'shell.open') {
      return {
        shell_id: 'shell_PS_1',
        cwd: 'C:\\Users\\fake',
        title: 'powershell',
        shell_kind: 'powershell',
        terminal,
      }
    }
    return createFakeNodeResponder('PS')(op, params)
  })

  const list = await plugin.runTool('remote_node_list', {})
  const node = list.nodes.find(entry => entry.node_id === nodeId)
  assert.equal(node.terminal.type, 'powershell')
  assert.equal(node.terminal.version, '5.1.19041.7802')
  assert.equal(node.compatibility.supported_features.includes('terminal.profiles.v1'), true)
  assert.equal(node.compatibility.unsupported_features.some(entry => entry.feature === 'terminal.profiles.v1'), false)
  const rendered = plugin.tools.get('remote_node_list').output.render({}, list)
  assert.match(rendered[0].text, /terminal powershell 5\.1\.19041\.7802/)

  const opened = await plugin.runTool('remote_shell', { node_id: nodeId, action: 'open' })
  assert.equal(opened.ok, true)
  assert.equal(opened.shell_kind, 'powershell')
  assert.equal(opened.terminal.type, 'powershell')
  assert.equal(opened.terminal.version, '5.1.19041.7802')
})

test('an unsupported terminal type is refused before opening a shell', async t => {
  const temp = await makeTempDir()
  t.after(() => temp.cleanup())
  const plugin = await startPlugin({ temp, attachments: createFakeAttachments() })
  t.after(() => plugin.close())

  const paired = await pairAndConnect(plugin, {
    label: 'BASH',
    app: 'DshRemoteNode/1.2.0',
    terminal: { type: 'bash', label: 'Git Bash' },
    features: ['terminal.profiles.v1'],
  })
  t.after(() => paired.node.close())
  const nodeId = paired.helloOk.node_id

  let opened = 0
  paired.node.requestHandler = responderAsHandler((op, params) => {
    if (op === 'shell.open') opened += 1
    return createFakeNodeResponder('BASH')(op, params)
  })

  await assert.rejects(
    plugin.runTool('remote_shell', { node_id: nodeId, action: 'open' }),
    /unsupported terminal type "bash"/,
  )
  assert.equal(opened, 0, 'no shell.open request is sent for an unsupported dialect')
})
