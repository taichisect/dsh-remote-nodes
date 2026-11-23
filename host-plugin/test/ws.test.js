/**
 * RFC 6455 server tests: handshake, masked client frames, server frames,
 * 7/16/64-bit payload lengths, fragmentation, ping/pong, close handshake,
 * bounds and disposal.
 *
 * Raw clients are used wherever a well-behaved WebSocket client would refuse to
 * produce the malicious input (unmasked frames, reserved bits, invalid UTF-8).
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import {
  UpgradeServer,
  acceptKey,
  encodeFrame,
  OPCODE,
  CLOSE,
  validateUpgradeRequest,
} from '../lib/ws.js'
import {
  RawWebSocketClient,
  waitFor,
} from './helpers/ws-client.mjs'

/** Start a local HTTP server whose upgrade route is handled by lib/ws.js. */
async function startEchoHost({ maxMessageBytes } = {}) {
  const wsServer = new UpgradeServer({ maxMessageBytes })
  const connections = []
  const server = http.createServer((_req, res) => {
    res.writeHead(400, { 'content-type': 'text/plain' })
    res.end('upgrade only')
  })
  server.on('upgrade', (req, socket, head) => {
    const connection = wsServer.handleUpgrade(req, socket, head)
    if (connection === null) return
    connections.push(connection)
    connection.on('message', text => {
      void connection.send(text)
    })
    connection.on('binary', () => {
      connection.close(CLOSE.UNSUPPORTED_DATA, 'binary frames are not used')
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    port: server.address().port,
    wsServer,
    connections,
    async close() {
      wsServer.closeAll()
      server.closeAllConnections?.()
      await new Promise(resolve => server.close(resolve))
    },
  }
}

test('encodeFrame produces RFC 6455 headers for 7/16/64-bit payloads', () => {
  const small = encodeFrame(OPCODE.TEXT, Buffer.from('hello'))
  assert.equal(small[0], 0x81)
  assert.equal(small[1], 5)
  assert.equal(small.length, 7)

  const medium = encodeFrame(OPCODE.TEXT, Buffer.alloc(126, 0x61))
  assert.equal(medium[0], 0x81)
  assert.equal(medium[1], 126)
  assert.equal(medium.readUInt16BE(2), 126)
  assert.equal(medium.length, 4 + 126)

  const large = encodeFrame(OPCODE.TEXT, Buffer.alloc(70000, 0x62))
  assert.equal(large[1], 127)
  assert.equal(Number(large.readBigUInt64BE(2)), 70000)
  assert.equal(large.length, 10 + 70000)
})

test('encodeFrame masks client frames and unmask restores the payload', () => {
  const maskKey = Buffer.from([0x11, 0x22, 0x33, 0x44])
  const frame = encodeFrame(OPCODE.TEXT, Buffer.from('masked payload'), { mask: true, maskKey })
  assert.equal(frame[1] & 0x80, 0x80)
  assert.equal(frame[1] & 0x7f, 14)
  assert.deepEqual(frame.subarray(2, 6), maskKey)
  const masked = frame.subarray(6)
  const unmasked = Buffer.alloc(masked.length)
  for (let index = 0; index < masked.length; index += 1) unmasked[index] = masked[index] ^ maskKey[index & 3]
  assert.equal(unmasked.toString('utf8'), 'masked payload')
})

test('handshake computes Sec-WebSocket-Accept and rejects bad requests', async () => {
  const host = await startEchoHost()
  try {
    const client = await RawWebSocketClient.connect({ port: host.port })
    const handshake = client.handshake
    assert.equal(handshake.statusCode, 101)
    assert.equal(handshake.headers['sec-websocket-accept'], acceptKey(client.key))
    assert.equal(handshake.headers.upgrade.toLowerCase(), 'websocket')
    await client.close()

    // Missing Upgrade header: the HTTP server answers 400.
    const rejected = await RawWebSocketClient.connect({ port: host.port, omitUpgrade: true })
    assert.equal(rejected.handshake.statusCode, 400)
    rejected.destroy()

    // Wrong version: webserver-level validation answers with an HTTP error.
    const badVersion = await RawWebSocketClient.connect({ port: host.port, version: '12' })
    assert.notEqual(badVersion.handshake.statusCode, 101)
    badVersion.destroy()
  } finally {
    await host.close()
  }
})

test('validateUpgradeRequest rejects malformed upgrade requests', () => {
  const base = {
    method: 'GET',
    headers: {
      upgrade: 'websocket',
      connection: 'Upgrade',
      'sec-websocket-version': '13',
      'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
    },
  }
  assert.equal(validateUpgradeRequest(base).ok, true)
  assert.equal(validateUpgradeRequest({ ...base, method: 'POST' }).ok, false)
  assert.equal(validateUpgradeRequest({ ...base, headers: { ...base.headers, upgrade: 'h2c' } }).ok, false)
  assert.equal(validateUpgradeRequest({ ...base, headers: { ...base.headers, 'sec-websocket-version': '8' } }).ok, false)
  assert.equal(validateUpgradeRequest({ ...base, headers: { ...base.headers, 'sec-websocket-key': '' } }).ok, false)
})

test('echoes small, 16-bit and 64-bit length payloads', async () => {
  const host = await startEchoHost()
  try {
    const client = await RawWebSocketClient.connect({ port: host.port })
    for (const text of ['hello', 'x'.repeat(300), 'y'.repeat(70000)]) {
      client.sendText(text)
      const frame = await client.nextFrame(10000)
      assert.equal(frame.opcode, OPCODE.TEXT)
      assert.equal(frame.payload.toString('utf8'), text)
    }
    await client.close()
  } finally {
    await host.close()
  }
})

test('handles a frame delivered in the upgrade head bytes', async () => {
  const host = await startEchoHost()
  try {
    const firstFrame = encodeFrame(OPCODE.TEXT, Buffer.from('head frame'), { mask: true })
    const client = await RawWebSocketClient.connect({ port: host.port, firstFrame })
    assert.equal(client.handshake.statusCode, 101)
    const frame = await client.nextFrame()
    assert.equal(frame.payload.toString('utf8'), 'head frame')
    await client.close()
  } finally {
    await host.close()
  }
})

test('reassembles a fragmented message with an interleaved ping', async () => {
  const host = await startEchoHost()
  try {
    const client = await RawWebSocketClient.connect({ port: host.port })
    client.sendFrame(OPCODE.TEXT, Buffer.from('hello '), { fin: false })
    client.sendFrame(OPCODE.CONTINUATION, Buffer.from('frag'), { fin: false })
    client.sendFrame(OPCODE.PING, Buffer.from('ping-payload'))
    client.sendFrame(OPCODE.CONTINUATION, Buffer.from('ment'), { fin: true })

    const pong = await client.nextFrame()
    assert.equal(pong.opcode, OPCODE.PONG)
    assert.equal(pong.payload.toString('utf8'), 'ping-payload')

    const message = await client.nextFrame()
    assert.equal(message.opcode, OPCODE.TEXT)
    assert.equal(message.payload.toString('utf8'), 'hello fragment')
    await client.close()
  } finally {
    await host.close()
  }
})

test('replies to ping frames and ignores unsolicited pong frames', async () => {
  const host = await startEchoHost()
  try {
    const client = await RawWebSocketClient.connect({ port: host.port })
    client.sendFrame(OPCODE.PING, Buffer.from('abc'))
    const pong = await client.nextFrame()
    assert.equal(pong.opcode, OPCODE.PONG)
    assert.equal(pong.payload.toString('utf8'), 'abc')

    client.sendFrame(OPCODE.PONG, Buffer.from('unsolicited'))
    client.sendText('still alive')
    const echo = await client.nextFrame()
    assert.equal(echo.payload.toString('utf8'), 'still alive')
    await client.close()
  } finally {
    await host.close()
  }
})

test('closes with 1002 on unmasked client frames and reserved bits', async () => {
  const host = await startEchoHost()
  try {
    const unmasked = await RawWebSocketClient.connect({ port: host.port })
    unmasked.sendFrame(OPCODE.TEXT, Buffer.from('unmasked'), { mask: false })
    const closeFrame = await unmasked.nextFrame()
    assert.equal(closeFrame.opcode, OPCODE.CLOSE)
    assert.equal(closeFrame.payload.readUInt16BE(0), CLOSE.PROTOCOL_ERROR)
    unmasked.destroy()

    const rsv = await RawWebSocketClient.connect({ port: host.port })
    const frame = encodeFrame(OPCODE.TEXT, Buffer.from('rsv'), { mask: true })
    frame[0] |= 0x40
    rsv.sendRaw(frame)
    const rsvClose = await rsv.nextFrame()
    assert.equal(rsvClose.opcode, OPCODE.CLOSE)
    assert.equal(rsvClose.payload.readUInt16BE(0), CLOSE.PROTOCOL_ERROR)
    rsv.destroy()
  } finally {
    await host.close()
  }
})

test('closes with 1007 on invalid UTF-8 text', async () => {
  const host = await startEchoHost()
  try {
    const client = await RawWebSocketClient.connect({ port: host.port })
    client.sendFrame(OPCODE.TEXT, Buffer.from([0xc3, 0x28]))
    const closeFrame = await client.nextFrame()
    assert.equal(closeFrame.opcode, OPCODE.CLOSE)
    assert.equal(closeFrame.payload.readUInt16BE(0), CLOSE.INVALID_PAYLOAD)
    client.destroy()
  } finally {
    await host.close()
  }
})

test('closes with 1009 when a frame exceeds the 1 MiB message cap', async () => {
  const host = await startEchoHost()
  try {
    const client = await RawWebSocketClient.connect({ port: host.port })
    client.sendFrame(OPCODE.TEXT, Buffer.alloc(1024 * 1024 + 1, 0x61))
    const closeFrame = await client.nextFrame(10000)
    assert.equal(closeFrame.opcode, OPCODE.CLOSE)
    assert.equal(closeFrame.payload.readUInt16BE(0), CLOSE.TOO_LARGE)
    client.destroy()
  } finally {
    await host.close()
  }
})

test('closes with 1002 when fragment sizes exceed the cap', async () => {
  const host = await startEchoHost({ maxMessageBytes: 1024 })
  try {
    const client = await RawWebSocketClient.connect({ port: host.port })
    client.sendFrame(OPCODE.TEXT, Buffer.alloc(800, 0x61), { fin: false })
    client.sendFrame(OPCODE.CONTINUATION, Buffer.alloc(800, 0x61), { fin: true })
    const closeFrame = await client.nextFrame()
    assert.equal(closeFrame.opcode, OPCODE.CLOSE)
    assert.equal(closeFrame.payload.readUInt16BE(0), CLOSE.TOO_LARGE)
    client.destroy()
  } finally {
    await host.close()
  }
})

test('completes the closing handshake from both directions', async () => {
  const host = await startEchoHost()
  try {
    const client = await RawWebSocketClient.connect({ port: host.port })
    assert.equal(host.connections.length, 1)
    const serverConnection = host.connections[0]
    const serverClosed = new Promise(resolve => serverConnection.once('close', resolve))

    const payload = Buffer.alloc(2 + 3)
    payload.writeUInt16BE(1000, 0)
    payload.write('bye', 2)
    client.sendFrame(OPCODE.CLOSE, payload)
    const echo = await client.nextFrame()
    assert.equal(echo.opcode, OPCODE.CLOSE)
    assert.equal(echo.payload.readUInt16BE(0), 1000)
    const closeInfo = await serverClosed
    assert.equal(closeInfo.code, 1000)
    assert.equal(closeInfo.wasClean, true)
    client.destroy()

    const second = await RawWebSocketClient.connect({ port: host.port })
    const secondServer = host.connections.at(-1)
    const closed = new Promise(resolve => secondServer.once('close', resolve))
    secondServer.close(CLOSE.GOING_AWAY, 'going away')
    const received = await second.nextFrame()
    assert.equal(received.opcode, OPCODE.CLOSE)
    assert.equal(received.payload.readUInt16BE(0), CLOSE.GOING_AWAY)
    // Cooperate with the closing handshake the way a real client does.
    const echoPayload = Buffer.alloc(2)
    echoPayload.writeUInt16BE(CLOSE.GOING_AWAY, 0)
    second.sendFrame(OPCODE.CLOSE, echoPayload)
    assert.equal((await closed).code, CLOSE.GOING_AWAY)
    second.destroy()
  } finally {
    await host.close()
  }
})

test('UpgradeServer.closeAll disposes every tracked socket', async () => {
  const host = await startEchoHost()
  try {
    const clientA = await RawWebSocketClient.connect({ port: host.port })
    const clientB = await RawWebSocketClient.connect({ port: host.port })
    await waitFor(() => host.wsServer.size === 2, { label: 'two live connections' })
    host.wsServer.closeAll()
    for (const client of [clientA, clientB]) {
      const frame = await client.nextFrame()
      assert.equal(frame.opcode, OPCODE.CLOSE)
      assert.equal(frame.payload.readUInt16BE(0), CLOSE.GOING_AWAY)
      client.destroy()
    }
    await waitFor(() => host.wsServer.size === 0, { label: 'connections disposed' })
  } finally {
    await host.close()
  }
})
