/**
 * Client bundle tests without a browser: the bundle is loaded through a stub
 * module loader, its factory is called with a stub module table, and `apply`
 * runs against a recording client context. Rendered React output is not
 * asserted here (the real page check covers that); this file covers the
 * registration contract, locale dictionaries, stylesheet lifecycle, pure
 * display helpers and the shared console store/mutations.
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

/** Recording client context standing in for the browser Cordis context. */
function createClientContext() {
  const localeRegistrations = []
  const slotRegistrations = []
  const effects = []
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
  return { ctx, localeRegistrations, slotRegistrations, effects, translate }
}

/** Activate the bundle against a fresh recording context. */
function activate() {
  const harness = createClientContext()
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

test('module loader id is the package name', () => {
  assert.equal(captured.id, 'dsh-remote-nodes')
})

test('plugin exports the client services it needs', () => {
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
})

test('apply registers the sidebar entry, the main page and the composer pill', () => {
  const harness = activate()
  const byName = new Map(harness.slotRegistrations.map(entry => [entry.options.name, entry]))
  assert.deepEqual([...byName.keys()].sort(), ['conversation.composer.dock', 'main', 'sidebar.panellist'])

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
