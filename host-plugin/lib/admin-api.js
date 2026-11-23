/**
 * Owner console API for the remote-nodes plugin.
 *
 * The DSH Web GUI panel and the conversation status pill read and mutate the
 * registry through these routes. They are registered on the existing Web
 * server with `auth: 'required'`, and every handler re-checks that the Peer is
 * the owner before answering, so a remotely paired browser can never manage
 * nodes.
 *
 * Operations call the same {@link import('./controller.js').RemoteNodesController}
 * methods the `remote_node_admin` agent tool uses; there is no second
 * implementation of pairing, rename or device deletion.
 *
 * @module host-plugin/lib/admin-api
 */

import { ControllerError } from './controller.js'

/** Route prefix shared by every console route. */
export const ADMIN_PREFIX = '/remote-nodes-admin'
/** GET the console state: nodes plus usable pairing codes. */
export const STATE_PATH = `${ADMIN_PREFIX}/state`
/** POST create a one-time pairing code. */
export const PAIR_BEGIN_PATH = `${ADMIN_PREFIX}/pair-begin`
/** POST rename a paired node. */
export const RENAME_PATH = `${ADMIN_PREFIX}/rename`
/** POST delete a paired node, its credential and its registry row. */
export const DELETE_PATH = `${ADMIN_PREFIX}/delete`

/** JSON bodies here are a few short fields; anything larger is a client bug. */
const MAX_BODY_BYTES = 16 * 1024

/** JSON response; state is live, so never cache it. */
function sendJson(res, status, payload) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

/** 405 carrying the route's single supported method. */
function sendMethodNotAllowed(res, allow) {
  res.statusCode = 405
  res.setHeader('allow', allow)
  res.end()
}

/** Whether the admitted Peer is the local owner. */
function isOwner(peer) {
  return peer?.principal?.kind === 'owner'
}

/** Collect a bounded request body as UTF-8 text; null past the ceiling. */
async function readBoundedBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.byteLength
    if (size > MAX_BODY_BYTES) {
      // Drain the remainder so the refusal is a readable response, not a socket cut.
      req.resume()
      return null
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** The declared media type without parameters, lowercased. */
function contentTypeEssence(req) {
  return String(req.headers['content-type'] ?? '').split(';', 1)[0]?.trim().toLowerCase() ?? ''
}

/**
 * Reject a mutating request a browser sent from another origin.
 *
 * The owner Cookie is SameSite-protected, so this is defence in depth: it also
 * refuses a same-site-but-other-app page and any request a page constructs
 * with another Origin.
 */
function isSameOrigin(req) {
  const site = req.headers['sec-fetch-site']
  if (typeof site === 'string' && site.length > 0 && site !== 'same-origin' && site !== 'none') return false
  const origin = req.headers.origin
  if (typeof origin === 'string' && origin.length > 0) {
    try {
      if (new URL(origin).host !== req.headers.host) return false
    } catch {
      return false
    }
  }
  return true
}

/** Parse a JSON object body; null when the text is not an object. */
function parseObjectBody(text) {
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : null
}

/** HTTP status for a controller error code. */
function statusForCode(code) {
  switch (code) {
    case 'bad_request':
      return 400
    case 'unknown_node':
      return 404
    case 'revoked':
    case 'offline':
      return 409
    case 'host_reloading':
      return 503
    default:
      return 500
  }
}

/** Answer a controller failure with its stable code and message. */
function fail(res, error, logger) {
  if (error instanceof ControllerError) {
    sendJson(res, statusForCode(error.code), { code: error.code, message: error.message })
    return
  }
  logger.warn?.(`remote-nodes: admin API failed: ${error?.message ?? error}`)
  sendJson(res, 500, { code: 'internal', message: 'the DSH host failed to complete the request' })
}

/**
 * Build the console handlers.
 *
 * @param {{
 *   controller: import('./controller.js').RemoteNodesController,
 *   logger?: object,
 * }} options
 */
export function createAdminApi({ controller, logger = {} }) {
  /**
   * Shared admission for one route: owner, method, and (for POST) a same-origin
   * JSON body. Returns the parsed body for POST routes and `true` for GET.
   * A refused request is answered here and yields `null`.
   */
  async function admit(req, res, peer, method) {
    if (!isOwner(peer)) {
      sendJson(res, 403, { code: 'forbidden', message: 'owner access required' })
      return null
    }
    if (req.method !== method) {
      sendMethodNotAllowed(res, method)
      return null
    }
    if (method === 'GET') return true
    if (contentTypeEssence(req) !== 'application/json') {
      sendJson(res, 415, { code: 'unsupported-media-type', message: 'content-type must be application/json' })
      return null
    }
    if (!isSameOrigin(req)) {
      sendJson(res, 403, { code: 'forbidden', message: 'cross-origin request refused' })
      return null
    }
    let text
    try {
      text = await readBoundedBody(req)
    } catch {
      sendJson(res, 400, { code: 'bad-request', message: 'request body unreadable' })
      return null
    }
    if (text === null) {
      sendJson(res, 413, { code: 'payload-too-large', message: 'request body is too large' })
      return null
    }
    if (text.trim().length === 0) return {}
    const body = parseObjectBody(text)
    if (body === null) {
      sendJson(res, 400, { code: 'bad-request', message: 'request body must be a JSON object' })
      return null
    }
    return body
  }

  /** One required non-empty string field from a parsed body. */
  function requireString(res, body, field) {
    const value = body?.[field]
    if (typeof value !== 'string' || value.trim().length === 0) {
      sendJson(res, 400, { code: 'bad-request', message: `"${field}" must be a non-empty string` })
      return null
    }
    return value
  }

  /** GET /state — nodes plus usable pairing codes. */
  async function state(req, res, peer) {
    if ((await admit(req, res, peer, 'GET')) === null) return
    try {
      sendJson(res, 200, await controller.adminState())
    } catch (error) {
      fail(res, error, logger)
    }
  }

  /** POST /pair-begin — issue a one-time pairing code. */
  async function pairBegin(req, res, peer) {
    const body = await admit(req, res, peer, 'POST')
    if (body === null) return
    try {
      const pairing = await controller.pairBegin()
      logger.info?.(`remote-nodes: console issued a pairing code (expires in ${Math.round(pairing.ttl_ms / 1000)} s)`)
      sendJson(res, 200, {
        instance_id: pairing.instance_id,
        pairing_code: pairing.pairing_code,
        channel_path: pairing.channel_path,
        expires_at_ms: pairing.expires_at_ms,
        ttl_ms: pairing.ttl_ms,
      })
    } catch (error) {
      fail(res, error, logger)
    }
  }

  /** POST /rename — change a node's Host-side display name. */
  async function rename(req, res, peer) {
    const body = await admit(req, res, peer, 'POST')
    if (body === null) return
    try {
      const nodeId = requireString(res, body, 'node_id')
      if (nodeId === null) return
      const name = requireString(res, body, 'name')
      if (name === null) return
      const node = await controller.rename(nodeId, name)
      logger.info?.(`remote-nodes: console renamed node ${node.node_id}`)
      sendJson(res, 200, { node_id: node.node_id, name: node.name })
    } catch (error) {
      fail(res, error, logger)
    }
  }

  /** POST /delete — disconnect the device, discard its credential and drop the row. */
  async function deleteNode(req, res, peer) {
    const body = await admit(req, res, peer, 'POST')
    if (body === null) return
    try {
      const nodeId = requireString(res, body, 'node_id')
      if (nodeId === null) return
      const result = await controller.deleteNode(nodeId)
      logger.info?.(`remote-nodes: console deleted node ${result.node_id}`)
      sendJson(res, 200, result)
    } catch (error) {
      fail(res, error, logger)
    }
  }

  return { state, pairBegin, rename, deleteNode }
}
