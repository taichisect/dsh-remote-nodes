/**
 * The `remote_*` agent tools (docs/protocol.md §9).
 *
 * Definitions are raw DSH ToolDefinition objects: plain JSON Schema parameters,
 * an `output.schema` that validates the returned value and a pure `render`
 * projection. No `@deepseek-ai` imports are used.
 *
 * Rules implemented here:
 *  - `dsh_session_id` always comes from `exec.agent.id`, never from arguments;
 *  - a missing agent session fails every tool;
 *  - unknown/offline nodes and host-side timeouts throw (the model sees a tool
 *    failure); node-side operation errors are returned as `{ ok: false, error }`;
 *  - image results are persisted through the optional attachments service and
 *    rendered as image content blocks, degrading to text when unavailable.
 *
 * @module host-plugin/lib/tools
 */

import { clampInt } from './protocol.js'
import { saveImageAttachment, renderImageValue, describeImage } from './images.js'
import { describeTerminal, isSupportedTerminalType } from './terminal.js'

/** Canonical tool names, in registration order. */
export const REMOTE_TOOL_NAMES = Object.freeze([
  'remote_node_list',
  'remote_node_status',
  'remote_node_admin',
  'remote_shell',
  'remote_fs',
  'remote_file_transfer',
  'remote_browser',
  'remote_desktop_screenshot',
  'remote_desktop',
  'remote_node_resources',
  'remote_node_release',
])

/** Output schema shared by every tool (validated against the returned value). */
const OPEN_OUTPUT_SCHEMA = Object.freeze({ type: 'object', additionalProperties: true })

/** Controller bound by {@link createRemoteTools}; every execute closes over it. */
let boundController = null

/** Optional resolver that applies the current turn's structured @node selection. */
let boundNodeResolver = null

/** Host file-transfer manager (lib/transfer.js), bound by createRemoteTools. */
let boundTransferManager = null

/** Plugin context used for the optional attachment service. */
let imageContext = {}

/** Dispatch one operation through the controller. */
function controllerRequest(exec, nodeId, sessionId, request, timeoutMs) {
  if (boundController === null) throw new Error('remote tool controller is not attached')
  return boundController.request(nodeId, sessionId, request.op, request.params, {
    signal: exec?.signal,
    timeoutMs,
  })
}

/** Whether a value is a plain object. */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Serialize a tool value for the model without ever throwing. */
function safeJson(value) {
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return '{"ok":false,"error":{"code":"internal","message":"the tool result was not serializable"}}'
  }
}

/** Default renderer: pretty JSON text. */
function renderJson(_args, value) {
  return [{ type: 'text', text: safeJson(value) }]
}

/** Read the DSH session id from the execution context; never from arguments. */
function sessionIdOf(exec) {
  const sessionId = exec?.agent?.id
  if (sessionId === undefined || sessionId === null || String(sessionId).length === 0) {
    throw new Error('remote tools require an agent session (exec.agent.id is unavailable)')
  }
  return String(sessionId)
}

/** Validate the `node_id` argument. */
function nodeIdOf(args, toolName) {
  const nodeId = args?.node_id
  if (typeof nodeId !== 'string' || nodeId.trim().length === 0) {
    throw new Error(`${toolName}: "node_id" is required (call remote_node_list for node ids; a structured @node choice from this turn may supply it)`)
  }
  return nodeId
}

/**
 * Resolve the target node for a normal remote operation. The explicit argument
 * wins only when no structured selection exists; node-refs.js rejects a
 * disagreement before anything reaches the channel.
 */
async function executionNodeId(exec, explicitNodeId, toolName) {
  if (typeof boundNodeResolver === 'function') {
    const resolved = await boundNodeResolver(exec, explicitNodeId)
    if (typeof resolved === 'string' && resolved.length > 0) return resolved
    if (resolved !== null && typeof resolved === 'object' && typeof resolved.nodeId === 'string' && resolved.nodeId.length > 0) {
      return resolved.nodeId
    }
  }
  return nodeIdOf({ node_id: explicitNodeId }, toolName)
}

/** Build a JSON Schema for one tool's parameters. */
function buildParamsSchema(params, required) {
  const properties = {}
  for (const [key, spec] of Object.entries(params)) {
    const property = {}
    if (spec.type !== undefined) property.type = spec.type
    if (spec.enum !== undefined) property.enum = [...spec.enum]
    if (spec.items !== undefined) property.items = { type: spec.items }
    if (spec.description !== undefined) property.description = spec.description
    properties[key] = property
  }
  return { type: 'object', additionalProperties: false, properties, required: [...required] }
}

/**
 * Validate and coerce model arguments against the runtime description of one
 * tool's parameters. Unknown keys are rejected explicitly so a typo cannot
 * silently target the wrong resource.
 */
function readParams(toolName, args, params) {
  const input = isPlainObject(args) ? args : {}
  const known = new Set(Object.keys(params))
  for (const key of Object.keys(input)) {
    if (!known.has(key)) {
      throw new Error(`${toolName}: unknown parameter "${key}" (allowed: ${[...known].join(', ')})`)
    }
  }
  const values = {}
  for (const [key, rule] of Object.entries(params)) {
    const raw = input[key]
    if (raw === undefined || raw === null) continue
    switch (rule.type) {
      case 'string': {
        if (typeof raw !== 'string') throw new Error(`${toolName}: "${key}" must be a string`)
        if (rule.enum !== undefined && !rule.enum.includes(raw)) {
          throw new Error(`${toolName}: "${key}" must be one of: ${rule.enum.join(', ')}`)
        }
        if (rule.maxLength !== undefined && raw.length > rule.maxLength) {
          throw new Error(`${toolName}: "${key}" must be at most ${rule.maxLength} characters`)
        }
        values[key] = raw
        break
      }
      case 'integer': {
        if (typeof raw !== 'number' || !Number.isInteger(raw)) {
          throw new Error(`${toolName}: "${key}" must be an integer`)
        }
        if (rule.min !== undefined && raw < rule.min) throw new Error(`${toolName}: "${key}" must be >= ${rule.min}`)
        if (rule.max !== undefined && raw > rule.max) throw new Error(`${toolName}: "${key}" must be <= ${rule.max}`)
        values[key] = raw
        break
      }
      case 'number': {
        if (typeof raw !== 'number' || !Number.isFinite(raw)) {
          throw new Error(`${toolName}: "${key}" must be a number`)
        }
        if (rule.min !== undefined && raw < rule.min) throw new Error(`${toolName}: "${key}" must be >= ${rule.min}`)
        if (rule.max !== undefined && raw > rule.max) throw new Error(`${toolName}: "${key}" must be <= ${rule.max}`)
        values[key] = raw
        break
      }
      case 'boolean': {
        if (typeof raw !== 'boolean') throw new Error(`${toolName}: "${key}" must be a boolean`)
        values[key] = raw
        break
      }
      case 'array': {
        if (!Array.isArray(raw)) throw new Error(`${toolName}: "${key}" must be an array`)
        if (rule.items === 'string' && !raw.every(item => typeof item === 'string')) {
          throw new Error(`${toolName}: "${key}" must be an array of strings`)
        }
        values[key] = raw.slice(0, rule.maxItems ?? 32)
        break
      }
      default:
        throw new Error(`${toolName}: internal parameter rule for "${key}" is invalid`)
    }
  }
  return values
}

/** Return only the defined keys from `values`. */
function pickDefined(values, keys) {
  const picked = {}
  for (const key of keys) {
    if (values[key] !== undefined) picked[key] = values[key]
  }
  return picked
}

/** Throw when an action is missing a required parameter. */
function requireForAction(toolName, action, values, requiredByAction) {
  const required = requiredByAction[action]
  if (required === undefined) {
    throw new Error(`${toolName}: unsupported action "${action}"`)
  }
  for (const key of required) {
    if (values[key] === undefined) {
      throw new Error(`${toolName}: action "${action}" requires "${key}"`)
    }
  }
}

/**
 * Project a controller outcome into the tool value: success results are
 * spread beside `node_id`, node-side errors become `{ ok: false, error }`.
 */
function controllerValue(nodeId, outcome) {
  if (outcome !== undefined && outcome !== null && outcome.ok === true) {
    const result = isPlainObject(outcome.result) ? outcome.result : { value: outcome.result ?? null }
    return { node_id: nodeId, ok: true, ...result }
  }
  const value = {
    node_id: nodeId,
    ok: false,
    error: isPlainObject(outcome?.error)
      ? outcome.error
      : { code: 'internal', message: 'the node returned no usable result' },
  }
  if (outcome?.status !== undefined) value.status = outcome.status
  return value
}

/** Save a node image result and attach the durable reference to the value. */
async function attachImage(result, value, { kind, name }) {
  const image = await saveImageAttachment(imageContext, {
    dataB64: result?.data_b64,
    mediaType: result?.media_type,
    name,
  })
  if (image.ok) value.attachment = image.attachment
  else {
    value.image_unavailable = true
    value.image_error = image.reason
  }
  value.image_kind = kind
  return value
}

/** Remove a base64 image payload from an operation result before projecting it. */
function stripImagePayload(result) {
  if (!isPlainObject(result)) return result
  const { data_b64, ...rest } = result
  return rest
}

/** Build the standard output declaration. */
function output(render = renderJson) {
  return { schema: OPEN_OUTPUT_SCHEMA, render }
}

// ---------------------------------------------------------------- parameters

const NODE_ID_PARAM = {
  type: 'string',
  description: 'Target node id from remote_node_list. Optional only when this user turn contains one structured @node reference; otherwise required.',
  maxLength: 80,
}

/** One action enum parameter. */
function actionParam(enumValues, description) {
  return { type: 'string', enum: enumValues, description, maxLength: 32 }
}

const SHELL_PARAMS = {
  node_id: NODE_ID_PARAM,
  action: actionParam(
    ['open', 'exec', 'read', 'result', 'write', 'signal', 'list', 'close'],
    'open: create a shell (cwd, title optional). exec: run a command and wait (shell_id, command; wait_ms optional). read: drain unread output (shell_id; max_bytes optional). result: last command metadata (shell_id). write: raw stdin for interactive programs (shell_id, data; newline optional). signal: send ctrl-c/ctrl-break/kill (shell_id, signal). list: list shells. close: terminate the shell process tree (shell_id).',
  ),
  shell_id: { type: 'string', description: 'Shell id returned by action "open" or "list".' },
  command: { type: 'string', description: 'Command line written to the shell stdin (action "exec"); use the dialect reported by the shell\'s shell_kind.' },
  cwd: { type: 'string', description: 'Starting directory for a new shell (action "open"; defaults to the node user profile).' },
  title: { type: 'string', description: 'Display title for a new shell (action "open").' },
  wait_ms: { type: 'integer', min: 0, max: 120000, description: 'How long exec waits for completion, default 15000, max 120000. When it expires the result status is "running"; poll with read/result.' },
  max_bytes: { type: 'integer', min: 1, max: 1048576, description: 'Maximum unread output bytes to return (action "read").' },
  data: { type: 'string', description: 'Raw stdin text (action "write").' },
  newline: { type: 'boolean', description: 'Append a newline to written data (action "write", default true).' },
  signal: { type: 'string', enum: ['ctrl-c', 'ctrl-break', 'kill'], description: 'Signal to deliver (action "signal").' },
}

const SHELL_REQUIRED = {
  open: [],
  exec: ['shell_id', 'command'],
  read: ['shell_id'],
  result: ['shell_id'],
  write: ['shell_id', 'data'],
  signal: ['shell_id', 'signal'],
  list: [],
  close: ['shell_id'],
}

const FS_PARAMS = {
  node_id: NODE_ID_PARAM,
  action: actionParam(
    ['read', 'write', 'list', 'stat', 'mkdir', 'move', 'delete', 'search'],
    'read: read a file (path; offset, max_bytes, encoding optional). write: write a file (path, data; encoding, append, create_dirs optional). list: list a directory (path; recursive, max_entries optional). stat: file metadata (path). mkdir: create a directory (path; recursive optional). move: move/rename (from, to; overwrite optional) — destructive. delete: delete a file or directory (path; recursive optional) — destructive and irreversible. search: regex content search (path, pattern; glob, max_matches optional).',
  ),
  path: { type: 'string', description: 'Absolute Windows path on the node.' },
  offset: { type: 'integer', min: 0, description: 'Byte offset to start reading from (action "read").' },
  max_bytes: { type: 'integer', min: 1, max: 131072, description: 'Maximum bytes to read (action "read", max 131072 to stay within one channel frame) or directory entries (action "list").' },
  encoding: { type: 'string', enum: ['utf-8', 'base64'], description: '"utf-8" (default) or "base64" for binary content.' },
  data: { type: 'string', maxLength: 131072, description: 'Content to write (action "write"; at most 131072 characters, use remote_file_transfer for larger files).' },
  append: { type: 'boolean', description: 'Append instead of overwrite (action "write").' },
  create_dirs: { type: 'boolean', description: 'Create missing parent directories (action "write").' },
  recursive: { type: 'boolean', description: 'Recurse into subdirectories (actions "list"/"delete"/"mkdir").' },
  max_entries: { type: 'integer', min: 1, max: 100000, description: 'Maximum directory entries to return (action "list").' },
  from: { type: 'string', description: 'Source path (action "move").' },
  to: { type: 'string', description: 'Destination path (action "move").' },
  overwrite: { type: 'boolean', description: 'Overwrite an existing destination (action "move").' },
  pattern: { type: 'string', description: 'Regular expression searched in text files (action "search").' },
  glob: { type: 'string', description: 'File-name glob filter such as "*.log" (action "search").' },
  max_matches: { type: 'integer', min: 1, max: 10000, description: 'Maximum matches to return (action "search").' },
}

const FS_REQUIRED = {
  read: ['path'],
  write: ['path', 'data'],
  list: ['path'],
  stat: ['path'],
  mkdir: ['path'],
  move: ['from', 'to'],
  delete: ['path'],
  search: ['path', 'pattern'],
}

const TRANSFER_PARAMS = {
  node_id: NODE_ID_PARAM,
  action: actionParam(
    ['push', 'pull', 'status', 'cancel'],
    'push: copy a local file to the node (local_path, remote_path). pull: copy a node file to the local workspace (remote_path, local_path). status/cancel: inspect or cancel one transfer by transfer_id.',
  ),
  local_path: { type: 'string', description: 'Local DSH path, confined to the session workspace and additional writable roots. Relative paths use the calling session working directory.' },
  remote_path: { type: 'string', description: 'Drive-absolute Windows file path on the target node; UNC, device paths and alternate data streams are rejected.' },
  transfer_id: { type: 'string', description: 'Transfer id returned by an earlier push or pull.' },
  overwrite: { type: 'boolean', description: 'Replace an existing destination; default false.' },
  create_dirs: { type: 'boolean', description: 'Create missing local parent directories for pull; default false.' },
}

const TRANSFER_REQUIRED = {
  push: ['local_path', 'remote_path'],
  pull: ['remote_path', 'local_path'],
  status: ['transfer_id'],
  cancel: ['transfer_id'],
}

const BROWSER_PARAMS = {
  node_id: NODE_ID_PARAM,
  action: actionParam(
    ['status', 'ensure', 'tabs', 'open', 'close', 'navigate', 'snapshot', 'click', 'type', 'key', 'eval', 'screenshot', 'wait'],
    'status: bridge and browser/tab state. ensure: connect or launch the browser (launch, timeout_ms optional). tabs: list tabs (browser_id optional). open: open a tab (url; active, browser_id optional). close: close a tab (tab_id). navigate: navigate a tab (tab_id, url; wait_ms optional). snapshot: page text and interactive elements with refs (tab_id; include_text, max_chars, max_elements optional). click: click an element or point (tab_id; ref or selector or x+y). type: type into an element (tab_id, text; ref/selector, clear, submit optional). key: press a key (tab_id, key; modifiers optional). eval: evaluate JS in the page (tab_id, expression; await_promise optional). screenshot: capture the visible tab as an image (tab_id; format, quality optional). wait: wait for a page condition (tab_id, for; selector/text/url_pattern, timeout_ms optional).',
  ),
  tab_id: { type: 'integer', min: 0, description: 'Browser tab id from "tabs" or "open".' },
  browser_id: { type: 'string', description: 'Browser instance id (optional when one browser is connected).' },
  url: { type: 'string', description: 'URL to open or navigate to.' },
  active: { type: 'boolean', description: 'Make the opened tab active (action "open", default true).' },
  launch: { type: 'boolean', description: 'Launch the browser if the extension is not connected (action "ensure").' },
  timeout_ms: { type: 'integer', min: 0, max: 300000, description: 'Wait budget in milliseconds (actions "ensure"/"wait").' },
  wait_ms: { type: 'integer', min: 0, max: 120000, description: 'Navigation wait budget in milliseconds (action "navigate").' },
  include_text: { type: 'boolean', description: 'Include visible page text in the snapshot (default true).' },
  max_chars: { type: 'integer', min: 1, max: 200000, description: 'Maximum snapshot text characters.' },
  max_elements: { type: 'integer', min: 1, max: 5000, description: 'Maximum interactive elements in the snapshot.' },
  ref: { type: 'string', description: 'Element ref from a snapshot, such as "e12".' },
  selector: { type: 'string', description: 'CSS selector; prefer a snapshot ref.' },
  x: { type: 'number', description: 'Viewport x coordinate for click (alternative to ref/selector).' },
  y: { type: 'number', description: 'Viewport y coordinate for click (alternative to ref/selector).' },
  button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'Mouse button (default left).' },
  click_count: { type: 'integer', min: 1, max: 3, description: 'Number of clicks (default 1).' },
  text: { type: 'string', description: 'Text to type (action "type") or expected text (action "wait" with for="text").' },
  clear: { type: 'boolean', description: 'Clear the field before typing (action "type").' },
  submit: { type: 'boolean', description: 'Submit the field after typing (action "type").' },
  key: { type: 'string', description: 'Key to press: Enter, Tab, Escape, ArrowDown, single characters, or "ctrl+a" style combinations.' },
  modifiers: { type: 'array', items: 'string', maxItems: 8, description: 'Modifier keys held during "key", such as ["ctrl","shift"].' },
  expression: { type: 'string', description: 'JavaScript expression evaluated in the page (action "eval").' },
  await_promise: { type: 'boolean', description: 'Await a promise returned by the expression (action "eval").' },
  format: { type: 'string', enum: ['png', 'jpeg'], description: 'Image format (action "screenshot", default png).' },
  quality: { type: 'integer', min: 1, max: 100, description: 'JPEG quality 1-100 (action "screenshot", format jpeg).' },
  for: { type: 'string', enum: ['load', 'idle', 'selector', 'text', 'url'], description: 'Condition to wait for (action "wait").' },
  url_pattern: { type: 'string', description: 'URL substring or pattern to wait for (action "wait", for="url").' },
}

const BROWSER_REQUIRED = {
  status: [],
  ensure: [],
  tabs: [],
  open: ['url'],
  close: ['tab_id'],
  navigate: ['tab_id', 'url'],
  snapshot: ['tab_id'],
  click: ['tab_id'],
  type: ['tab_id', 'text'],
  key: ['tab_id', 'key'],
  eval: ['tab_id', 'expression'],
  screenshot: ['tab_id'],
  wait: ['tab_id', 'for'],
}

const DESKTOP_PARAMS = {
  node_id: NODE_ID_PARAM,
  action: actionParam(
    ['click', 'move', 'type', 'key', 'scroll', 'windows', 'focus', 'state'],
    'click: mouse click at x,y (button, double optional). move: move the pointer to x,y. type: type text as keyboard input (text; interval_ms optional). key: press a key combination such as "CTRL+SHIFT+S" (keys; repeat optional). scroll: scroll at x,y by delta (horizontal optional). windows: list top-level windows. focus: focus a window by hwnd or title. state: session lock, desktop availability and DPI.',
  ),
  x: { type: 'number', description: 'Screen x coordinate (actions "click"/"move"/"scroll").' },
  y: { type: 'number', description: 'Screen y coordinate (actions "click"/"move"/"scroll").' },
  button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'Mouse button (action "click", default left).' },
  double: { type: 'boolean', description: 'Double-click (action "click").' },
  text: { type: 'string', description: 'Text to type (action "type").' },
  interval_ms: { type: 'integer', min: 0, max: 5000, description: 'Delay between typed characters (action "type").' },
  keys: { type: 'string', description: 'Key combination such as "CTRL+SHIFT+S" or a single character (action "key").' },
  repeat: { type: 'integer', min: 1, max: 100, description: 'Repeat count for "key" (default 1).' },
  delta: { type: 'number', description: 'Scroll amount in wheel notches; positive scrolls down/right (action "scroll").' },
  horizontal: { type: 'boolean', description: 'Scroll horizontally (action "scroll").' },
  hwnd: { type: 'integer', min: 0, description: 'Window handle from action "windows" (action "focus").' },
  title: { type: 'string', description: 'Window title substring (action "focus", alternative to hwnd).' },
}

const DESKTOP_REQUIRED = {
  click: ['x', 'y'],
  move: ['x', 'y'],
  type: ['text'],
  key: ['keys'],
  scroll: ['x', 'y', 'delta'],
  windows: [],
  focus: [],
  state: [],
}

const SCREENSHOT_PARAMS = {
  node_id: NODE_ID_PARAM,
  format: { type: 'string', enum: ['png', 'jpeg'], description: 'Image format, default png. Prefer jpeg for large screens.' },
  quality: { type: 'integer', min: 1, max: 100, description: 'JPEG quality 1-100 (format jpeg).' },
}

const ADMIN_PARAMS = {
  action: actionParam(['pair_begin', 'rename', 'delete'], 'pair_begin: create a one-time pairing code (no other parameters). rename: change the display name (node_id, name). delete: disconnect the device, discard its pairing credential and remove it from DSH (node_id) — the device must be paired again to reconnect. There is no archived entry.'),
  node_id: { ...NODE_ID_PARAM, description: 'Target node id for rename/delete (from remote_node_list).' },
  name: { type: 'string', maxLength: 128, description: 'New display name for action "rename" (1-128 characters).' },
}

const RELEASE_PARAMS = {
  node_id: NODE_ID_PARAM,
  scope: actionParam(['all', 'shell', 'terminal', 'browser', 'fs', 'desktop'], 'Pool to release; "all" releases every shell, terminal, tab and lock.'),
  id: { type: 'string', description: 'Optional resource id (shell_id, tab_id or browser_id) to release instead of the whole pool.' },
}

// ------------------------------------------------------------------- builders

/** Create a generic per-action tool. */
function createActionTool({
  name,
  description,
  params,
  requiredByAction,
  timeoutMs,
  buildRequest,
  beforeRequest,
  render = renderJson,
  toolTimeoutMs,
}) {
  return {
    name,
    description,
    timeoutMs: toolTimeoutMs,
    parameters: buildParamsSchema(params, ['action']),
    output: output(render),
    async execute(args, exec) {
      const sessionId = sessionIdOf(exec)
      const values = readParams(name, args, params)
      if (values.action === undefined) throw new Error(`${name}: "action" is required`)
      requireForAction(name, values.action, values, requiredByAction)
      const { node_id: explicitNodeId, action, ...rest } = values
      const nodeId = await executionNodeId(exec, explicitNodeId, name)
      if (typeof beforeRequest === 'function') {
        await beforeRequest({ action, rest, nodeId, exec })
      }
      const request = buildRequest(action, rest)
      const timeout = typeof timeoutMs === 'function' ? timeoutMs(action, rest) : timeoutMs
      const outcome = await controllerRequest(exec, nodeId, sessionId, request, timeout)
      if (outcome.ok === true && request.image === true) {
        const result = isPlainObject(outcome.result) ? outcome.result : {}
        const value = controllerValue(nodeId, { ok: true, result: stripImagePayload(result) })
        if (value.tab_id === undefined && rest.tab_id !== undefined) value.tab_id = rest.tab_id
        return attachImage(result, value, {
          kind: 'Browser screenshot',
          name: `browser-tab-${value.tab_id ?? 'x'}.${result.media_type === 'image/jpeg' ? 'jpg' : 'png'}`,
        })
      }
      const value = controllerValue(nodeId, outcome)
      if (value.ok === true && typeof request.enrich === 'function') {
        Object.assign(value, request.enrich(outcome.result))
      }
      return value
    },
  }
}

// --------------------------------------------------------------------- tools

/** `remote_node_list` */
function createNodeListTool() {
  return {
    name: 'remote_node_list',
    description: 'List the Windows nodes registered with this DSH instance with their online state, capabilities, platform, terminal dialect, node compatibility and pending activity. Call this first to pick the node_id used by every other remote_* tool, and read each node\'s terminal type before writing shell commands.',
    parameters: buildParamsSchema({}, []),
    output: output((_args, value) => {
      const lines = []
      const nodes = Array.isArray(value?.nodes) ? value.nodes : []
      if (nodes.length === 0) {
        lines.push('No remote nodes are registered.')
        lines.push('Create a pairing code with remote_node_admin (action "pair_begin") and enter it in the DSH Remote Node app on the target Windows machine.')
      } else {
        lines.push(`${nodes.length} remote node(s) registered for this DSH instance:`)
        for (const node of nodes) {
          const state = node.revoked ? 'revoked' : node.online ? 'online' : 'offline'
          const details = []
          if (node.os) details.push(String(node.os))
          if (node.terminal) details.push(`terminal ${describeTerminal(node.terminal)}`)
          if (Array.isArray(node.capabilities) && node.capabilities.length > 0) details.push(node.capabilities.join('/'))
          if (Array.isArray(node.compatibility?.unsupported_features) && node.compatibility.unsupported_features.length > 0) {
            const features = node.compatibility.unsupported_features
              .filter(entry => entry.reason !== 'host_feature_unavailable')
              .map(entry => entry.feature)
            if (features.length > 0) details.push(`node update needed for ${features.join(', ')}`)
          }
          if (node.pending_requests > 0) details.push(`${node.pending_requests} pending request(s)`)
          if (!node.online && !node.revoked && node.last_seen_ms) {
            details.push(`last seen ${new Date(node.last_seen_ms).toISOString()}`)
          }
          lines.push(`- ${node.name} [${node.node_id}] ${state}${details.length > 0 ? ` — ${details.join(', ')}` : ''}`)
        }
      }
      return [{ type: 'text', text: `${lines.join('\n')}\n\n${safeJson(value)}` }]
    }),
    async execute(_args, exec) {
      sessionIdOf(exec)
      return boundController.listNodes()
    },
  }
}

/** `remote_node_status` */
function createNodeStatusTool() {
  return {
    name: 'remote_node_status',
    description: 'Show one remote node\'s connection state, run id, app version, terminal dialect, compatibility, capabilities, browser bridge, desktop state, pending requests and last-seen time, plus a resource snapshot (shells, terminals, tasks, tabs and desktop lock) when the node is online. Use it to diagnose a node that is offline, outdated or misbehaving.',
    parameters: buildParamsSchema({ node_id: NODE_ID_PARAM }, []),
    output: output(renderJson),
    async execute(args, exec) {
      const sessionId = sessionIdOf(exec)
      const values = readParams('remote_node_status', args, { node_id: NODE_ID_PARAM })
      const nodeId = await executionNodeId(exec, values.node_id, 'remote_node_status')
      const status = await boundController.statusOf(nodeId)
      const value = { node_id: nodeId, ok: true, ...status }
      if (status.online === true) {
        // A resource snapshot is best effort: a slow or unhappy node must not
        // turn a status query into a failure.
        try {
          const resources = await boundController.resources(nodeId, sessionId, {
            signal: exec.signal,
            timeoutMs: 5000,
          })
          if (resources.ok === true) value.resources = resources.result
          else {
            value.resources = null
            value.resources_error = resources.error
          }
        } catch (error) {
          value.resources = null
          value.resources_error = { code: 'unavailable', message: String(error?.message ?? error) }
        }
      }
      return value
    },
  }
}

/** `remote_node_admin` */
function createNodeAdminTool() {
  return {
    name: 'remote_node_admin',
    description: 'Manage remote nodes. `pair_begin` creates a one-time pairing code: give it to the user, who enters it in the DSH Remote Node app within 10 minutes (single use). `rename` changes a node display name. `delete` immediately disconnects the device, discards its stored token and removes the registry entry — no archived row is kept, and the device must be paired again before it can reconnect.',
    parameters: buildParamsSchema(ADMIN_PARAMS, ['action']),
    output: output(renderJson),
    async execute(args, exec) {
      sessionIdOf(exec)
      const values = readParams('remote_node_admin', args, ADMIN_PARAMS)
      const action = values.action
      if (action === undefined) throw new Error('remote_node_admin: "action" is required')
      if (action === 'pair_begin') {
        const pairing = await boundController.pairBegin()
        return {
          ok: true,
          action,
          instance_id: pairing.instance_id,
          pairing_code: pairing.pairing_code,
          channel_path: pairing.channel_path,
          expires_at_ms: pairing.expires_at_ms,
          ttl_ms: pairing.ttl_ms,
          hint: 'Enter this code in the DSH Remote Node app on the target Windows machine. It is single use and expires in 10 minutes.',
        }
      }
      if (action === 'rename') {
        if (values.node_id === undefined) throw new Error('remote_node_admin: action "rename" requires "node_id"')
        if (values.name === undefined || values.name.trim().length === 0) {
          throw new Error('remote_node_admin: action "rename" requires a non-empty "name"')
        }
        const node = await boundController.rename(values.node_id, values.name)
        return { ok: true, action, node_id: node.node_id, name: node.name }
      }
      if (values.node_id === undefined) throw new Error('remote_node_admin: action "delete" requires "node_id"')
      const deleted = await boundController.deleteNode(values.node_id)
      return { ok: true, action, ...deleted, hint: 'The device is disconnected and removed from DSH; pair it again before it can reconnect.' }
    },
  }
}

/** `remote_shell` */
function createShellTool() {
  return createActionTool({
    name: 'remote_shell',
    description: 'Run commands on a remote Windows node through a long-lived persistent shell. The node reports its terminal dialect as `terminal.type`; each shell reports `shell_kind` (`cmd` or `powershell`). Write the command in that shell\'s dialect and never mix cmd and PowerShell syntax. A shell belongs to the calling DSH session and survives individual tool calls, so keep its shell_id. `exec` waits up to wait_ms (default 15 s); when the command is still running the result status is "running" with a request_id — poll with `read` and `result` instead of re-running the command. A second `exec` on a busy shell returns shell_busy.',
    params: SHELL_PARAMS,
    requiredByAction: SHELL_REQUIRED,
    beforeRequest: async ({ action, nodeId }) => {
      if (action === 'open') await requireTerminalSupport(nodeId)
    },
    toolTimeoutMs: 150000,
    timeoutMs: (action, rest) => (action === 'exec' ? clampInt(rest.wait_ms, 0, 120000, 15000) + 20000 : 30000),
    buildRequest(action, rest) {
      switch (action) {
        case 'open':
          return { op: 'shell.open', params: pickDefined(rest, ['cwd', 'title']) }
        case 'exec':
          return {
            op: 'shell.exec',
            params: pickDefined(rest, ['shell_id', 'command', 'wait_ms']),
            enrich: () => ({ shell_id: rest.shell_id }),
          }
        case 'read':
          return { op: 'shell.read', params: pickDefined(rest, ['shell_id', 'max_bytes']) }
        case 'result':
          return { op: 'shell.result', params: { shell_id: rest.shell_id } }
        case 'write':
          return { op: 'shell.write', params: pickDefined(rest, ['shell_id', 'data', 'newline']) }
        case 'signal':
          return { op: 'shell.signal', params: { shell_id: rest.shell_id, signal: rest.signal } }
        case 'list':
          return { op: 'shell.list', params: {} }
        case 'close':
          return { op: 'shell.close', params: { shell_id: rest.shell_id } }
        default:
          throw new Error(`remote_shell: unsupported action "${action}"`)
      }
    },
  })
}

/** `remote_fs` */
function createFsTool() {
  return createActionTool({
    name: 'remote_fs',
    description: 'Read and modify files and directories on a remote Windows node. Paths are absolute Windows paths on that machine. `write` overwrites unless append is set, and creates the file if missing; `move` and `delete` are destructive and cannot be undone remotely. Filesystem operations run independently of shell commands, so they are available while a shell command is running.',
    params: FS_PARAMS,
    requiredByAction: FS_REQUIRED,
    toolTimeoutMs: 100000,
    timeoutMs: action => (action === 'search' || action === 'delete' || action === 'list' ? 90000 : 60000),
    buildRequest(action, rest) {
      switch (action) {
        case 'read':
          return { op: 'fs.read', params: pickDefined(rest, ['path', 'offset', 'max_bytes', 'encoding']) }
        case 'write':
          return { op: 'fs.write', params: pickDefined(rest, ['path', 'data', 'encoding', 'append', 'create_dirs']) }
        case 'list':
          return { op: 'fs.list', params: pickDefined(rest, ['path', 'recursive', 'max_entries']) }
        case 'stat':
          return { op: 'fs.stat', params: { path: rest.path } }
        case 'mkdir':
          return { op: 'fs.mkdir', params: pickDefined(rest, ['path', 'recursive']) }
        case 'move':
          return { op: 'fs.move', params: pickDefined(rest, ['from', 'to', 'overwrite']) }
        case 'delete':
          return { op: 'fs.delete', params: pickDefined(rest, ['path', 'recursive']) }
        case 'search':
          return { op: 'fs.search', params: pickDefined(rest, ['path', 'pattern', 'glob', 'max_matches']) }
        default:
          throw new Error(`remote_fs: unsupported action "${action}"`)
      }
    },
  })
}

/** Refuse to open a shell when the node reports a dialect this Host cannot guide. */
async function requireTerminalSupport(nodeId) {
  const listing = await boundController.listNodes()
  const node = listing.nodes.find(entry => entry.node_id === nodeId)
  if (node === undefined || node.online !== true) return
  const type = node.terminal?.type
  if (typeof type === 'string' && type.length > 0 && !isSupportedTerminalType(type)) {
    throw new Error(`node "${nodeId}" reports unsupported terminal type "${type}"; update the DSH remote-nodes plugin and the Windows node app`)
  }
  if (node.compatibility?.supported === false) {
    throw new Error(`node "${nodeId}" app version ${node.app ?? 'unknown'} is below the minimum supported version ${node.compatibility.min_app}; update the Windows node app`)
  }
}

/** Refuse a transfer before sending when an online older node lacks the op. */
async function requireFileTransferCapability(nodeId) {
  const listing = await boundController.listNodes()
  const node = listing.nodes.find(entry => entry.node_id === nodeId)
  if (node === undefined || node.online !== true) return
  if (Array.isArray(node.capabilities) && !node.capabilities.includes('file_transfer')) {
    throw new Error(`node "${nodeId}" does not support file transfer; update the Windows node app and reconnect`)
  }
}

/** `remote_file_transfer` */
function createFileTransferTool() {
  return {
    name: 'remote_file_transfer',
    description: 'Copy one regular file between the DSH workspace and a remote Windows node. push copies local_path to the node remote_path; pull copies the node remote_path to local_path. Content is streamed in bounded chunks by the Host and never enters the tool result. Both sides use a temporary file plus length and SHA-256 verification before atomic publication. The destination is never overwritten unless overwrite is true. status and cancel use the transfer_id returned by a transfer. Interrupted or unconfirmed operations report status "unknown"; never retry a commit blindly.',
    parameters: buildParamsSchema(TRANSFER_PARAMS, ['action']),
    output: output(renderJson),
    timeoutMs: 24 * 60 * 60 * 1000,
    async execute(args, exec) {
      sessionIdOf(exec)
      const values = readParams('remote_file_transfer', args, TRANSFER_PARAMS)
      if (values.action === undefined) throw new Error('remote_file_transfer: "action" is required')
      requireForAction('remote_file_transfer', values.action, values, TRANSFER_REQUIRED)
      if (boundTransferManager === null) throw new Error('remote_file_transfer is unavailable: transfer manager is not attached')
      const nodeId = await executionNodeId(exec, values.node_id, 'remote_file_transfer')
      await requireFileTransferCapability(nodeId)
      const { node_id: _ignored, ...rest } = values
      const value = await boundTransferManager.execute(exec, { ...rest, node_id: nodeId })
      if (value !== null && typeof value === 'object' && value.node_id === undefined) {
        return { node_id: nodeId, ...value }
      }
      return value
    },
  }
}

/** `remote_browser` */
function createBrowserTool() {
  return createActionTool({
    name: 'remote_browser',
    description: 'Control Chrome on a remote node through its browser bridge. Requires the DSH Browser Bridge Chrome extension to be connected to the node (check action "status"). Call action "snapshot" before clicking or typing: it returns element refs that the other actions accept. Tabs opened by this tool are node-created; user tabs are only touched when explicitly targeted by tab_id. Screenshots are returned as attached images.',
    params: BROWSER_PARAMS,
    requiredByAction: BROWSER_REQUIRED,
    toolTimeoutMs: 150000,
    render: (args, value) => {
      const attachment = value !== null && typeof value === 'object' ? value.attachment : undefined
      if (attachment !== undefined && attachment !== null) {
        return renderImageValue(value, describeImage(value, 'Browser screenshot'))
      }
      return renderJson(args, value)
    },
    timeoutMs: (action, rest) => {
      if (action === 'wait') return clampInt(rest.timeout_ms, 0, 300000, 30000) + 15000
      if (action === 'navigate') return clampInt(rest.wait_ms, 0, 120000, 30000) + 15000
      if (action === 'ensure') return clampInt(rest.timeout_ms, 0, 120000, 30000) + 15000
      if (action === 'snapshot') return 90000
      return 60000
    },
    buildRequest(action, rest) {
      switch (action) {
        case 'status':
          return { op: 'browser.status', params: {} }
        case 'ensure':
          return { op: 'browser.ensure', params: pickDefined(rest, ['launch', 'timeout_ms']) }
        case 'tabs':
          return { op: 'browser.tabs', params: pickDefined(rest, ['browser_id']) }
        case 'open':
          return { op: 'browser.open', params: pickDefined(rest, ['url', 'active', 'browser_id']) }
        case 'close':
          return { op: 'browser.close', params: { tab_id: rest.tab_id } }
        case 'navigate':
          return { op: 'browser.navigate', params: pickDefined(rest, ['tab_id', 'url', 'wait_ms']) }
        case 'snapshot':
          return { op: 'browser.snapshot', params: pickDefined(rest, ['tab_id', 'include_text', 'max_chars', 'max_elements']) }
        case 'click':
          return { op: 'browser.click', params: pickDefined(rest, ['tab_id', 'ref', 'selector', 'x', 'y', 'button', 'click_count']) }
        case 'type':
          return { op: 'browser.type', params: pickDefined(rest, ['tab_id', 'ref', 'selector', 'text', 'clear', 'submit']) }
        case 'key':
          return { op: 'browser.key', params: pickDefined(rest, ['tab_id', 'key', 'modifiers']) }
        case 'eval':
          return { op: 'browser.eval', params: pickDefined(rest, ['tab_id', 'expression', 'await_promise']) }
        case 'screenshot':
          return { op: 'browser.screenshot', params: pickDefined(rest, ['tab_id', 'format', 'quality']), image: true }
        case 'wait':
          return { op: 'browser.wait', params: pickDefined(rest, ['tab_id', 'for', 'selector', 'text', 'url_pattern', 'timeout_ms']) }
        default:
          throw new Error(`remote_browser: unsupported action "${action}"`)
      }
    },
  })
}

/** `remote_desktop_screenshot` (image result). */
function createDesktopScreenshotTool() {
  return {
    name: 'remote_desktop_screenshot',
    description: 'Capture the remote Windows desktop as an attached image. Requires an interactive logged-in desktop; when the Windows session is locked the result reports session_locked. Screenshots do not take the single-operation desktop lock. Prefer format "jpeg" with quality on large screens, because very large PNGs may exceed the attachment limits.',
    parameters: buildParamsSchema(SCREENSHOT_PARAMS, []),
    output: output((_args, value) => renderImageValue(value, describeImage(value, 'Desktop screenshot'))),
    timeoutMs: 60000,
    async execute(args, exec) {
      const sessionId = sessionIdOf(exec)
      const values = readParams('remote_desktop_screenshot', args, SCREENSHOT_PARAMS)
      const nodeId = await executionNodeId(exec, values.node_id, 'remote_desktop_screenshot')
      const outcome = await controllerRequest(
        exec,
        nodeId,
        sessionId,
        { op: 'desktop.screenshot', params: pickDefined(values, ['format', 'quality']) },
        45000,
      )
      if (outcome.ok !== true) return controllerValue(nodeId, outcome)
      const result = isPlainObject(outcome.result) ? outcome.result : {}
      const value = controllerValue(nodeId, { ok: true, result: stripImagePayload(result) })
      return attachImage(result, value, {
        kind: 'Desktop screenshot',
        name: `desktop-screenshot.${result.media_type === 'image/jpeg' ? 'jpg' : 'png'}`,
      })
    },
  }
}

/** `remote_desktop` */
function createDesktopTool() {
  return createActionTool({
    name: 'remote_desktop',
    description: 'Send mouse and keyboard input to, and inspect windows on, the remote Windows desktop. Only one desktop operation runs at a time: a competing call fails fast with desktop_busy (no queueing). When the Windows session is locked every action returns session_locked. Use remote_desktop_screenshot to see the screen first, and "windows"/"focus" to target a specific application window.',
    params: DESKTOP_PARAMS,
    requiredByAction: DESKTOP_REQUIRED,
    toolTimeoutMs: 70000,
    timeoutMs: (action, rest) => (action === 'type'
      ? 30000 + Math.min(30000, (rest.text?.length ?? 0) * 5)
      : 30000),
    buildRequest(action, rest) {
      switch (action) {
        case 'click':
          return { op: 'desktop.click', params: pickDefined(rest, ['x', 'y', 'button', 'double']) }
        case 'move':
          return { op: 'desktop.move', params: { x: rest.x, y: rest.y } }
        case 'type':
          return { op: 'desktop.type', params: pickDefined(rest, ['text', 'interval_ms']) }
        case 'key':
          return { op: 'desktop.key', params: pickDefined(rest, ['keys', 'repeat']) }
        case 'scroll':
          return { op: 'desktop.scroll', params: pickDefined(rest, ['x', 'y', 'delta', 'horizontal']) }
        case 'windows':
          return { op: 'desktop.windows', params: {} }
        case 'focus':
          return { op: 'desktop.focus', params: pickDefined(rest, ['hwnd', 'title']) }
        case 'state':
          return { op: 'desktop.state', params: {} }
        default:
          throw new Error(`remote_desktop: unsupported action "${action}"`)
      }
    },
  })
}

/** `remote_node_resources` */
function createNodeResourcesTool() {
  return {
    name: 'remote_node_resources',
    description: 'List a remote node\'s active resources: shells, running tasks, file transfers, browser instances/tabs, known DSH sessions and the desktop lock. Use it before releasing resources or to understand why an operation reports busy.',
    parameters: buildParamsSchema({ node_id: NODE_ID_PARAM }, []),
    output: output(renderJson),
    timeoutMs: 40000,
    async execute(args, exec) {
      const sessionId = sessionIdOf(exec)
      const values = readParams('remote_node_resources', args, { node_id: NODE_ID_PARAM })
      const nodeId = await executionNodeId(exec, values.node_id, 'remote_node_resources')
      const outcome = await boundController.resources(nodeId, sessionId, {
        signal: exec.signal,
        timeoutMs: 30000,
      })
      return controllerValue(nodeId, outcome)
    },
  }
}

/** `remote_node_release` */
function createNodeReleaseTool() {
  return {
    name: 'remote_node_release',
    description: 'Release resources on a remote node. `scope: "all"` releases every shell, active file transfer, browser tab and desktop lock; `shell`, `browser`, `fs` or `desktop` limit it to one pool, optionally with a resource id. Destructive: node-created browser tabs/windows are closed, shells are terminated, and active transfers are cancelled with their unpublished temporary files removed. Resources are not cleaned up automatically when a DSH session ends.',
    parameters: buildParamsSchema(RELEASE_PARAMS, ['node_id', 'scope']),
    output: output(renderJson),
    timeoutMs: 70000,
    async execute(args, exec) {
      const sessionId = sessionIdOf(exec)
      const nodeId = nodeIdOf(args, 'remote_node_release')
      const values = readParams('remote_node_release', args, RELEASE_PARAMS)
      if (values.scope === undefined) throw new Error('remote_node_release: "scope" is required')
      if (values.id !== undefined && values.scope === 'all') {
        throw new Error('remote_node_release: "id" cannot be combined with scope "all"')
      }
      const outcome = await boundController.release(nodeId, sessionId, values.scope, values.id, {
        signal: exec.signal,
        timeoutMs: 60000,
      })
      return controllerValue(nodeId, outcome)
    },
  }
}

/**
 * Build every remote tool definition.
 * @param {{
 *   controller: import('./controller.js').RemoteNodesController,
 *   ctx: object,
 *   resolveNodeId?: (exec: object, explicitNodeId?: string) => Promise<string|{nodeId:string}>,
 *   transferManager?: { execute: (exec: object, args: object) => Promise<object> },
 * }} options
 * @returns {object[]} raw ToolDefinition objects
 */
export function createRemoteTools({ controller, ctx, resolveNodeId, transferManager }) {
  if (!controller || typeof controller.request !== 'function') {
    throw new TypeError('createRemoteTools requires a RemoteNodesController')
  }
  boundController = controller
  boundNodeResolver = typeof resolveNodeId === 'function' ? resolveNodeId : null
  boundTransferManager = typeof transferManager?.execute === 'function' ? transferManager : null
  imageContext = ctx ?? {}
  const tools = [
    createNodeListTool(),
    createNodeStatusTool(),
    createNodeAdminTool(),
    createShellTool(),
    createFsTool(),
    createFileTransferTool(),
    createBrowserTool(),
    createDesktopScreenshotTool(),
    createDesktopTool(),
    createNodeResourcesTool(),
    createNodeReleaseTool(),
  ]
  if (tools.length !== REMOTE_TOOL_NAMES.length) {
    throw new Error('remote tool set is incomplete')
  }
  return tools
}
