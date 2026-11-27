/**
 * Tests for host-plugin/lib/node-refs.js.
 *
 * Everything here is a fake: a fake Cordis `ctx.on`, fake pre-step payloads,
 * fake registry and fake Session event arrays. No DSH service is loaded.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  NODE_REFERENCE_SCHEME,
  REMOTE_NODE_CONTEXT_SUMMARY,
  REMOTE_NODE_SOURCE_KIND,
  REMOTE_NODE_SOURCE_VERSION,
  NodeReferenceError,
  createNodeTargetResolver,
  decodeNodeReferenceUri,
  encodeNodeReferenceUri,
  formatRemoteNodeReference,
  installNodeReferenceContext,
  parseRemoteNodeReferences,
  resolveExplicitTarget,
} from '../lib/node-refs.js'

const NODE_A = 'node_aaaaaaaa'
const NODE_B = 'node_bbbbbbbb'
const NODE_C = 'node_cccccccc'

/** One registry row as the real registry stores it. */
function nodeRow(nodeId, name, extra = {}) {
  return {
    node_id: nodeId,
    name,
    platform: 'windows',
    app_version: '1.0.0',
    capabilities: [],
    created_at_ms: 1,
    last_seen_ms: null,
    last_run_id: null,
    revoked: false,
    revoked_at_ms: null,
    ...extra,
  }
}

/**
 * Fake registry with a controllable readiness promise.
 * `resolveReady()` is a no-op after the first call unless `deferred` is set.
 */
function createRegistry(rows, { deferred = false } = {}) {
  const nodes = new Map(rows.map(row => [row.node_id, row]))
  let resolveReady
  const ready = deferred
    ? new Promise(resolve => { resolveReady = resolve })
    : Promise.resolve()
  return {
    ready,
    resolveReady: () => resolveReady?.(),
    getNode(nodeId) {
      return nodes.get(nodeId)
    },
    delete(nodeId) {
      nodes.delete(nodeId)
    },
    put(row) {
      nodes.set(row.node_id, row)
    },
  }
}

/** Fake Cordis context that records pre-step listeners. */
function createContext() {
  const listeners = []
  return {
    listeners,
    on(event, listener) {
      assert.equal(event, 'agent/pre-step')
      listeners.push(listener)
      return () => {
        const index = listeners.indexOf(listener)
        if (index >= 0) listeners.splice(index, 1)
      }
    },
  }
}

/** Install the module and return its single listener. */
function install({ rows = [], deferred = false } = {}) {
  const ctx = createContext()
  const registry = createRegistry(rows, { deferred })
  installNodeReferenceContext(ctx, { registry, logger: {} })
  assert.equal(ctx.listeners.length, 1)
  return { ctx, registry, listener: ctx.listeners[0] }
}

let messageCounter = 0

/** Build one user message. */
function userMessage(text, { sourceKind = 'user', role = 'user', content } = {}) {
  messageCounter += 1
  return {
    id: `msg_${messageCounter}`,
    role,
    source: { kind: sourceKind },
    content: content ?? [{ type: 'text', text }],
  }
}

/** Build an enter decision. */
function enterDecision(messages, extra = {}) {
  return { kind: 'enter', messages, ...extra }
}

/** Count calls to the `next()` continuation. */
function nextReturning(decision) {
  const next = async () => {
    next.calls += 1
    return decision
  }
  next.calls = 0
  return next
}

/** Run the listener with one explicit turn/step payload. */
async function runPreStep(listener, messages, { turn = 1, step = 1, extra = {} } = {}) {
  const decision = enterDecision(messages, extra)
  const next = nextReturning(decision)
  const result = await listener({ messages, turn, step, signal: new AbortController().signal }, next)
  return { decision, next, result }
}

/** Assert an async rejection carries a stable code. */
async function rejectsWithCode(promise, code) {
  await assert.rejects(promise, error => {
    assert.ok(error instanceof NodeReferenceError)
    assert.equal(error.code, code)
    return true
  })
}

/** Build a `tool/call` Session event. */
function toolCallEvent(turn, step, callId, name = 'remote_shell') {
  return {
    type: 'tool/call',
    seq: 0,
    time: 0,
    data: { turn, step, callId, name, arguments: '{}' },
  }
}

/** Build a `remote-nodes` sourced user/message Session event. */
function nodeContextEvent(turn, step, references) {
  return {
    type: 'user/message',
    seq: 0,
    time: 0,
    data: {
      id: `ctx_${turn}_${step}`,
      role: 'user',
      content: [{ type: 'text', text: 'remote node context' }],
      source: {
        kind: REMOTE_NODE_SOURCE_KIND,
        form: 'notice',
        summary: REMOTE_NODE_CONTEXT_SUMMARY,
        version: REMOTE_NODE_SOURCE_VERSION,
        turn,
        step,
        references: references.map((reference, index) => ({
          nodeId: reference.nodeId,
          label: reference.label ?? reference.nodeId,
          inputIndex: index,
        })),
      },
    },
  }
}

/** Build a tool execution with a fake Session event log. */
function execFor(events, { callId = 'call_1', rootCallId, agentId = 'session_1', session } = {}) {
  return {
    callId,
    rootCallId: rootCallId === undefined ? callId : rootCallId,
    agent: {
      id: agentId,
      session: session ?? { events },
    },
  }
}

// ---------------------------------------------------------------------------
// Canonical codec
// ---------------------------------------------------------------------------

test('encode/decode round-trips the canonical URI', () => {
  const uri = encodeNodeReferenceUri(NODE_A)
  assert.equal(uri, `${NODE_REFERENCE_SCHEME}${NODE_A}`)
  assert.equal(decodeNodeReferenceUri(uri), NODE_A)
})

test('encode rejects malformed node ids', () => {
  for (const nodeId of ['', 'node_', 'node_abc', 'NODE_abcdef', 'node_abc$def', `node_${'a'.repeat(81)}`]) {
    assert.throws(() => encodeNodeReferenceUri(nodeId), error => error.code === 'node_reference_invalid')
  }
})

test('decode rejects foreign schemes and malformed ids', () => {
  for (const uri of [undefined, '', 'dsh-session:abc', 'dsh-remote-node:', 'dsh-remote-node:bad']) {
    assert.throws(() => decodeNodeReferenceUri(uri), error => error.code === 'node_reference_invalid')
  }
})

test('format renders the canonical mention and defaults the label to node_id', () => {
  assert.equal(
    formatRemoteNodeReference({ nodeId: NODE_A }),
    `@[${NODE_A}](dsh-remote-node:${NODE_A})`,
  )
  assert.equal(
    formatRemoteNodeReference({ nodeId: NODE_A, label: 'Office PC' }),
    `@[Office PC](dsh-remote-node:${NODE_A})`,
  )
  assert.equal(
    formatRemoteNodeReference(NODE_A, 'Office PC'),
    `@[Office PC](dsh-remote-node:${NODE_A})`,
  )
})

test('format escapes backslashes and closing brackets in labels', () => {
  const label = 'Desk]top\\A'
  const mention = formatRemoteNodeReference({ nodeId: NODE_A, label })
  assert.equal(mention, `@[Desk\\]top\\\\A](dsh-remote-node:${NODE_A})`)
  assert.deepEqual(parseRemoteNodeReferences(mention).references, [{ nodeId: NODE_A, label }])
})

test('format rejects invalid identities and labels', () => {
  assert.throws(() => formatRemoteNodeReference({ nodeId: 'bad' }), error => error.code === 'node_reference_invalid')
  assert.throws(() => formatRemoteNodeReference({ nodeId: NODE_A, label: 7 }), error => error.code === 'node_reference_invalid')
  assert.throws(() => formatRemoteNodeReference(null), error => error.code === 'node_reference_invalid')
})

test('parse extracts canonical and bare URIs in appearance order and preserves text', () => {
  const text = `first @[Office](dsh-remote-node:${NODE_A}) then dsh-remote-node:${NODE_B} end`
  const parsed = parseRemoteNodeReferences(text)
  assert.equal(parsed.text, text)
  assert.deepEqual(parsed.references, [
    { nodeId: NODE_A, label: 'Office' },
    { nodeId: NODE_B, label: NODE_B },
  ])
})

test('parse returns duplicates in order; deduplication is separate', () => {
  const text = `@[A](dsh-remote-node:${NODE_A}) @[A again](dsh-remote-node:${NODE_A}) dsh-remote-node:${NODE_A}`
  const parsed = parseRemoteNodeReferences(text)
  assert.equal(parsed.references.length, 3)
  assert.deepEqual(parsed.references.map(reference => reference.label), ['A', 'A again', NODE_A])
})

test('parse never matches a plain @name or a foreign scheme', () => {
  const text = 'use @Office PC and @[x](dsh-session:YWJj) and @[y](https://example.test)'
  assert.deepEqual(parseRemoteNodeReferences(text).references, [])
})

test('parse rejects malformed canonical and bare references', () => {
  assert.throws(() => parseRemoteNodeReferences('@[x](dsh-remote-node:bad)'), error => error.code === 'node_reference_invalid')
  assert.throws(() => parseRemoteNodeReferences('dsh-remote-node:bad'), error => error.code === 'node_reference_invalid')
  assert.throws(() => parseRemoteNodeReferences(null), error => error.code === 'node_reference_invalid')
})

// ---------------------------------------------------------------------------
// pre-step listener
// ---------------------------------------------------------------------------

test('pre-step appends one sourced context and preserves the original text', async () => {
  const { listener } = install({
    rows: [nodeRow(NODE_A, 'Office PC'), nodeRow(NODE_B, 'Lab')],
  })
  const text = `run on @[Office PC](dsh-remote-node:${NODE_A}) and @[Lab](dsh-remote-node:${NODE_B})`
  const original = userMessage(text)
  const { decision, next, result } = await runPreStep(listener, [original], {
    turn: 3,
    step: 2,
    extra: { startsRequestSeries: true, assembly: { marker: true } },
  })

  // next() ran exactly once; other decision fields survive the spread.
  assert.equal(next.calls, 1)
  assert.equal(result.kind, 'enter')
  assert.equal(result.startsRequestSeries, true)
  assert.equal(result.assembly, decision.assembly)
  assert.equal(result.messages.length, 2)

  // Original message is untouched, byte for byte.
  assert.equal(result.messages[0], original)
  assert.equal(result.messages[0].content[0].text, text)
  assert.deepEqual(result.messages[0].source, { kind: 'user' })

  const context = result.messages[1]
  assert.equal(context.role, 'user')
  assert.equal(typeof context.id, 'string')
  assert.ok(context.id.length > 0)
  assert.equal(context.content[0].type, 'text')
  assert.ok(context.content[0].text.includes('<remote-node-references>'))

  assert.equal(context.source.kind, REMOTE_NODE_SOURCE_KIND)
  assert.equal(context.source.form, 'notice')
  assert.equal(context.source.summary, REMOTE_NODE_CONTEXT_SUMMARY)
  assert.equal(context.source.version, REMOTE_NODE_SOURCE_VERSION)
  assert.equal(context.source.turn, 3)
  assert.equal(context.source.step, 2)
  assert.deepEqual(context.source.references, [
    { nodeId: NODE_A, label: 'Office PC', inputIndex: 0 },
    { nodeId: NODE_B, label: 'Lab', inputIndex: 1 },
  ])
})

test('pre-step deduplicates by node id in appearance order and accepts bare URIs', async () => {
  const { listener } = install({
    rows: [nodeRow(NODE_A, 'A'), nodeRow(NODE_B, 'B')],
  })
  const text = `dsh-remote-node:${NODE_B} @[first label](dsh-remote-node:${NODE_A}) @[second label](dsh-remote-node:${NODE_A})`
  const { result } = await runPreStep(listener, [userMessage(text)])
  assert.deepEqual(result.messages.at(-1).source.references, [
    { nodeId: NODE_B, label: NODE_B, inputIndex: 0 },
    { nodeId: NODE_A, label: 'first label', inputIndex: 1 },
  ])
})

test('pre-step aggregates references across direct user messages only', async () => {
  const { listener } = install({ rows: [nodeRow(NODE_A, 'A'), nodeRow(NODE_B, 'B')] })
  const first = userMessage(`@[A](dsh-remote-node:${NODE_A})`)
  const injected = userMessage(`@[B](dsh-remote-node:${NODE_B})`, { sourceKind: 'file-change' })
  const second = userMessage(`dsh-remote-node:${NODE_B}`)
  const { result } = await runPreStep(listener, [first, injected, second])

  // Every input message survives in order.
  assert.equal(result.messages.length, 4)
  assert.equal(result.messages[0], first)
  assert.equal(result.messages[1], injected)
  assert.equal(result.messages[2], second)
  assert.deepEqual(result.messages[3].source.references, [
    { nodeId: NODE_A, label: 'A', inputIndex: 0 },
    { nodeId: NODE_B, label: NODE_B, inputIndex: 1 },
  ])
})

test('pre-step ignores non-user roles, non-text blocks and plain @name text', async () => {
  const { listener } = install({ rows: [nodeRow(NODE_A, 'A')] })
  const plain = userMessage('use @A please')
  const nonText = userMessage(undefined, {
    content: [
      { type: 'image', data: 'x', mimeType: 'image/png' },
      { type: 'text', text: `@[A](dsh-remote-node:${NODE_A})` },
    ],
  })
  const assistant = userMessage('x', { role: 'assistant', sourceKind: 'model' })
  const { decision, result } = await runPreStep(listener, [plain, nonText, assistant])
  assert.notEqual(result, decision)
  assert.deepEqual(result.messages.at(-1).source.references, [
    { nodeId: NODE_A, label: 'A', inputIndex: 0 },
  ])

  const onlyPlain = await runPreStep(listener, [userMessage('use @A please')])
  assert.equal(onlyPlain.result, onlyPlain.decision)
})

test('pre-step returns a downstream reject decision unchanged and calls next once', async () => {
  const { listener } = install({ rows: [nodeRow(NODE_A, 'A')] })
  const reject = { kind: 'reject' }
  const next = nextReturning(reject)
  const result = await listener({ turn: 1, step: 1 }, next)
  assert.equal(result, reject)
  assert.equal(next.calls, 1)
})

test('pre-step propagates a next() failure unchanged', async () => {
  const { listener } = install({ rows: [nodeRow(NODE_A, 'A')] })
  const failure = new Error('upstream pre-step failed')
  const next = async () => {
    throw failure
  }
  await assert.rejects(listener({ turn: 1, step: 1 }, next), error => error === failure)
})

test('pre-step awaits registry.ready before getNode validation', async () => {
  const { listener, registry } = install({
    rows: [nodeRow(NODE_A, 'A')],
    deferred: true,
  })
  let getNodeCalls = 0
  const originalGetNode = registry.getNode.bind(registry)
  registry.getNode = nodeId => {
    getNodeCalls += 1
    return originalGetNode(nodeId)
  }

  const promise = listener(
    { turn: 1, step: 1, signal: new AbortController().signal },
    nextReturning(enterDecision([userMessage(`dsh-remote-node:${NODE_A}`)])),
  )
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(getNodeCalls, 0)
  registry.resolveReady()
  const result = await promise
  assert.equal(getNodeCalls, 1)
  assert.equal(result.messages.at(-1).source.references[0].nodeId, NODE_A)
})

test('pre-step rejects an unknown referenced node with a stable code', async () => {
  const { listener } = install({ rows: [] })
  await rejectsWithCode(
    listener(
      { turn: 1, step: 1, signal: new AbortController().signal },
      nextReturning(enterDecision([userMessage(`dsh-remote-node:${NODE_A}`)])),
    ),
    'node_reference_unknown',
  )
})

test('pre-step rejects a revoked referenced node with a stable code', async () => {
  const { listener } = install({
    rows: [nodeRow(NODE_A, 'A', { revoked: true, revoked_at_ms: 42 })],
  })
  await rejectsWithCode(
    listener(
      { turn: 1, step: 1, signal: new AbortController().signal },
      nextReturning(enterDecision([userMessage(`dsh-remote-node:${NODE_A}`)])),
    ),
    'node_reference_revoked',
  )
})

test('pre-step rejects a node deleted after the mention was queued', async () => {
  const { listener, registry } = install({ rows: [nodeRow(NODE_A, 'A')] })
  registry.delete(NODE_A)
  await rejectsWithCode(
    listener(
      { turn: 1, step: 1, signal: new AbortController().signal },
      nextReturning(enterDecision([userMessage(`dsh-remote-node:${NODE_A}`)])),
    ),
    'node_reference_unknown',
  )
})

test('pre-step keeps a renamed node binding by id and leaves the stale label alone', async () => {
  const { listener, registry } = install({ rows: [nodeRow(NODE_A, 'Old name')] })
  registry.put(nodeRow(NODE_A, 'New name'))
  const { result } = await runPreStep(listener, [userMessage(`@[Old name](dsh-remote-node:${NODE_A})`)])
  assert.deepEqual(result.messages.at(-1).source.references, [
    { nodeId: NODE_A, label: 'Old name', inputIndex: 0 },
  ])
})

test('pre-step distinguishes duplicate display names by node id', async () => {
  const { listener } = install({
    rows: [nodeRow(NODE_A, 'Workstation'), nodeRow(NODE_B, 'Workstation')],
  })
  const text = `@[Workstation](dsh-remote-node:${NODE_A}) @[Workstation](dsh-remote-node:${NODE_B})`
  const { result } = await runPreStep(listener, [userMessage(text)])
  assert.deepEqual(result.messages.at(-1).source.references.map(reference => reference.nodeId), [NODE_A, NODE_B])
})

test('pre-step does not fabricate turn/step when the payload lacks them', async () => {
  const { listener } = install({ rows: [nodeRow(NODE_A, 'A')] })
  const decision = enterDecision([userMessage(`dsh-remote-node:${NODE_A}`)])
  const next = nextReturning(decision)
  const result = await listener({ messages: decision.messages }, next)
  assert.equal(result, decision)
  assert.equal(next.calls, 1)
})

test('pre-step returns the same decision when there is nothing to record', async () => {
  const { listener } = install({ rows: [] })
  const first = await runPreStep(listener, [userMessage('hello')])
  assert.equal(first.result, first.decision)
  const second = await runPreStep(listener, [])
  assert.equal(second.result, second.decision)
})

// ---------------------------------------------------------------------------
// target resolver
// ---------------------------------------------------------------------------

test('resolver fills an omitted node_id from exactly one reference', async () => {
  const resolver = createNodeTargetResolver()
  const events = [
    toolCallEvent(1, 1, 'call_1'),
    nodeContextEvent(1, 1, [{ nodeId: NODE_A, label: 'Office PC' }]),
  ]
  const result = await resolver.resolve(execFor(events), {})
  assert.equal(result.nodeId, NODE_A)
  assert.equal(result.source, 'reference')
  assert.equal(result.label, 'Office PC')
  assert.deepEqual(result.ids, [NODE_A])
  assert.deepEqual(result.labels, ['Office PC'])
})

test('resolver accepts an explicit node_id equal to the only reference', async () => {
  const resolver = createNodeTargetResolver()
  const events = [
    toolCallEvent(4, 2, 'call_1'),
    nodeContextEvent(4, 2, [{ nodeId: NODE_A, label: 'A' }]),
  ]
  const result = await resolver.resolve(execFor(events), { node_id: NODE_A })
  assert.equal(result.nodeId, NODE_A)
  assert.equal(result.source, 'explicit')
})

test('resolver rejects an explicit node_id that conflicts with the only reference', async () => {
  const resolver = createNodeTargetResolver()
  const events = [
    toolCallEvent(1, 1, 'call_1'),
    nodeContextEvent(1, 1, [{ nodeId: NODE_A, label: 'A' }]),
  ]
  await rejectsWithCode(resolver.resolve(execFor(events), { node_id: NODE_B }), 'node_selection_conflict')
})

test('resolver rejects omitted node_id when multiple nodes are referenced', async () => {
  const resolver = createNodeTargetResolver()
  const events = [
    toolCallEvent(1, 1, 'call_1'),
    nodeContextEvent(1, 1, [
      { nodeId: NODE_A, label: 'A' },
      { nodeId: NODE_B, label: 'B' },
    ]),
  ]
  await rejectsWithCode(resolver.resolve(execFor(events), {}), 'node_selection_ambiguous')
})

test('resolver accepts an explicit node_id inside a multiple-node selection', async () => {
  const resolver = createNodeTargetResolver()
  const events = [
    toolCallEvent(1, 1, 'call_1'),
    nodeContextEvent(1, 1, [
      { nodeId: NODE_A, label: 'A' },
      { nodeId: NODE_B, label: 'B' },
    ]),
  ]
  const result = await resolver.resolveForExec(execFor(events), { node_id: NODE_B })
  assert.equal(result.nodeId, NODE_B)
  assert.equal(result.label, 'B')
  assert.deepEqual(result.ids, [NODE_A, NODE_B])
})

test('resolver rejects an explicit node_id outside a multiple-node selection', async () => {
  const resolver = createNodeTargetResolver()
  const events = [
    toolCallEvent(1, 1, 'call_1'),
    nodeContextEvent(1, 1, [
      { nodeId: NODE_A, label: 'A' },
      { nodeId: NODE_B, label: 'B' },
    ]),
  ]
  await rejectsWithCode(resolver.resolve(execFor(events), { node_id: NODE_C }), 'node_selection_conflict')
})

test('resolver requires an explicit node_id when the turn references none', async () => {
  const resolver = createNodeTargetResolver()
  const events = [toolCallEvent(1, 1, 'call_1')]
  await rejectsWithCode(resolver.resolve(execFor(events), {}), 'node_selection_required')
  const result = await resolver.resolve(execFor(events), { node_id: NODE_C })
  assert.equal(result.nodeId, NODE_C)
  assert.equal(result.source, 'explicit')
})

test('resolver never treats a plain @name as a reference', async () => {
  const resolver = createNodeTargetResolver()
  const events = [
    toolCallEvent(1, 1, 'call_1'),
    { type: 'user/message', data: userMessage('run on @Office PC') },
  ]
  await rejectsWithCode(resolver.resolve(execFor(events), {}), 'node_selection_required')
})

test('resolver does not leak a previous turn reference', async () => {
  const resolver = createNodeTargetResolver()
  const events = [
    nodeContextEvent(1, 1, [{ nodeId: NODE_A, label: 'A' }]),
    toolCallEvent(2, 1, 'call_1'),
  ]
  await rejectsWithCode(resolver.resolve(execFor(events), {}), 'node_selection_required')
  const explicit = await resolver.resolve(execFor(events), { node_id: NODE_B })
  assert.equal(explicit.nodeId, NODE_B)
})

test('resolver leaves an automatic continuation turn without references', async () => {
  const resolver = createNodeTargetResolver()
  const events = [
    nodeContextEvent(1, 1, [{ nodeId: NODE_A, label: 'A' }]),
    { type: 'user/message', data: userMessage('continue the work') },
    toolCallEvent(2, 1, 'call_1'),
  ]
  await rejectsWithCode(resolver.resolve(execFor(events), {}), 'node_selection_required')
})

test('resolver ignores another plugin source with matching turn/step', async () => {
  const resolver = createNodeTargetResolver()
  const foreign = nodeContextEvent(1, 1, [{ nodeId: NODE_A, label: 'A' }])
  foreign.data.source.kind = 'session-reference'
  const events = [toolCallEvent(1, 1, 'call_1'), foreign]
  await rejectsWithCode(resolver.resolve(execFor(events), {}), 'node_selection_required')
})

test('resolver keeps the turn reference for later steps in the same turn', async () => {
  const resolver = createNodeTargetResolver()
  const events = [
    nodeContextEvent(1, 1, [{ nodeId: NODE_A, label: 'A' }]),
    toolCallEvent(1, 2, 'call_1'),
  ]
  const result = await resolver.resolve(execFor(events), {})
  assert.equal(result.nodeId, NODE_A)
  assert.equal(result.source, 'reference')
})

test('resolver follows PTC inner calls through rootCallId', async () => {
  const resolver = createNodeTargetResolver()
  const events = [
    toolCallEvent(1, 1, 'call_outer'),
    nodeContextEvent(1, 1, [{ nodeId: NODE_A, label: 'A' }]),
  ]
  const exec = execFor(events, {
    callId: 'call_outer:ptc:1',
    rootCallId: 'call_outer',
  })
  const result = await resolver.resolve(exec, {})
  assert.equal(result.nodeId, NODE_A)
})

test('resolver does not guess when the owning tool/call event is missing', async () => {
  const resolver = createNodeTargetResolver()
  const events = [nodeContextEvent(1, 1, [{ nodeId: NODE_A, label: 'A' }])]
  await rejectsWithCode(resolver.resolve(execFor(events), {}), 'node_selection_required')
  const explicit = await resolver.resolve(execFor(events), { node_id: NODE_C })
  assert.equal(explicit.nodeId, NODE_C)
})

test('resolver ignores a context with a malformed turn/step source', async () => {
  const resolver = createNodeTargetResolver()
  const context = nodeContextEvent(1, 1, [{ nodeId: NODE_A, label: 'A' }])
  context.data.source.turn = '1'
  const events = [toolCallEvent(1, 1, 'call_1'), context]
  await rejectsWithCode(resolver.resolve(execFor(events), {}), 'node_selection_required')
})

test('resolver handles resume/fork logs: only the current turn context wins', async () => {
  const resolver = createNodeTargetResolver()
  const events = [
    { type: 'session/end-seed', data: { inherited: true } },
    nodeContextEvent(1, 1, [{ nodeId: NODE_A, label: 'A' }]),
    nodeContextEvent(2, 1, [{ nodeId: NODE_B, label: 'B' }]),
    toolCallEvent(2, 1, 'call_1'),
  ]
  const result = await resolver.resolve(execFor(events), {})
  assert.equal(result.nodeId, NODE_B)
  assert.deepEqual(result.ids, [NODE_B])
})

test('resolver picks the latest context when a turn/step repeats', async () => {
  const resolver = createNodeTargetResolver()
  const events = [
    toolCallEvent(1, 1, 'call_1'),
    nodeContextEvent(1, 1, [{ nodeId: NODE_A, label: 'A' }]),
    nodeContextEvent(1, 1, [{ nodeId: NODE_B, label: 'B' }]),
  ]
  const result = await resolver.resolve(execFor(events), {})
  assert.equal(result.nodeId, NODE_B)
})

test('resolver reads a real DSH-style session through snapshotEvents()', async () => {
  const resolver = createNodeTargetResolver()
  const events = [
    toolCallEvent(1, 1, 'call_1'),
    nodeContextEvent(1, 1, [{ nodeId: NODE_A, label: 'A' }]),
  ]
  const session = { snapshotEvents: () => events }
  const result = await resolver.resolve(execFor(events, { session }), {})
  assert.equal(result.nodeId, NODE_A)
})

test('resolver tolerates a missing or unreadable session log', async () => {
  const resolver = createNodeTargetResolver()
  await rejectsWithCode(resolver.resolve({ callId: 'call_1', rootCallId: 'call_1' }, {}), 'node_selection_required')
  await rejectsWithCode(
    resolver.resolve({ callId: 'call_1', rootCallId: 'call_1', agent: { session: { snapshotEvents() { throw new Error('boom') } } } }, {}),
    'node_selection_required',
  )
})

test('resolver skips malformed persisted references and keeps valid ones', async () => {
  const resolver = createNodeTargetResolver()
  const context = nodeContextEvent(1, 1, [{ nodeId: NODE_A, label: 'A' }])
  context.data.source.references.unshift(
    { nodeId: 'not-a-node', label: 'bad', inputIndex: 0 },
    { label: 'missing id', inputIndex: 1 },
  )
  const events = [toolCallEvent(1, 1, 'call_1'), context]
  const result = await resolver.resolve(execFor(events), {})
  assert.equal(result.nodeId, NODE_A)
})

test('resolver exposes the current selection without applying target rules', async () => {
  const resolver = createNodeTargetResolver()
  const events = [
    toolCallEvent(1, 1, 'call_1'),
    nodeContextEvent(1, 1, [
      { nodeId: NODE_A, label: 'A' },
      { nodeId: NODE_B, label: 'B' },
    ]),
  ]
  const selection = await resolver.readSelection(execFor(events))
  assert.deepEqual(selection.ids, [NODE_A, NODE_B])
  assert.deepEqual(selection.labels, ['A', 'B'])
})

test('resolver accepts and exposes an optional controller', () => {
  const controller = { marker: true }
  const resolver = createNodeTargetResolver({ controller })
  assert.equal(resolver.controller, controller)
})

// ---------------------------------------------------------------------------
// pure resolveExplicitTarget helper
// ---------------------------------------------------------------------------

test('resolveExplicitTarget accepts references, ids/labels, and bare arrays', () => {
  const reference = { nodeId: NODE_A, label: 'A' }
  for (const selection of [
    { references: [reference] },
    { ids: [NODE_A], labels: ['A'] },
    [reference],
  ]) {
    const result = resolveExplicitTarget(selection, undefined)
    assert.equal(result.nodeId, NODE_A)
    assert.equal(result.source, 'reference')
    assert.equal(result.label, 'A')
  }
})

test('resolveExplicitTarget applies the no-reference rule', () => {
  const result = resolveExplicitTarget({}, NODE_C)
  assert.equal(result.nodeId, NODE_C)
  assert.equal(result.source, 'explicit')
  assert.deepEqual(result.ids, [])
  assert.throws(() => resolveExplicitTarget({}, undefined), error => error.code === 'node_selection_required')
})

test('resolveExplicitTarget applies the single-reference rules', () => {
  const selection = { ids: [NODE_A], labels: ['A'] }
  assert.equal(resolveExplicitTarget(selection, NODE_A).source, 'explicit')
  assert.equal(resolveExplicitTarget(selection, `  ${NODE_A}  `).nodeId, NODE_A)
  assert.throws(() => resolveExplicitTarget(selection, NODE_B), error => error.code === 'node_selection_conflict')
})

test('resolveExplicitTarget applies the multiple-reference rules', () => {
  const selection = { ids: [NODE_A, NODE_B], labels: ['A', 'B'] }
  assert.equal(resolveExplicitTarget(selection, NODE_B).nodeId, NODE_B)
  assert.throws(() => resolveExplicitTarget(selection, undefined), error => error.code === 'node_selection_ambiguous')
  assert.throws(() => resolveExplicitTarget(selection, NODE_C), error => error.code === 'node_selection_conflict')
})

test('resolveExplicitTarget rejects non-string and deduplicates references', () => {
  assert.throws(() => resolveExplicitTarget({}, 7), error => error.code === 'node_selection_invalid')
  const result = resolveExplicitTarget(
    [{ nodeId: NODE_A, label: 'A' }, { nodeId: NODE_A, label: 'A again' }],
    undefined,
  )
  assert.deepEqual(result.ids, [NODE_A])
  assert.equal(result.label, 'A')
})
