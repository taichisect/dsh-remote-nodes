/**
 * Client bundle tests without a browser: the bundle is loaded through a stub
 * module loader, its factory is called with a stub module table, and `apply`
 * runs against a recording client context. Rendered React output is not
 * asserted here (the real page check covers that); this file covers the
 * registration contract, locale dictionaries, stylesheet lifecycle, pure
 * display helpers, the shared console store/mutations, and the optional `@`
 * node-reference source (candidates, codec, pick, cleanup and degradation).
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

/** Style elements created through the stubbed document. */
const headChildren = []
let captured = null

globalThis.window = {
  __ModuleLoader__: {
    load(spec) {
      captured = spec
    },
  },
  location: { protocol: 'https:', host: 'dsh.example:9090', href: 'https://dsh.example:9090/' },
  addEventListener() {},
  removeEventListener() {},
  innerWidth: 1280,
  innerHeight: 800,
  setTimeout,
  clearTimeout,
}

globalThis.document = {
  hidden: false,
  activeElement: null,
  getElementById() {
    return null
  },
  createElement(tag) {
    return {
      tagName: tag,
      id: '',
      style: {},
      textContent: '',
      setAttribute() {},
      remove() {
        const index = headChildren.indexOf(this)
        if (index >= 0) headChildren.splice(index, 1)
      },
    }
  },
  head: {
    appendChild(element) {
      headChildren.push(element)
    },
  },
  body: { appendChild() {} },
  addEventListener() {},
  removeEventListener() {},
}

await import('../client.js')

const ReactStub = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  Fragment: Symbol('Fragment'),
  useId: () => ':test:',
  useRef: () => ({ current: null }),
  useEffect: () => {},
  useLayoutEffect: () => {},
  useState: value => [value, () => {}],
  useCallback: fn => fn,
  useMemo: fn => fn(),
  useSyncExternalStore: () => null,
}

const reactDomStub = { createPortal: node => node }
const plugin = captured.factory(id => (id === 'react' ? ReactStub : reactDomStub))

/**
 * Recording client context standing in for the browser Cordis context.
 *
 * `ctx.inject(deps, callback)` mirrors Cordis optional service injection: the
 * callback runs only while every requested service exists. `inputTriggers` is
 * absent unless requested, exactly like a page that predates that service.
 */
function createClientContext({ withInputTriggers = true, withSidebarRightTabs = false } = {}) {
  const localeRegistrations = []
  const slotRegistrations = []
  const effects = []
  const inputSources = []
  const translate = {}
  const ctx = {
    effect(fn, label) {
      const disposer = fn()
      effects.push({ label, disposer })
      return disposer
    },
    locale: {
      register(ns, dicts) {
        localeRegistrations.push({ ns, dicts })
        for (const [locale, dict] of Object.entries(dicts)) translate[locale] = { ...(translate[locale] ?? {}), ...dict }
        return () => {}
      },
      bind() {
        return (key, params) => {
          let template = translate.zh?.[key] ?? translate.en?.[key] ?? key
          if (params) {
            template = template.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match))
          }
          return template
        }
      },
    },
    slots: {
      inject(key, callback) {
        return callback()
      },
      register(options, component) {
        slotRegistrations.push({ options, component })
        return () => {}
      },
    },
    layout: { selectPanel() {} },
  }
  if (withInputTriggers) {
    ctx.inputTriggers = {
      registerSource(source) {
        const entry = { source, active: true }
        inputSources.push(entry)
        return () => {
          entry.active = false
        }
      },
    }
  }
  if (withSidebarRightTabs) {
    const rightTabTypes = []
    ctx.sidebarRightTabs = {
      register(options) {
        rightTabTypes.push(options)
        return () => {}
      },
    }
    ctx.rightTabTypes = rightTabTypes
  }
  ctx.inject = (deps, callback) => {
    if (typeof callback !== 'function' || deps.some(dependency => ctx[dependency] === undefined)) return undefined
    return callback(ctx)
  }
  return { ctx, localeRegistrations, slotRegistrations, effects, translate, inputSources }
}

/** Activate the bundle against a fresh recording context. */
function activate(options) {
  const harness = createClientContext(options)
  plugin.apply(harness.ctx)
  return harness
}

/** Translate through the plugin's own zh/en dictionaries. */
function makeTranslate(locale = 'zh') {
  const dict = plugin.__test.DICT[locale]
  return (key, params) => {
    let template = dict[key] ?? key
    if (params) {
      template = template.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match))
    }
    return template
  }
}

/** One owner state payload with the given node rows. */
function nodeState(nodes) {
  return {
    instance_id: 'inst_test',
    channel_path: '/remote-nodes/channel',
    nodes,
    pairings: [],
    now_ms: 1_700_000_000_000,
  }
}

/** Answer every fetch with one owner state payload and record the requests. */
function stubStateFetch(state) {
  const requests = []
  globalThis.fetch = async (url, init = {}) => {
    requests.push({ url, method: init.method ?? 'GET' })
    return {
      ok: true,
      status: 200,
      async json() {
        return state
      },
    }
  }
  return requests
}

/** One candidate request as the trigger pipeline would build it. */
function candidateRequest(query = '', signal = new AbortController().signal) {
  return { query, quoted: false, position: 'inline', drilled: false, signal }
}

/** The apply-created console store, reached the way the panel gets it. */
function storeOf(harness) {
  return harness.slotRegistrations.find(entry => entry.options.name === 'conversation.composer.dock').options.inject().store
}

/** Run every recorded effect disposer in reverse (the unload order). */
function unload(harness) {
  for (const effect of [...harness.effects].reverse()) {
    if (typeof effect.disposer === 'function') effect.disposer()
  }
}

test('module loader id is the package name', () => {
  assert.equal(captured.id, 'dsh-remote-nodes')
})

test('plugin exports the client services it needs', () => {
  // `inputTriggers` is optional and reached through ctx.inject, so the module
  // never waits for (or loses the panel to) a page without the @ service.
  assert.deepEqual(plugin.inject, ['slots', 'locale', 'layout'])
  assert.equal(typeof plugin.apply, 'function')
})

test('locale dictionaries cover both baseline locales with the same keys', () => {
  const harness = activate()
  assert.equal(harness.localeRegistrations.length, 1)
  const registration = harness.localeRegistrations[0]
  assert.equal(registration.ns, 'remote-nodes-ui')
  const zhKeys = Object.keys(registration.dicts.zh).sort()
  const enKeys = Object.keys(registration.dicts.en).sort()
  assert.deepEqual(zhKeys, enKeys)
  assert.equal(registration.dicts.zh['sidebar.label'], '远程节点')
  assert.equal(registration.dicts.en['sidebar.label'], 'Remote nodes')
  assert.equal(registration.dicts.zh['ref.section'], '远程节点')
  assert.equal(registration.dicts.en['ref.section'], 'Remote nodes')
  assert.equal(registration.dicts.zh['ref.description'], '{status} · #{id}')
})

test('apply registers the sidebar entry, the main page and the composer pill', () => {
  const harness = activate()
  const byName = new Map(harness.slotRegistrations.map(entry => [entry.options.name, entry]))
  assert.deepEqual([...byName.keys()].sort(), ['conversation.composer.dock', 'main', 'sidebar.panellist', 'sidebar.right.pane.tab', 'sidebar.right.tab.guide.entry'])

  const sidebar = byName.get('sidebar.panellist').options
  assert.equal(sidebar.id, 'remote-nodes')
  assert.equal(sidebar.order, 20)
  assert.equal(sidebar.label(), '远程节点')

  const main = byName.get('main').options
  assert.equal(main.key, 'remote-nodes')
  assert.equal(main.locale, 'remote-nodes-ui')
  const mainProps = main.inject()
  assert.equal(typeof mainProps.store.refresh, 'function')

  const dock = byName.get('conversation.composer.dock').options
  assert.equal(dock.id, 'remote-nodes')
  assert.equal(dock.order, 5)
  const dockProps = dock.inject()
  assert.equal(typeof dockProps.openPanel, 'function')
  assert.equal(typeof dockProps.store.retain, 'function')
})

test('the stylesheet is added once and removed on unload', () => {
  headChildren.length = 0
  const harness = activate()
  assert.equal(headChildren.length, 1)
  assert.equal(headChildren[0].id, 'dsh-remote-nodes-style')
  const style = headChildren[0].textContent
  assert.match(style, /\.drn-page\{/)
  assert.equal(style.includes('--dsw-alias-bg-base') || style.includes('--dsw-alias-bg-layer-1'), true)
  for (const effect of [...harness.effects].reverse()) {
    if (typeof effect.disposer === 'function') effect.disposer()
  }
  assert.equal(headChildren.length, 0)
})

test('pure helpers: paired and online node selection', () => {
  const { pairedNodes, onlineNodes } = plugin.__test
  const data = {
    nodes: [
      { node_id: 'a', online: true, revoked: false },
      { node_id: 'b', online: false, revoked: false },
      { node_id: 'c', online: true, revoked: true },
    ],
  }
  assert.deepEqual(pairedNodes(data).map(node => node.node_id), ['a', 'b'])
  assert.deepEqual(onlineNodes(data).map(node => node.node_id), ['a'])
  assert.deepEqual(pairedNodes(null), [])
})

test('pure helpers: relative time and countdown', () => {
  const t = makeTranslate('zh')
  const now = 1_700_000_000_000
  assert.equal(plugin.__test.relativeTime(t, now - 2_000, now), '刚刚')
  assert.equal(plugin.__test.relativeTime(t, now - 12_000, now), '12 秒前')
  assert.equal(plugin.__test.relativeTime(t, now - 5 * 60_000, now), '5 分钟前')
  assert.equal(plugin.__test.relativeTime(t, now - 3 * 3_600_000, now), '3 小时前')
  assert.equal(plugin.__test.relativeTime(t, now - 2 * 86_400_000, now), '2 天前')
  assert.equal(plugin.__test.relativeTime(t, null, now), '从未')
  assert.equal(plugin.__test.elapsedText(t, 30_000), '不到 1 分钟')
  assert.equal(plugin.__test.elapsedText(t, 5 * 60_000), '5 分钟')
  assert.equal(plugin.__test.elapsedText(t, 3 * 3_600_000), '3 小时')
  assert.equal(plugin.__test.elapsedText(t, 2 * 86_400_000), '2 天')
  assert.equal(plugin.__test.countdownText(65_000), '1:05')
  assert.equal(plugin.__test.countdownText(0), '0:00')
})

test('pure helpers: node status and activity tags', () => {
  const t = makeTranslate('zh')
  const { nodeStatus, activityTags } = plugin.__test
  assert.equal(nodeStatus(t, { revoked: true }).key, 'revoked')
  assert.equal(nodeStatus(t, { online: true }).text, '已连接')
  assert.equal(nodeStatus(t, { online: false }).text, '离线')

  assert.deepEqual(activityTags(t, { online: true, running: 2, desktop_busy: false, queued: 0 }).map(tag => tag.label), ['任务运行中 · 2'])
  assert.deepEqual(activityTags(t, { online: true, desktop_busy: true }).map(tag => tag.label), ['桌面接管中'])
  assert.deepEqual(activityTags(t, { online: true, desktop_busy: false, running: 0 }).map(tag => tag.label), ['空闲'])
  assert.deepEqual(
    activityTags(t, { online: true, queued: 3, browser: { extension_connected: true } }).map(tag => tag.label),
    ['空闲', '排队 3', '浏览器已连接'],
  )
})

test('pure helpers: channel URL follows the page origin', () => {
  assert.equal(plugin.__test.channelUrl('/remote-nodes/channel'), 'wss://dsh.example:9090/remote-nodes/channel')
  assert.equal(plugin.__test.channelUrl(undefined), 'wss://dsh.example:9090/remote-nodes/channel')
})

test('console store: refresh publishes data and the mutations POST then refetch', async () => {
  const requests = []
  const state = {
    instance_id: 'inst_test',
    channel_path: '/remote-nodes/channel',
    nodes: [{ node_id: 'node_1', name: 'DESKTOP-01', online: true, revoked: false }],
    pairings: [],
    now_ms: 1_700_000_000_000,
  }
  globalThis.fetch = async (url, init = {}) => {
    requests.push({ url, method: init.method ?? 'GET', body: init.body })
    return {
      ok: true,
      status: 200,
      async json() {
        return state
      },
    }
  }
  const store = plugin.__test.createConsoleStore()
  const seen = []
  const unsubscribe = store.subscribe(() => seen.push(store.getSnapshot()))
  try {
    await store.refresh()
    assert.equal(store.getSnapshot().data.nodes[0].node_id, 'node_1')
    assert.equal(seen.length, 1)

    const pairing = await store.actions.pairBegin()
    assert.equal(pairing.instance_id, 'inst_test')
    assert.deepEqual(requests.map(request => `${request.method} ${request.url}`), [
      'GET /remote-nodes-admin/state',
      'POST /remote-nodes-admin/pair-begin',
      'GET /remote-nodes-admin/state',
    ])

    await store.actions.rename('node_1', '工作电脑')
    assert.deepEqual(JSON.parse(requests[3].body), { node_id: 'node_1', name: '工作电脑' })

    await store.actions.deleteDevice('node_1')
    assert.equal(requests[5].url, '/remote-nodes-admin/delete')
    assert.deepEqual(JSON.parse(requests[5].body), { node_id: 'node_1' })
  } finally {
    unsubscribe()
    store.dispose()
  }
})

test('console store: a failed refresh keeps the last data and reports the error', async () => {
  globalThis.fetch = async () => ({
    ok: false,
    status: 403,
    async json() {
      return { code: 'forbidden', message: 'owner access required' }
    },
  })
  const store = plugin.__test.createConsoleStore()
  try {
    await store.refresh()
    const snapshot = store.getSnapshot()
    assert.equal(snapshot.data, null)
    assert.equal(snapshot.error.message, 'owner access required')
  } finally {
    store.dispose()
  }
})

test('console store: a mutation failure carries the Host error code', async () => {
  globalThis.fetch = async () => ({
    ok: false,
    status: 404,
    async json() {
      return { code: 'unknown_node', message: 'unknown node "node_x"' }
    },
  })
  const store = plugin.__test.createConsoleStore()
  try {
    await assert.rejects(store.actions.deleteDevice('node_x'), error => error.code === 'unknown_node' && /unknown node/.test(error.message))
  } finally {
    store.dispose()
  }
})

test('the @ source registers through inputTriggers and unloads with its effect', () => {
  const harness = activate()
  assert.equal(harness.inputSources.length, 1)
  const entry = harness.inputSources[0]
  const { source } = entry
  assert.equal(source.trigger, '@')
  assert.equal(source.name, 'remote-nodes')
  // The native `@file`/`@session` source is named "reference"; never take it.
  assert.notEqual(source.name, 'reference')
  assert.equal(source.order, 10)
  assert.equal(source.showGroupTitle, false)
  assert.equal(typeof source.candidates, 'function')
  assert.equal(typeof source.onPick, 'function')
  assert.equal(typeof source.codec.clipboardText, 'function')
  assert.equal(typeof source.codec.serialize, 'function')
  // Typed `@name` text is neither decorated nor claimed: the source declares no
  // lexicon, no space/enter adjudication hooks and no preview binding.
  assert.equal(source.lexicon, undefined)
  assert.equal(source.matchSpace, undefined)
  assert.equal(source.matchEnter, undefined)
  assert.equal(source.openReference, undefined)
  unload(harness)
  assert.equal(entry.active, false)
})

test('apply still provides the panel and dock without the optional inputTriggers service', () => {
  const harness = activate({ withInputTriggers: false })
  assert.deepEqual(harness.inputSources, [])
  assert.deepEqual(
    harness.slotRegistrations.map(entry => entry.options.name).sort(),
    ['conversation.composer.dock', 'main', 'sidebar.panellist', 'sidebar.right.pane.tab', 'sidebar.right.tab.guide.entry'],
  )
  // locale + stylesheet + console store + terminal slots; no @ source effect was created.
  assert.deepEqual(harness.effects.map(effect => effect.label), [
    'remote-nodes: locale dictionaries',
    'remote-nodes: stylesheet',
    'remote-nodes: console store',
    'remote-nodes: terminal tab body',
    'remote-nodes: terminal guide entry',
  ])
  assert.equal(typeof storeOf(harness).refresh, 'function')
  unload(harness)
})

test('@ candidates read the owner state route: paired only, online first, stable ids', async () => {
  const state = nodeState([
    { node_id: 'node_aaaaaaaaaaaaaaaa', name: 'Work PC', online: false, revoked: false },
    { node_id: 'node_bbbbbbbbbbbbbbbb', name: 'Work PC', online: true, revoked: false },
    { node_id: 'node_cccccccccccccccc', name: 'Old node', online: true, revoked: true },
  ])
  const requests = stubStateFetch(state)
  const harness = activate()
  try {
    const { source } = harness.inputSources[0]
    const session = { sessionId: 'session_test' }
    const rows = await source.candidates(session, candidateRequest(''))
    // One read of the existing owner API, no new connection or mutation.
    assert.deepEqual(requests.map(request => `${request.method} ${request.url}`), [
      'GET /remote-nodes-admin/state',
    ])
    assert.deepEqual(rows.map(row => row.value), [
      'node_bbbbbbbbbbbbbbbb',
      'node_aaaaaaaaaaaaaaaa',
    ])
    assert.deepEqual(rows.map(row => row.name), [
      'node_bbbbbbbbbbbbbbbb',
      'node_aaaaaaaaaaaaaaaa',
    ])
    assert.deepEqual(rows.map(row => row.label), ['Work PC', 'Work PC'])
    assert.equal(rows[0].description, '已连接 · #bbbbbbbb')
    assert.equal(rows[1].description, '离线 · #aaaaaaaa')
    // Same display name stays distinguishable by the stable id and short id.
    assert.notEqual(rows[0].name, rows[1].name)
    assert.notEqual(rows[0].description, rows[1].description)
    assert.equal(rows[0].section, '远程节点')
    assert.equal(typeof rows[0].icon, 'function')
    assert.equal(rows.every(row => row.value === row.name), true)

    const byName = await source.candidates(session, candidateRequest('wOrK'))
    assert.deepEqual(byName.map(row => row.value), [
      'node_bbbbbbbbbbbbbbbb',
      'node_aaaaaaaaaaaaaaaa',
    ])
    const byId = await source.candidates(session, candidateRequest('NODE_BBBB'))
    assert.deepEqual(byId.map(row => row.value), ['node_bbbbbbbbbbbbbbbb'])
    const missing = await source.candidates(session, candidateRequest('zzz'))
    assert.deepEqual(missing, [])
    // The fresh snapshot is reused instead of refetching on every keystroke.
    assert.equal(requests.length, 1)
  } finally {
    unload(harness)
  }
})

test('@ candidates return nothing when the state route fails or the query is aborted', async () => {
  globalThis.fetch = async () => ({
    ok: false,
    status: 403,
    async json() {
      return { code: 'forbidden', message: 'owner access required' }
    },
  })
  const failed = activate()
  try {
    const { source } = failed.inputSources[0]
    const rows = await source.candidates({ sessionId: 'session_test' }, candidateRequest(''))
    assert.deepEqual(rows, [])
  } finally {
    unload(failed)
  }

  stubStateFetch(nodeState([{ node_id: 'node_dddddddddddddddd', name: 'Rack', online: true, revoked: false }]))
  const aborted = activate()
  try {
    const { source } = aborted.inputSources[0]
    const controller = new AbortController()
    controller.abort()
    const rows = await source.candidates({ sessionId: 'session_test' }, candidateRequest('', controller.signal))
    assert.deepEqual(rows, [])
  } finally {
    unload(aborted)
  }
})

test('a pick inserts a node reference whose ref is the node id and label is the current name', async () => {
  const nodeId = 'node_eeeeeeeeeeeeeeee'
  const state = nodeState([{ node_id: nodeId, name: '工作电脑', online: true, revoked: false }])
  stubStateFetch(state)
  const harness = activate()
  try {
    const { source } = harness.inputSources[0]
    const store = storeOf(harness)
    const session = { sessionId: 'session_test' }
    const rows = await source.candidates(session, candidateRequest(''))
    const picked = source.onPick({
      candidate: rows[0],
      session,
      position: 'inline',
      via: 'menu',
      action: 'pick',
      span: { start: 0, end: 1, draftRev: 1 },
    })
    assert.deepEqual(picked, {
      insert: {
        source: 'remote-nodes',
        ref: nodeId,
        label: '工作电脑',
        clipboardText: '@[工作电脑](dsh-remote-node:node_eeeeeeeeeeeeeeee)',
      },
    })
    // The chip uses the neutral @ marker; no file/session appearance is invented.
    assert.equal(picked.insert.appearance, undefined)

    // A rename after the menu snapshot still labels the pick with the live name.
    state.nodes[0].name = '工作电脑 2'
    await store.refresh()
    const renamed = source.onPick({
      candidate: rows[0],
      session,
      position: 'inline',
      via: 'menu',
      action: 'pick',
      span: { start: 0, end: 1, draftRev: 1 },
    })
    assert.equal(renamed.insert.ref, nodeId)
    assert.equal(renamed.insert.label, '工作电脑 2')
    assert.equal(renamed.insert.clipboardText, '@[工作电脑 2](dsh-remote-node:node_eeeeeeeeeeeeeeee)')
  } finally {
    unload(harness)
  }
})

test('codec emits the same canonical mention for clipboard and model projections', async () => {
  const nodeId = 'node_ffffffffffffffff'
  const state = nodeState([{ node_id: nodeId, name: 'Rack [A] \\ B', online: true, revoked: false }])
  stubStateFetch(state)
  const harness = activate()
  try {
    const { source } = harness.inputSources[0]
    await source.candidates({ sessionId: 'session_test' }, candidateRequest(''))
    const token = `@[Rack [A\\] \\\\ B](dsh-remote-node:${nodeId})`
    assert.equal(source.codec.clipboardText(nodeId), token)
    assert.equal(await source.codec.serialize(nodeId, new AbortController().signal), token)
    // A deleted row degrades to the node id as the visible label.
    assert.equal(
      source.codec.clipboardText('node_missing'),
      '@[node_missing](dsh-remote-node:node_missing)',
    )
  } finally {
    unload(harness)
  }
})


test('client: right-sidebar terminal tab type and body register when services exist', () => {
  const harness = createClientContext({ withSidebarRightTabs: true })
  plugin.apply(harness.ctx)
  const tab = harness.ctx.rightTabTypes.find(entry => entry.kind === 'remote-nodes-terminal')
  assert.ok(tab)
  assert.equal(tab.id, 'dsh-remote-nodes-terminal')
  assert.equal(tab.multiple, true)
  assert.equal(tab.keepMounted, true)
  assert.equal(tab.priority, 'extension')
  assert.equal(typeof tab.title(), 'string')
  const body = harness.slotRegistrations.find(entry => entry.options.name === 'sidebar.right.pane.tab')
  assert.ok(body)
  assert.equal(body.options.key, 'dsh-remote-nodes-terminal')
  assert.equal(typeof body.component, 'function')
  const guide = harness.slotRegistrations.find(entry => entry.options.name === 'sidebar.right.tab.guide.entry')
  assert.ok(guide)
  assert.equal(guide.options.key, 'dsh-remote-nodes-terminal')
  assert.equal(typeof guide.component, 'function')
})
