/**
 * Static xterm assets for the right-sidebar terminal tab.
 *
 * The assets are vendored from @xterm/xterm 6.0.0 and @xterm/addon-fit 0.11.0
 * (MIT) so the client plugin keeps its no-bundler, no-shared-module layout.
 * Routes are owner-only; the browser loads them with its same-origin Cookie.
 *
 * @module host-plugin/lib/terminal-assets
 */

import { readFileSync } from 'node:fs'

/** Shared route prefix. */
export const TERMINAL_ASSET_PREFIX = '/remote-nodes-admin/assets'

const ASSETS = new Map()
for (const [name, type] of [
  ['xterm.js', 'text/javascript; charset=utf-8'],
  ['addon-fit.js', 'text/javascript; charset=utf-8'],
  ['xterm.css', 'text/css; charset=utf-8'],
]) {
  const body = readFileSync(new URL(`./client-assets/${name}`, import.meta.url))
  ASSETS.set(`${TERMINAL_ASSET_PREFIX}/${name}`, { body, type })
}

function isOwner(peer) {
  return peer?.principal?.kind === 'owner'
}

/** Build the exact HTTP routes served by the Host Web server. */
export function createTerminalAssetRoutes() {
  return [...ASSETS].map(([path, asset]) => ({
    kind: 'exact',
    path,
    auth: 'required',
    handler(req, res, peer) {
      if (!isOwner(peer)) {
        res.statusCode = 403
        res.setHeader('content-type', 'text/plain; charset=utf-8')
        res.setHeader('cache-control', 'no-store')
        res.end('forbidden')
        return
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.statusCode = 405
        res.setHeader('allow', 'GET, HEAD')
        res.end()
        return
      }
      res.statusCode = 200
      res.setHeader('content-type', asset.type)
      res.setHeader('cache-control', 'private, max-age=3600')
      res.setHeader('content-length', String(asset.body.byteLength))
      if (req.method === 'HEAD') res.end()
      else res.end(asset.body)
    },
  }))
}
