/**
 * Structured `@node` references for remote-node tools (docs/protocol.md §8/§9).
 *
 * Two halves share one canonical encoding:
 *
 *  - {@link installNodeReferenceContext} registers an `agent/pre-step` waterfall
 *    listener. It only scans direct human user messages (`source.kind ===
 *    'user'`), leaves their text untouched and appends one plugin-sourced
 *    user context carrying the referenced nodes for that turn/step.
 *  - {@link createNodeTargetResolver} maps a tool execution back to the
 *    `tool/call` event that owns its turn/step (by `exec.rootCallId`, so PTC
 *    inner calls work), reads the matching `remote-nodes` context, and applies
 *    the selection rules before dispatch.
 *
 * The canonical mention is `@[<label>](dsh-remote-node:<node_id>)`; a bare
 * `dsh-remote-node:<node_id>` URI is accepted too. Identity is only the
 * `node_id` — the label is display text and may be stale after a rename.
 * Plain `@name` text never binds a node.
 *
 * No `@deepseek-ai` import is used: the plugin only needs plain JSON objects.
 * The appended context is a normal `user/message` event, so no Session event
 * type is added. The source shape is
 * `{ kind: 'remote-nodes', form: 'notice', summary, version: 1, turn, step,
 * references: [{ nodeId, label, inputIndex }] }`.
 *
 * @module host-plugin/lib/node-refs
 */

import { randomUUID } from 'node:crypto'

/** URI scheme reserved for remote-node references. */
export const NODE_REFERENCE_SCHEME = 'dsh-remote-node:'

/** Accepted node identity shape (the registry generates `node_<hex>`). */
export const NODE_ID_PATTERN = /^node_[A-Za-z0-9_-]{4,80}$/

/** `source.kind` of the context this module produces and consumes. */
export const REMOTE_NODE_SOURCE_KIND = 'remote-nodes'

/** Source payload version written into each context. */
export const REMOTE_NODE_SOURCE_VERSION = 1

/** One-line `notice` summary persisted with the context. */
export const REMOTE_NODE_CONTEXT_SUMMARY = 'Remote node selection'

/** Upper bound for a `notice` summary in DSH. */
const CONTEXT_SUMMARY_MAX_CHARS = 120

/** One or two references are expected in a user turn; keep the cap generous. */
const MAX_MESSAGE_REFERENCES = 64

/** Canonical mention or bare URI, in first-appearance order. */
const REFERENCE_PATTERN = /@\[((?:\\.|[^\\\]])*)\]\((dsh-remote-node:[^\s)]*)\)|(dsh-remote-node:[A-Za-z0-9_-]+)/gu

/**
 * Stable failure for invalid references and unresolvable target selections.
 * `code` is part of the contract; callers switch on it instead of parsing text.
 */
export class NodeReferenceError extends Error {
  /**
   * @param {string} code - stable machine-readable code.
   * @param {string} message - human-readable explanation.
   * @param {{ cause?: unknown }} [options]
   */
  constructor(code, message, options) {
    super(message, options)
    this.name = 'NodeReferenceError'
    /** Stable failure identity. */
    this.code = code
  }
}

/**
 * Alias kept for callers that treat target selection separately from context
 * validation. Both are the same class and carry the same `code` field.
 */
export const NodeSelectionError = NodeReferenceError

/** Whether a value is a plain object. */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Validate one node identity.
 * @param {unknown} nodeId - candidate identity.
 * @returns {string} the valid identity.
 * @throws {NodeReferenceError} with `node_reference_invalid`.
 */
function assertNodeId(nodeId) {
  if (typeof nodeId !== 'string' || !NODE_ID_PATTERN.test(nodeId)) {
    throw new NodeReferenceError(
      'node_reference_invalid',
      `invalid remote node id ${JSON.stringify(nodeId)}; expected ${NODE_ID_PATTERN.source}`,
    )
  }
  return nodeId
}

/** Escape a display label for the canonical `@[label](uri)` form. */
function escapeLabel(label) {
  return label.replace(/[\\\]]/gu, match => `\\${match}`)
}

/** Reverse {@link escapeLabel}. */
function unescapeLabel(label) {
  return label.replace(/\\(.)/gu, '$1')
}

/**
 * Render the canonical remote-node URI for one identity.
 * @param {unknown} nodeId - registered node identity.
 * @returns {string} `dsh-remote-node:<node_id>`.
 * @throws {NodeReferenceError} when the identity is malformed.
 */
export function encodeNodeReferenceUri(nodeId) {
  return `${NODE_REFERENCE_SCHEME}${assertNodeId(nodeId)}`
}

/**
 * Decode one canonical remote-node URI.
 * @param {unknown} uri - complete `dsh-remote-node:<node_id>` URI.
 * @returns {string} the node identity.
 * @throws {NodeReferenceError} when the URI or identity is malformed.
 */
export function decodeNodeReferenceUri(uri) {
  if (typeof uri !== 'string' || !uri.startsWith(NODE_REFERENCE_SCHEME)) {
    throw new NodeReferenceError('node_reference_invalid', `invalid remote node URI ${JSON.stringify(uri)}`)
  }
  return assertNodeId(uri.slice(NODE_REFERENCE_SCHEME.length))
}

/**
 * Render the canonical mention a client inserts into the prompt draft.
 * @param {{ nodeId: string, label?: string } | string} reference - node identity plus optional display label,
 *   or just the node identity as the first argument.
 * @param {string} [labelArg] - display label when the first argument is a string.
 * @returns {string} `@[label](dsh-remote-node:<node_id>)`.
 * @throws {NodeReferenceError} when the identity is malformed or the label is not a string.
 */
export function formatRemoteNodeReference(reference, labelArg) {
  const input = typeof reference === 'string'
    ? { nodeId: reference, label: labelArg }
    : reference
  if (!isPlainObject(input)) {
    throw new NodeReferenceError(
      'node_reference_invalid',
      'a remote node reference must be an object with nodeId and an optional label',
    )
  }
  const nodeId = assertNodeId(input.nodeId)
  const label = input.label === undefined || input.label === null ? nodeId : input.label
  if (typeof label !== 'string') {
    throw new NodeReferenceError('node_reference_invalid', 'a remote node reference label must be a string')
  }
  return `@[${escapeLabel(label)}](${encodeNodeReferenceUri(nodeId)})`
}

/**
 * Extract canonical mentions and bare URIs from one text value.
 *
 * The text is returned unchanged: this module deliberately preserves the
 * user's original message and carries identity alongside it in structured
 * context instead of rewriting prompts. References keep first-appearance order
 * and duplicates; deduplication is the consumer's concern.
 *
 * @param {unknown} text - user text.
 * @returns {{ text: string, references: Array<{ nodeId: string, label: string }> }}
 * @throws {NodeReferenceError} when a matching URI carries a malformed node id.
 */
export function parseRemoteNodeReferences(text) {
  if (typeof text !== 'string') {
    throw new NodeReferenceError('node_reference_invalid', 'remote node reference text must be a string')
  }
  const references = []
  text.replace(REFERENCE_PATTERN, (_match, rawLabel, markdownUri, bareUri) => {
    const uri = markdownUri ?? bareUri
    // The two alternatives always capture exactly one URI group.
    const nodeId = decodeNodeReferenceUri(uri)
    const label = rawLabel === undefined ? nodeId : unescapeLabel(rawLabel)
    references.push({ nodeId, label })
    return ''
  })
  return { text, references }
}

/**
 * Deduplicate references by identity, preserving first-appearance order.
 * @param {readonly unknown[]} references - candidate `{ nodeId, label }` values.
 * @returns {Array<{ nodeId: string, label: string }>}
 */
function dedupeReferences(references) {
  const seen = new Set()
  const deduped = []
  for (const candidate of references) {
    if (candidate === null || typeof candidate !== 'object') continue
    const nodeId = candidate.nodeId
    if (typeof nodeId !== 'string' || !NODE_ID_PATTERN.test(nodeId) || seen.has(nodeId)) continue
    seen.add(nodeId)
    const label = typeof candidate.label === 'string' ? candidate.label : nodeId
    deduped.push({ nodeId, label })
  }
  return deduped
}

/** Normalize a persisted context source into ordered, deduplicated references. */
function referencesFromSource(source) {
  if (!Array.isArray(source?.references)) return []
  const seen = new Set()
  const references = []
  for (const candidate of source.references) {
    if (candidate === null || typeof candidate !== 'object') continue
    const nodeId = candidate.nodeId
    if (typeof nodeId !== 'string' || !NODE_ID_PATTERN.test(nodeId) || seen.has(nodeId)) continue
    seen.add(nodeId)
    references.push({
      nodeId,
      label: typeof candidate.label === 'string' ? candidate.label : nodeId,
      inputIndex: Number.isSafeInteger(candidate.inputIndex) ? candidate.inputIndex : references.length,
    })
  }
  return references
}

/** Build the model-facing text for one selection notice. */
function renderNodeReferenceContext(references) {
  const payload = JSON.stringify(references).replace(/</gu, '\\u003c')
  return [
    '## Remote node selection',
    '',
    "The user's message referenced remote nodes. `node_id` is the identity; `label` is display-only "
    + 'and may be stale after a rename.',
    'When a remote tool omits `node_id`, the Host fills it only if this turn references exactly one '
    + 'node; otherwise pass `node_id` explicitly.',
    '',
    '<remote-node-references>',
    payload,
    '</remote-node-references>',
  ].join('\n')
}

/**
 * Build one plugin-sourced user context. It is a plain `user/message` payload:
 * the agent loop appends it to the Session, so no new event type is introduced.
 */
function createNodeReferenceContext({ turn, step, references }) {
  const sourceReferences = references.map((reference, index) => ({
    nodeId: reference.nodeId,
    label: reference.label,
    inputIndex: index,
  }))
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: renderNodeReferenceContext(sourceReferences) }],
    source: {
      kind: REMOTE_NODE_SOURCE_KIND,
      form: 'notice',
      summary: REMOTE_NODE_CONTEXT_SUMMARY.slice(0, CONTEXT_SUMMARY_MAX_CHARS),
      version: REMOTE_NODE_SOURCE_VERSION,
      turn,
      step,
      references: sourceReferences,
    },
  }
}

/**
 * Register the `agent/pre-step` listener that records this turn's `@node`
 * references as plugin-sourced user context.
 *
 * Behaviour:
 *  - calls `next()` exactly once and returns a downstream `{ kind: 'reject' }`
 *    decision unchanged;
 *  - scans only direct human messages (`role === 'user'`, `source.kind ===
 *    'user'`) in the decision's messages, so injected contexts and other
 *    plugins' sources are preserved as-is;
 *  - preserves every message and every other decision field via spread;
 *  - deduplicates referenced nodes by `node_id` in appearance order;
 *  - awaits `registry.ready` and rejects the step with a stable error code when
 *    a referenced node is unknown or revoked;
 *  - never invents `turn`/`step`: without both numbers in the pre-step context
 *    it leaves the messages untouched instead of writing an unmatchable source.
 *
 * @param {object} ctx - Cordis context with `on`.
 * @param {{ registry: object, logger?: object }} options - node registry and optional logger.
 * @returns {() => void} disposer returned by `ctx.on` (when provided).
 */
export function installNodeReferenceContext(ctx, { registry, logger = {} } = {}) {
  if (ctx === null || typeof ctx !== 'object' || typeof ctx.on !== 'function') {
    throw new TypeError('installNodeReferenceContext requires a Cordis context with ctx.on(event, listener)')
  }
  if (registry === null || typeof registry !== 'object'
    || typeof registry.getNode !== 'function' || registry.ready === undefined) {
    throw new TypeError('installNodeReferenceContext requires a node registry with ready and getNode(nodeId)')
  }

  const listener = async (payload, next) => {
    if (typeof next !== 'function') {
      throw new TypeError('remote-nodes: agent/pre-step listener requires a next() continuation')
    }
    const decision = await next()
    if (decision === null || typeof decision !== 'object' || decision.kind === 'reject') return decision
    if (decision.kind !== 'enter' || !Array.isArray(decision.messages)) return decision

    const gathered = []
    for (const message of decision.messages) {
      if (message === null || typeof message !== 'object') continue
      if (message.role !== 'user' || message.source?.kind !== 'user') continue
      if (!Array.isArray(message.content)) continue
      for (const block of message.content) {
        if (block === null || typeof block !== 'object') continue
        if (block.type !== 'text' || typeof block.text !== 'string') continue
        const parsed = parseRemoteNodeReferences(block.text)
        gathered.push(...parsed.references)
      }
    }
    const references = dedupeReferences(gathered)
    if (references.length === 0) return decision
    if (references.length > MAX_MESSAGE_REFERENCES) {
      throw new NodeReferenceError(
        'node_reference_too_many',
        `a turn may reference at most ${MAX_MESSAGE_REFERENCES} remote nodes`,
      )
    }

    const turn = payload?.turn
    const step = payload?.step
    if (!Number.isSafeInteger(turn) || turn < 1 || !Number.isSafeInteger(step) || step < 1) {
      logger?.warn?.('remote-nodes: cannot record @node references without an explicit pre-step turn/step')
      return decision
    }

    try {
      await registry.ready
    } catch (error) {
      throw new NodeReferenceError(
        'node_reference_registry_unavailable',
        'remote-nodes: the node registry is unavailable while resolving @node references',
        { cause: error },
      )
    }
    if (payload?.signal?.aborted === true) return decision

    for (const reference of references) {
      const node = registry.getNode(reference.nodeId)
      if (node === undefined || node === null) {
        throw new NodeReferenceError(
          'node_reference_unknown',
          `remote-nodes: referenced node ${JSON.stringify(reference.nodeId)} is not registered; `
          + 'remove the stale @ mention or pair the node again',
        )
      }
      if (node.revoked === true) {
        throw new NodeReferenceError(
          'node_reference_revoked',
          `remote-nodes: referenced node ${JSON.stringify(reference.nodeId)} has been revoked; pair the device again before use`,
        )
      }
    }

    const context = createNodeReferenceContext({ turn, step, references })
    logger?.debug?.(
      `remote-nodes: recorded ${references.length} @node reference(s) for turn ${turn} step ${step}`,
    )
    return { ...decision, messages: [...decision.messages, context] }
  }

  return ctx.on('agent/pre-step', listener)
}

/**
 * Read the Session event log without assuming a concrete Session class.
 *
 * Real DSH Sessions expose `snapshotEvents()` (the deprecated synchronous
 * snapshot reader); fakes and older/shaped objects may expose an `events`
 * array. Anything else is treated as an empty log: the resolver must not guess.
 */
function sessionEvents(session) {
  try {
    if (Array.isArray(session?.events)) return session.events
  } catch {
    // an exotic getter is treated as an unreadable log
  }
  if (typeof session?.snapshotEvents === 'function') {
    try {
      const events = session.snapshotEvents()
      if (Array.isArray(events)) return events
    } catch {
      // fall through: an unreadable log means no verifiable context
    }
  }
  if (typeof session?.ownEvents === 'function') {
    try {
      const events = session.ownEvents()
      if (Array.isArray(events)) return events
    } catch {
      // fall through
    }
  }
  return []
}

/** Find the model-requested `tool/call` that owns `rootCallId`; latest wins. */
function findToolCall(events, rootCallId) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'tool/call') continue
    const data = event.data
    if (data?.callId === rootCallId || data?.rootCallId === rootCallId) return data
  }
  return undefined
}

/**
 * Find this turn's latest `remote-nodes` context at or before the current
 * step. A user's `@node` choice governs the whole turn, including later tool
 * steps, but never a later turn.
 */
function findNodeContext(events, turn, step) {
  let fallback
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'user/message') continue
    const source = event.data?.source
    if (source?.kind !== REMOTE_NODE_SOURCE_KIND) continue
    if (source.turn !== turn) continue
    if (source.step === step) return source
    if (Number.isSafeInteger(source.step) && source.step < step && fallback === undefined) {
      fallback = source
    }
  }
  return fallback
}

/** Empty selection shape. */
function emptySelection() {
  return { ids: [], labels: [], references: [] }
}

/**
 * Resolve the nodes referenced by the turn/step that owns one tool execution.
 *
 * `exec.rootCallId` is the model-requested call that owns the execution tree:
 * it equals `exec.callId` for native calls and the enclosing model call for PTC
 * inner calls. The matching `tool/call` event supplies turn/step; only a
 * `remote-nodes` context with exactly that turn/step is read. Missing events
 * yield an empty selection — turn/step are never guessed.
 *
 * @param {object} exec - DSH tool execution context.
 * @returns {Promise<{ ids: string[], labels: string[], references: Array<{ nodeId: string, label: string, inputIndex: number }> }>}
 */
async function readNodeSelection(exec) {
  const rootCallId = exec?.rootCallId ?? exec?.callId
  if (typeof rootCallId !== 'string' || rootCallId.length === 0) return emptySelection()
  const events = sessionEvents(exec?.agent?.session)
  const call = findToolCall(events, rootCallId)
  if (call === undefined) return emptySelection()
  const turn = call.turn
  const step = call.step
  if (!Number.isSafeInteger(turn) || !Number.isSafeInteger(step)) return emptySelection()
  const source = findNodeContext(events, turn, step)
  if (source === undefined) return emptySelection()
  const references = referencesFromSource(source)
  return {
    ids: references.map(reference => reference.nodeId),
    labels: references.map(reference => reference.label),
    references,
  }
}

/**
 * Normalize the many accepted selection shapes into ordered references.
 * Accepts `{ references }`, `{ ids, labels }`, or an array of references.
 * @param {unknown} selection - resolved selection.
 * @returns {Array<{ nodeId: string, label: string, inputIndex?: number }>}
 */
function normalizeSelection(selection) {
  if (Array.isArray(selection)) return dedupeReferences(selection)
  if (!isPlainObject(selection)) return []
  if (Array.isArray(selection.references)) {
    return dedupeReferences(selection.references)
  }
  if (Array.isArray(selection.ids)) {
    const labels = Array.isArray(selection.labels) ? selection.labels : []
    return dedupeReferences(selection.ids.map((nodeId, index) => ({
      nodeId,
      label: labels[index],
    })))
  }
  return []
}

/** Normalize the explicit `node_id` argument; null/undefined/blank mean omitted. */
function normalizeExplicit(explicit) {
  if (explicit === undefined || explicit === null) return undefined
  if (typeof explicit !== 'string') {
    throw new NodeReferenceError('node_selection_invalid', 'node_id must be a string when provided')
  }
  const trimmed = explicit.trim()
  if (trimmed.length === 0) return undefined
  return trimmed
}

/** Build the documented selection result. */
function selectionResult(nodeId, source, label, references) {
  return {
    nodeId,
    source,
    label,
    ids: references.map(reference => reference.nodeId),
    labels: references.map(reference => reference.label),
    references,
  }
}

/**
 * Apply the target-selection rules. Pure helper used by the resolver and by
 * tool wiring that must inspect the selection itself.
 *
 * Rules, in order:
 *  - no current-turn reference: `explicit` is required (`node_selection_required`);
 *  - exactly one reference: a missing `explicit` is filled from it; a different
 *    explicit target is `node_selection_conflict`;
 *  - several references: a missing `explicit` is `node_selection_ambiguous`; an
 *    explicit target must be one of them, otherwise `node_selection_conflict`.
 *
 * @param {unknown} selection - `{ references }`, `{ ids, labels }`, or reference array.
 * @param {unknown} explicit - the tool's `node_id` argument.
 * @returns {{
 *   nodeId: string,
 *   source: 'explicit' | 'reference',
 *   label: string | undefined,
 *   ids: string[],
 *   labels: string[],
 *   references: unknown[],
 * }}
 * @throws {NodeReferenceError} with a stable `code`.
 */
export function resolveExplicitTarget(selection, explicit) {
  const references = normalizeSelection(selection)
  const ids = references.map(reference => reference.nodeId)
  const chosen = normalizeExplicit(explicit)

  if (ids.length === 0) {
    if (chosen === undefined) {
      throw new NodeReferenceError(
        'node_selection_required',
        'node_id is required: pass it explicitly or reference exactly one remote node with '
        + '@[label](dsh-remote-node:<node_id>)',
      )
    }
    return selectionResult(chosen, 'explicit', undefined, references)
  }

  if (ids.length === 1) {
    const only = references[0]
    if (chosen === undefined) return selectionResult(only.nodeId, 'reference', only.label, references)
    if (chosen !== only.nodeId) {
      throw new NodeReferenceError(
        'node_selection_conflict',
        `node_id ${JSON.stringify(chosen)} conflicts with this turn's referenced node `
        + `${JSON.stringify(only.nodeId)} (${JSON.stringify(only.label)})`,
      )
    }
    return selectionResult(chosen, 'explicit', only.label, references)
  }

  if (chosen === undefined) {
    throw new NodeReferenceError(
      'node_selection_ambiguous',
      `this turn references multiple remote nodes (${ids.join(', ')}); pass an explicit node_id`,
    )
  }
  const match = references.find(reference => reference.nodeId === chosen)
  if (match === undefined) {
    throw new NodeReferenceError(
      'node_selection_conflict',
      `node_id ${JSON.stringify(chosen)} is not one of this turn's referenced nodes (${ids.join(', ')})`,
    )
  }
  return selectionResult(chosen, 'explicit', match.label, references)
}

/**
 * Create the tool-side target resolver.
 *
 * `resolve(exec, args)` / `resolveForExec(exec, args)` return
 * `{ nodeId, source, label, ids, labels, references }` or throw a
 * {@link NodeReferenceError} with `node_selection_required`,
 * `node_selection_conflict`, or `node_selection_ambiguous`.
 *
 * The optional `controller` is accepted for wiring symmetry and exposed on the
 * resolver, but selection itself stays pure: validating the chosen node (and
 * reporting offline/revoked) belongs to the request path so a deletion between
 * selection and dispatch cannot be masked by a second, racy check.
 *
 * @param {{ controller?: object }} [options]
 * @returns {{ controller?: object, resolve: Function, resolveForExec: Function, readSelection: Function }}
 */
export function createNodeTargetResolver({ controller } = {}) {
  const resolver = {
    ...controller === undefined ? {} : { controller },

    /**
     * Resolve one tool execution's target node.
     * @param {object} exec - DSH tool execution context.
     * @param {object} [args] - tool arguments (only `node_id` is read).
     * @returns {Promise<object>} selection result.
     */
    async resolve(exec, args) {
      return resolveExplicitTarget(await readNodeSelection(exec), args?.node_id)
    },

    /**
     * Alias for {@link resolve}, matching call sites that name the execution.
     * @param {object} exec - DSH tool execution context.
     * @param {object} [args] - tool arguments.
     * @returns {Promise<object>} selection result.
     */
    async resolveForExec(exec, args) {
      return resolveExplicitTarget(await readNodeSelection(exec), args?.node_id)
    },

    /**
     * Expose this execution's current-turn references without applying the
     * target rules; useful for tools that must report the selection.
     * @param {object} exec - DSH tool execution context.
     * @returns {Promise<{ ids: string[], labels: string[], references: object[] }>}
     */
    async readSelection(exec) {
      return readNodeSelection(exec)
    },
  }
  return resolver
}
