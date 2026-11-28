/**
 * dsh-remote-nodes — DSH Host bundle wiring.
 *
 * Owns the reverse-node WebSocket channel (`/remote-nodes/channel`), the node
 * registry and every `remote_*` agent tool. This file only performs wiring and
 * config validation; the protocol lives in `lib/`.
 *
 * Design: docs/design.md. Wire protocol: docs/protocol.md.
 *
 * @module host-plugin/index
 */

import { Registry, defaultStateFile } from './lib/registry.js'
import { ChannelServer } from './lib/channel.js'
import { RemoteNodesController } from './lib/controller.js'
import { createRemoteTools } from './lib/tools.js'
import { createNodeTargetResolver, installNodeReferenceContext } from './lib/node-refs.js'
import { createTransferManager } from './lib/transfer.js'
import { createAdminApi, STATE_PATH, PAIR_BEGIN_PATH, RENAME_PATH, DELETE_PATH } from './lib/admin-api.js'
import { TerminalBridge, TERMINAL_PATH } from './lib/terminal-bridge.js'
import { createTerminalAssetRoutes } from './lib/terminal-assets.js'
import { isValidChannelPath, DEFAULT_RECONNECT_GRACE_MS, DEFAULT_MAX_PENDING_PER_SESSION } from './lib/protocol.js'
import {
  DIALECT_SKILL_DESCRIPTION,
  DIALECT_SKILL_NAME,
  loadDialectSkillContent,
  terminalGuidanceText,
} from './lib/dialects.js'

export const name = 'remote-nodes'
export const inject = ['tools', 'webServer', 'workingDirectory', 'sandboxPolicy']

/** Config keys accepted by the patch row (all optional). */
const SUPPORTED_CONFIG_KEYS = new Set(['channelPath', 'reconnectGraceMs', 'maxPendingPerSession', 'stateFile'])

const DEFAULT_CHANNEL_PATH = '/remote-nodes/channel'

/** Whether a value is a plain object. */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Validate the patch-row config. Bad config fails activation with a clear
 * message instead of crashing on the first tool call.
 */
function validateConfig(raw) {
  const config = raw === undefined || raw === null ? {} : raw
  if (!isPlainObject(config)) {
    throw new Error('remote-nodes: config must be a YAML mapping/object')
  }
  for (const key of Object.keys(config)) {
    if (!SUPPORTED_CONFIG_KEYS.has(key)) {
      throw new Error(`remote-nodes: unknown config key "${key}" (supported: ${[...SUPPORTED_CONFIG_KEYS].join(', ')})`)
    }
  }

  let channelPath = DEFAULT_CHANNEL_PATH
  if (config.channelPath !== undefined) {
    if (!isValidChannelPath(config.channelPath)) {
      throw new Error('remote-nodes: config.channelPath must be an absolute path such as "/remote-nodes/channel"')
    }
    channelPath = config.channelPath
  }

  let reconnectGraceMs = DEFAULT_RECONNECT_GRACE_MS
  if (config.reconnectGraceMs !== undefined) {
    if (!Number.isInteger(config.reconnectGraceMs)
      || config.reconnectGraceMs < 1000
      || config.reconnectGraceMs > 60 * 60 * 1000) {
      throw new Error('remote-nodes: config.reconnectGraceMs must be an integer between 1000 and 3600000')
    }
    reconnectGraceMs = config.reconnectGraceMs
  }

  let maxPendingPerSession = DEFAULT_MAX_PENDING_PER_SESSION
  if (config.maxPendingPerSession !== undefined) {
    if (!Number.isInteger(config.maxPendingPerSession)
      || config.maxPendingPerSession < 1
      || config.maxPendingPerSession > 4096) {
      throw new Error('remote-nodes: config.maxPendingPerSession must be an integer between 1 and 4096')
    }
    maxPendingPerSession = config.maxPendingPerSession
  }

  let stateFile
  if (config.stateFile !== undefined) {
    if (typeof config.stateFile !== 'string' || config.stateFile.trim().length === 0) {
      throw new Error('remote-nodes: config.stateFile must be a non-empty path string')
    }
    stateFile = config.stateFile
  }

  return { channelPath, reconnectGraceMs, maxPendingPerSession, stateFile }
}

/** Resolve the Cordis logger facade, falling back to a no-op logger. */
function makeLogger(ctx) {
  try {
    if (typeof ctx?.logger === 'function') {
      const logger = ctx.logger('remote-nodes')
      if (logger && typeof logger.info === 'function') return logger
    }
  } catch {
    // fall through to the no-op logger
  }
  const noop = () => {}
  return { debug: noop, info: noop, warn: noop, error: noop }
}

/**
 * Activate the bundle.
 * @param {object} ctx - Cordis context with `tools` and `webServer` services
 * @param {object} [config] - optional patch-row config
 */
export function apply(ctx, config) {
  const settings = validateConfig(config)
  const logger = makeLogger(ctx)

  const registry = new Registry({
    stateFile: settings.stateFile ?? defaultStateFile(),
    logger,
  })
  const channel = new ChannelServer({
    registry,
    logger,
    config: {
      reconnectGraceMs: settings.reconnectGraceMs,
      maxPendingPerSession: settings.maxPendingPerSession,
    },
  })
  const controller = new RemoteNodesController({
    registry,
    channel,
    logger,
    config: { channelPath: settings.channelPath },
  })
  const terminalBridge = new TerminalBridge({ channel, controller, logger })

  // 1) Reverse-channel upgrade route.
  ctx.effect(() => {
    const dispose = ctx.webServer.registerUpgrade({
      path: settings.channelPath,
      auth: 'anonymous',
      handler(req, socket, head) {
        channel.handleUpgrade(req, socket, head)
      },
    })
    logger.info?.(`remote-nodes: channel route registered at ${settings.channelPath} (unauthenticated HTTP layer; node credentials are checked in the first frame)`)
    return dispose
  }, 'remote-nodes.channel')

  // 2) Owner console API for the Web GUI panel and the conversation status pill.
  const admin = createAdminApi({ controller, logger })
  ctx.effect(() => {
    const routes = [
      { kind: 'exact', path: STATE_PATH, auth: 'required', handler: admin.state },
      { kind: 'exact', path: PAIR_BEGIN_PATH, auth: 'required', handler: admin.pairBegin },
      { kind: 'exact', path: RENAME_PATH, auth: 'required', handler: admin.rename },
      { kind: 'exact', path: DELETE_PATH, auth: 'required', handler: admin.deleteNode },
    ]
    const disposers = []
    try {
      for (const route of routes) disposers.push(ctx.webServer.register(route))
    } catch (error) {
      for (const dispose of disposers.reverse()) dispose()
      throw error
    }
    logger.info?.(`remote-nodes: console API registered at /remote-nodes-admin (owner-only)`)
    return () => {
      for (const dispose of disposers.reverse()) dispose()
    }
  }, 'remote-nodes.admin-api')

  // 2a) Owner-only vendored xterm assets for the terminal tab.
  ctx.effect(() => {
    const disposers = []
    try {
      for (const route of createTerminalAssetRoutes()) disposers.push(ctx.webServer.register(route))
    } catch (error) {
      for (const dispose of disposers.reverse()) dispose()
      throw error
    }
    logger.info?.('remote-nodes: terminal assets registered (owner-only)')
    return () => {
      for (const dispose of disposers.reverse()) dispose()
    }
  }, 'remote-nodes.terminal-assets')

  // 2b) Owner-only terminal bridge for the right-sidebar xterm tabs.
  ctx.effect(() => {
    const dispose = ctx.webServer.registerUpgrade({
      path: TERMINAL_PATH,
      auth: 'required',
      handler(req, socket, head, peer) {
        if (peer?.principal?.kind !== 'owner') {
          socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
          return
        }
        terminalBridge.handleUpgrade(req, socket, head, peer)
      },
    })
    logger.info?.(`remote-nodes: terminal bridge registered at ${TERMINAL_PATH} (owner-only)`)
    return dispose
  }, 'remote-nodes.terminal-bridge')

  // 3) Structured @node references. The pre-step listener records the
  // current turn's selection as normal sourced user context; the tool resolver
  // turns that selection into an omitted node_id or rejects a conflict before
  // any request reaches a node.
  ctx.effect(
    () => installNodeReferenceContext(ctx, { registry, logger }),
    'remote-nodes.node-references',
  )
  const nodeTargets = createNodeTargetResolver({ controller })
  const transferManager = createTransferManager({ controller, ctx, logger })

  // 4) Agent tools.
  const tools = createRemoteTools({
    controller,
    ctx,
    resolveNodeId: (exec, explicitNodeId) => nodeTargets.resolve(exec, { node_id: explicitNodeId }),
    transferManager,
  })
  for (const tool of tools) {
    ctx.effect(() => ctx.tools.register(tool), `remote-nodes.tool(${tool.name})`)
  }

  // 4b) Terminal dialect guidance. The section is static; the authoritative
  // dialect is the shell's shell_kind in each tool result. The long reference
  // is a package skill so it loads only when the model asks for it. Both are
  // optional: a composition without systemPrompt/skills keeps the tools.
  const guidanceText = terminalGuidanceText()
  if (typeof ctx.inject === 'function') {
    ctx.inject(['systemPrompt', 'skills', 'tools'], scope => {
      scope.effect(() => scope.systemPrompt.section({
        name: 'remote-nodes:terminal-dialects',
        order: 1050,
        text: context => {
          const visible = scope.tools.get('remote_shell', context?.scope, context?.toolSet)
          return visible === undefined ? '' : guidanceText
        },
        interpolate: false,
        retirement: 'The remote node terminal guidance no longer applies.',
      }), 'remote-nodes.dialect-section')
      scope.effect(() => scope.skills.register({
        name: DIALECT_SKILL_NAME,
        description: DIALECT_SKILL_DESCRIPTION,
        content: loadDialectSkillContent(),
        source: 'bundled',
      }), 'remote-nodes.dialect-skill')
    })
  }

  // 5) Load persisted state and announce readiness.
  void registry.ready.then(() => {
    const nodeCount = registry.listNodes().length
    logger.info?.(`remote-nodes: ready — instance ${registry.instanceId}, ${nodeCount} paired node(s), ${tools.length} remote tools`)
  }).catch(error => {
    logger.error?.(`remote-nodes: failed to load the node registry: ${error?.message ?? error}`)
  })

  // 6) Teardown: settle pending requests, close sockets, flush the registry.
  ctx.effect(() => () => {
    try {
      terminalBridge.dispose()
    } catch (error) {
      logger.warn?.(`remote-nodes: terminal bridge dispose failed: ${error?.message ?? error}`)
    }
    try {
      controller.dispose()
    } catch (error) {
      logger.warn?.(`remote-nodes: channel dispose failed: ${error?.message ?? error}`)
    }
    void registry.dispose().catch(error => {
      logger.warn?.(`remote-nodes: registry dispose failed: ${error?.message ?? error}`)
    })
  }, 'remote-nodes.dispose')
}
