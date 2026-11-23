// DSH Web GUI verification over Chrome DevTools Protocol.
//
// Drives the real DSH page (already signed in) and checks the Remote nodes
// client half: sidebar entry, management panel, pairing dialog, rename
// round-trip, delete confirmation, legacy-row cleanup, dark/light rendering and the conversation
// status pill. Screenshots land in build/e2e/ui/.
//
// Prerequisites
//   1. Start a local Chrome with a scratch profile and a CDP port:
//        chrome --headless=new --remote-debugging-port=9222
//               --user-data-dir=<scratch> "https://<dsh>/?token=<launch-token>"
//   2. Sign in to the owner DSH page in that Chrome.
//   3. DSH_ORIGIN=https://<your-dsh-origin> node scripts/verify-ui.mjs verify
//      Set DSH_CDP when the CDP endpoint is not http://127.0.0.1:9222.
//
// Modes: inspect (dump sidebar/panel state + one screenshot) | verify (all checks,
// prints one JSON report). Exit code is non-zero when a check fails.

import { writeFile, mkdir } from 'node:fs/promises'
import path from 'node:path'

const CDP_HTTP = process.env.DSH_CDP ?? 'http://127.0.0.1:9222'
const DSH_ORIGIN = process.env.DSH_ORIGIN ?? ''
const SHOT_DIR = path.resolve('build/e2e/ui')

async function connect() {
  const targets = await (await fetch(`${CDP_HTTP}/json/list`)).json()
  const origin = DSH_ORIGIN.replace(/\/$/, '')
  if (origin === '') {
    throw new Error('set DSH_ORIGIN to the DSH Web origin, e.g. https://dsh.example.com')
  }
  const page = targets.find(target => target.type === 'page' && target.url.startsWith(origin))
  if (page === undefined) throw new Error(`no DSH page target: ${targets.map(t => t.url).join(', ')}`)
  const socket = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true })
    socket.addEventListener('error', reject, { once: true })
  })
  let nextId = 1
  const pending = new Map()
  const events = []
  socket.addEventListener('message', message => {
    let payload
    try {
      payload = JSON.parse(message.data)
    } catch {
      return
    }
    if (payload.id !== undefined) {
      const entry = pending.get(payload.id)
      if (!entry) return
      pending.delete(payload.id)
      if (payload.error) entry.reject(new Error(`${payload.error.message} (${payload.error.code})`))
      else entry.resolve(payload.result)
      return
    }
    events.push(payload)
  })
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++
    pending.set(id, { resolve, reject })
    socket.send(JSON.stringify({ id, method, params }))
  })
  const evaluate = async (expression, { awaitPromise = true } = {}) => {
    const result = await send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise,
      userGesture: true,
    })
    if (result.exceptionDetails) {
      const description = result.exceptionDetails.exception?.description ?? result.exceptionDetails.text
      throw new Error(`page exception: ${description}`)
    }
    return result.result?.value
  }
  const waitFor = async (expression, { timeoutMs = 15000, intervalMs = 250, label = expression } = {}) => {
    const started = Date.now()
    for (;;) {
      try {
        const value = await evaluate(expression)
        if (value) return value
      } catch {
        // Page may be mid-reload; retry until the timeout.
      }
      if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`)
      await new Promise(resolve => setTimeout(resolve, intervalMs))
    }
  }
  const screenshot = async name => {
    const result = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
    await mkdir(SHOT_DIR, { recursive: true })
    const file = path.join(SHOT_DIR, name)
    await writeFile(file, Buffer.from(result.data, 'base64'))
    return file
  }
  return { send, evaluate, waitFor, screenshot, events, close: () => socket.close() }
}

const CLICK_TEXT = text => `(() => {
  const nodes = [...document.querySelectorAll('button, [role="button"], a')]
  const target = nodes.find(node => (node.textContent || '').trim() === ${JSON.stringify(text)})
  if (!target) return 'NOT_FOUND'
  target.click()
  return 'CLICKED'
})()`

const BODY_TEXT = `document.body.innerText`

async function inspect(cdp) {
  await cdp.send('Page.enable')
  await cdp.send('Runtime.enable')
  await cdp.waitFor(`document.querySelector('[data-sidebar-scrollport]') !== null`, { label: 'sidebar' })
  const report = await cdp.evaluate(`(() => {
    const sidebarButtons = [...document.querySelectorAll('[data-sidebar-scrollport] button')].map(button => ({
      text: (button.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 60),
      title: button.getAttribute('title'),
      aria: button.getAttribute('aria-label'),
      hasSvg: button.querySelector('svg') !== null,
      expanded: button.getAttribute('aria-expanded'),
    })).filter(entry => entry.text.length > 0 || entry.aria)
    const mainHeadings = [...document.querySelectorAll('main h1, main h2, [class*="main"] h1, [class*="main"] h2')]
      .map(node => (node.textContent || '').trim()).slice(0, 10)
    return {
      title: document.title,
      url: location.href,
      dark: document.body.getAttribute('data-ds-dark-theme'),
      bodyHead: document.body.innerText.slice(0, 200),
      sidebarButtons,
      mainHeadings,
      sessionRows: [...document.querySelectorAll('[data-session-id], [role="listitem"]')].length,
      pill: document.querySelector('.drn-pill')?.textContent ?? null,
      panel: document.querySelector('.drn-page') !== null,
    }
  })()`)
  console.log(JSON.stringify(report, null, 2))
  const file = await cdp.screenshot('verify-initial.png')
  console.log('screenshot:', file)
}

async function verify(cdp) {
  const results = {}
  const problems = []
  const check = (name, condition, detail) => {
    results[name] = { ok: Boolean(condition), detail }
    if (!condition) problems.push(`${name}: ${detail}`)
  }
  const consoleState = () => cdp.evaluate(`fetch('/remote-nodes-admin/state', { credentials: 'same-origin' }).then(r => r.json())`)
  const rowHasNode = nodeId => `[...document.querySelectorAll('.drn-row')].some(row => (row.innerText || '').includes(${JSON.stringify(nodeId)}))`
  const clickRowButton = (nodeId, label) => cdp.evaluate(`(() => {
    const row = [...document.querySelectorAll('.drn-row')].find(candidate => (candidate.innerText || '').includes(${JSON.stringify(nodeId)}))
    if (!row) return 'ROW_NOT_FOUND'
    const button = [...row.querySelectorAll('button')].find(candidate => (candidate.textContent || '').trim() === ${JSON.stringify(label)})
    if (!button) return 'BUTTON_NOT_FOUND'
    button.click()
    return 'CLICKED'
  })()`)
  const modalText = () => cdp.evaluate(`document.querySelector('.drn-modal')?.innerText.replace(/\\s+/g, ' ').trim() ?? null`)

  await cdp.send('Page.enable')
  await cdp.send('Runtime.enable')
  await cdp.waitFor(`document.querySelector('[data-sidebar-scrollport]') !== null`, { label: 'sidebar ready' })

  // 1) Owner API reachable from the page context.
  const apiStatus = await cdp.evaluate(`fetch('/remote-nodes-admin/state', { credentials: 'same-origin' }).then(r => r.status)`)
  check('owner-api', apiStatus === 200, `GET /remote-nodes-admin/state -> ${apiStatus}`)
  const before = await consoleState()

  // 2) Sidebar entry present with the localized label and an icon.
  const sidebar = await cdp.evaluate(`(() => {
    const row = [...document.querySelectorAll('[data-sidebar-scrollport] button')]
      .find(button => (button.textContent || '').trim() === '远程节点')
    if (!row) return { found: false }
    const rect = row.getBoundingClientRect()
    return {
      found: true,
      hasSvg: row.querySelector('svg') !== null,
      text: (row.textContent || '').trim(),
      box: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) },
      order: [...row.parentElement.parentElement.querySelectorAll('button')]
        .map(button => (button.textContent || '').trim()).filter(Boolean),
    }
  })()`)
  check('sidebar-entry', sidebar.found === true && sidebar.hasSvg === true, JSON.stringify(sidebar))
  await cdp.screenshot('sidebar-entry.png')

  // 3) Clicking the entry selects the management panel.
  const click = await cdp.evaluate(CLICK_TEXT('远程节点'))
  check('sidebar-click', click === 'CLICKED', click)
  await cdp.waitFor(`document.querySelector('.drn-page') !== null`, { label: 'management panel' })
  const paired = before.nodes.filter(node => node.revoked !== true).length
  const online = before.nodes.filter(node => node.revoked !== true && node.online === true).length
  const panel = await cdp.evaluate(`(() => {
    const page = document.querySelector('.drn-page')
    const rows = [...document.querySelectorAll('.drn-row')].map(row => (row.innerText || '').replace(/\\s+/g, ' ').trim())
    const buttons = [...page.querySelectorAll('button')].map(button => (button.textContent || '').trim()).filter(Boolean)
    return { rows, buttons, summary: document.querySelector('.drn-summary')?.innerText ?? null }
  })()`)
  check('panel-rows', before.nodes.every(node => panel.rows.some(row => row.includes(node.node_id))), JSON.stringify(panel.rows))
  check('panel-summary', (panel.summary ?? '').includes(`已配对 ${paired} · 在线 ${online}`), panel.summary)
  check('panel-buttons', ['刷新', '添加设备'].every(text => panel.buttons.includes(text)), JSON.stringify(panel.buttons))

  // 3b) Theme: capture the active theme, emulate the other one through the body
  // marker the theme presenter owns, capture it, then restore the active theme.
  const darkMarker = await cdp.evaluate(`document.body.hasAttribute('data-ds-dark-theme')`)
  if (darkMarker) {
    await cdp.screenshot('panel-dark.png')
    await cdp.evaluate(`document.body.removeAttribute('data-ds-dark-theme')`)
    await new Promise(resolve => setTimeout(resolve, 400))
    await cdp.screenshot('panel-light.png')
    await cdp.evaluate(`document.body.setAttribute('data-ds-dark-theme', '')`)
    await new Promise(resolve => setTimeout(resolve, 200))
  } else {
    await cdp.screenshot('panel-light.png')
    await cdp.evaluate(`document.body.setAttribute('data-ds-dark-theme', '')`)
    await new Promise(resolve => setTimeout(resolve, 400))
    await cdp.screenshot('panel-dark.png')
    await cdp.evaluate(`document.body.removeAttribute('data-ds-dark-theme')`)
    await new Promise(resolve => setTimeout(resolve, 200))
  }

  // 4) Pairing dialog issues a real code.
  await cdp.evaluate(CLICK_TEXT('添加设备'))
  await cdp.waitFor(`document.querySelector('.drn-code') !== null`, { label: 'pairing code' })
  const pairing = await cdp.evaluate(`(() => {
    const dialog = document.querySelector('.drn-modal')
    return {
      code: document.querySelector('.drn-code')?.textContent ?? null,
      meta: dialog?.innerText.replace(/\\s+/g, ' ').slice(0, 400) ?? null,
      hasChannel: (dialog?.innerText ?? '').includes('wss://'),
    }
  })()`)
  check('pair-code-format', /^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(pairing.code ?? ''), pairing.code)
  check('pair-channel-url', pairing.hasChannel === true, pairing.meta)
  await cdp.screenshot('pair-dialog.png')
  const cancel = await cdp.evaluate(CLICK_TEXT('取消'))
  check('pair-cancel', cancel === 'CLICKED', cancel)
  await cdp.waitFor(`document.querySelector('.drn-modal') === null`, { label: 'dialog closed' })

  // 5) Rename round-trip with the current name (no visible change).
  await cdp.evaluate(CLICK_TEXT('重命名'))
  await cdp.waitFor(`document.querySelector('#drn-rename-input') !== null`, { label: 'rename dialog' })
  const rename = await cdp.evaluate(CLICK_TEXT('保存'))
  check('rename-save', rename === 'CLICKED', rename)
  await cdp.waitFor(`document.querySelector('.drn-notice') !== null`, { label: 'rename notice' })
  const notice = await cdp.evaluate(`document.querySelector('.drn-notice')?.innerText ?? null`)
  check('rename-notice', /已重命名/.test(notice ?? ''), notice)
  await cdp.waitFor(`document.querySelector('.drn-modal') === null`, { label: 'rename dialog closed' })

  // 6) Delete confirmation: wording is shown, and cancel keeps the device.
  const activeNode = before.nodes.find(node => node.revoked !== true && node.node_id)
  if (activeNode === undefined) {
    problems.push('delete-dialog: no active node to open the confirmation on')
  } else {
    const opened = await clickRowButton(activeNode.node_id, '删除设备')
    check('delete-dialog-open', opened === 'CLICKED', opened)
    await cdp.waitFor(`document.querySelector('.drn-modal') !== null`, { label: 'delete dialog' })
    const body = await modalText()
    check('delete-dialog-copy', /必须重新配对/.test(body ?? '') && /移除/.test(body ?? ''), body)
    const dismissed = await cdp.evaluate(CLICK_TEXT('取消'))
    check('delete-dialog-cancel', dismissed === 'CLICKED', dismissed)
    await cdp.waitFor(`document.querySelector('.drn-modal') === null`, { label: 'delete dialog closed' })
    const afterCancel = await consoleState()
    check('delete-cancel-keeps-node', afterCancel.nodes.some(node => node.node_id === activeNode.node_id), activeNode.node_id)
  }

  // 7) Agent-deleted devices: the registry row must disappear, never be archived.
  const deleteNodeViaUi = async (node, label) => {
    const clicked = await clickRowButton(node.node_id, '删除设备')
    check(`${label}-delete-click`, clicked === 'CLICKED', clicked)
    if (clicked !== 'CLICKED') return false
    await cdp.waitFor(`document.querySelector('.drn-modal') !== null`, { label: `${label} delete dialog` })
    const body = await modalText()
    check(`${label}-delete-copy`, /必须重新配对/.test(body ?? ''), body)
    const confirmed = await cdp.evaluate(CLICK_TEXT('删除'))
    check(`${label}-delete-confirm`, confirmed === 'CLICKED', confirmed)
    await cdp.waitFor(`!${rowHasNode(node.node_id)}`, { label: `${label} row removed` })
    const after = await consoleState()
    check(`${label}-delete-removed`, after.nodes.every(candidate => candidate.node_id !== node.node_id), node.node_id)
    return true
  }
  const legacyRevoked = before.nodes.filter(node => node.revoked === true)
  for (const node of legacyRevoked) {
    check('legacy-row-deletable', await deleteNodeViaUi(node, `legacy-${node.node_id.slice(-6)}`), node.node_id)
  }
  const fakeNode = before.nodes.find(node => typeof node.name === 'string' && node.name.startsWith('UI-FAKE'))
  if (fakeNode === undefined) {
    problems.push('fake-delete: no UI-FAKE node is paired; online delete was not exercised')
  } else {
    const deleted = await deleteNodeViaUi(fakeNode, 'fake')
    if (deleted) {
      const after = await consoleState()
      check('no-archived-rows', after.nodes.every(node => node.revoked !== true), JSON.stringify(after.nodes.map(node => ({ id: node.node_id, revoked: node.revoked }))))
    }
  }
  await new Promise(resolve => setTimeout(resolve, 500))
  await cdp.screenshot('panel-after-delete.png')

  // 8) Composer dock pill inside a real session: the count matches the live API.
  const live = await consoleState()
  const expectedOnline = live.nodes.filter(node => node.revoked !== true && node.online === true).length
  const openedSession = await cdp.evaluate(`(() => {
    const rows = [...document.querySelectorAll('[data-sidebar-scrollport] [data-row-key^="session:"]')]
    const row = rows.find(candidate => !(candidate.textContent || '').includes('新会话')) ?? rows[rows.length - 1]
    if (!row) return { opened: false }
    row.click()
    return { opened: true, text: (row.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80) }
  })()`)

  let dock = null
  if (openedSession.opened) {
    try {
      await cdp.waitFor(`document.querySelector('.drn-pill') !== null`, { label: 'dock pill', timeoutMs: 12000 })
      dock = await cdp.evaluate(`(() => {
        const pill = document.querySelector('.drn-pill')
        return { text: (pill?.textContent || '').trim(), expanded: pill?.getAttribute('aria-expanded') }
      })()`)
      check('dock-pill', dock.text === `已连接节点：${expectedOnline}`, `${dock.text} (expected ${expectedOnline})`)
      await cdp.evaluate(`document.querySelector('.drn-pill').click()`)
      await cdp.waitFor(`document.querySelector('.drn-popover') !== null`, { label: 'dock popover' })
      const popover = await cdp.evaluate(`(() => {
        const panel = document.querySelector('.drn-popover')
        return {
          text: (panel?.innerText || '').replace(/\\s+/g, ' ').trim(),
          tags: [...panel.querySelectorAll('.drn-tag')].map(tag => tag.textContent),
          link: [...panel.querySelectorAll('button')].map(button => (button.textContent || '').trim()),
        }
      })()`)
      check('dock-popover', live.nodes.some(node => node.online && !node.revoked && popover.text.includes(node.name)) && popover.tags.length > 0, JSON.stringify(popover))
      await cdp.screenshot('dock-open.png')
      const manage = await cdp.evaluate(CLICK_TEXT('管理远程节点'))
      check('dock-manage-link', manage === 'CLICKED', manage)
      await cdp.waitFor(`document.querySelector('.drn-page') !== null`, { label: 'panel opened from dock' })
    } catch (error) {
      problems.push(`dock: ${error.message}`)
    }
  } else {
    problems.push('dock: no session row found')
  }

  // 9) No uncaught page exceptions from the plugin.
  const exceptions = cdp.events
    .filter(event => event.method === 'Runtime.exceptionThrown')
    .map(event => event.params?.exceptionDetails?.text ?? 'exception')
  check('no-page-exceptions', exceptions.length === 0, exceptions.join('; ') || 'none')

  console.log(JSON.stringify({ results, problems, before: { nodes: before.nodes.map(node => ({ id: node.node_id, name: node.name, online: node.online, revoked: node.revoked })) }, sessionOpen: openedSession, dock }, null, 2))
  if (problems.length > 0) process.exitCode = 1
}

const mode = process.argv[2] ?? 'inspect'
const cdp = await connect()
try {
  if (mode === 'inspect') await inspect(cdp)
  else if (mode === 'verify') await verify(cdp)
  else throw new Error(`unknown mode ${mode}`)
} finally {
  cdp.close()
}
