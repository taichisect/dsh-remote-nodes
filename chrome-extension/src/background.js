// MV3 extension service worker: bridge client lifecycle, config resolution,
// tab lifecycle events, options/popup messaging and MV3 keepalive.
//
// Config resolution order (integration contract):
//   1. chrome.storage.local `bridge` (manual options / attach mode)
//   2. bridge-config.json at the extension root (node-managed Chrome copies, tests)
//   3. defaults 127.0.0.1:47831 with an empty token

import { BridgeClient } from './lib/bridge.js';
import { configureOps, executeOp, OP_NAMES } from './lib/ops.js';
import { parseBrowserInfo } from './lib/browser-info.js';
import { CONFIG_FILE_NAME, bridgeUrl, redactBridgeUrl, resolveBridgeConfig, validateOptionsInput } from './lib/config.js';

const EXTENSION_VERSION = chrome.runtime.getManifest().version;
const KEEPALIVE_MS = 20000;

/** @type {BridgeClient|null} */
let client = null;
let lastStatus = null;
let browserId = 'br_unknown';
let configFile = null;
let testMode = false;
let keepaliveTimer = null;
let initPromise = null;
let uiBroadcastTimer = null;
let tabCount = 0;
const tabStateCache = new Map();

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function randomBrowserId() {
  try {
    return `br_${crypto.randomUUID()}`;
  } catch {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return `br_${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
  }
}

function detectBrowserInfo() {
  try {
    const data = typeof navigator !== 'undefined' ? navigator.userAgentData : null;
    return parseBrowserInfo(typeof navigator !== 'undefined' ? navigator.userAgent : '', data || null);
  } catch {
    return { browser_name: 'Chrome', browser_version: '' };
  }
}

/** Minimal chrome.tabs.Tab -> bridge tab payload. */
function tabPayload(tab) {
  return {
    tab_id: tab.id,
    id: tab.id,
    windowId: tab.windowId,
    window_id: tab.windowId,
    title: tab.title || '',
    url: tab.url || tab.pendingUrl || '',
    active: !!tab.active,
    status: tab.status || '',
  };
}

function eventTabPayload(tab) {
  return {
    tab: {
      tab_id: tab.id,
      id: tab.id,
      windowId: tab.windowId,
      window_id: tab.windowId,
      title: tab.title || '',
      url: tab.url || tab.pendingUrl || '',
      active: !!tab.active,
      status: tab.status || '',
    },
  };
}

function setLastError(message) {
  if (!lastStatus) lastStatus = {};
  if (message) {
    lastStatus.last_error = String(message);
    lastStatus.last_error_at_ms = Date.now();
  }
}

// ---------------------------------------------------------------------------
// Status / UI
// ---------------------------------------------------------------------------

function publicStatus() {
  const base = client ? client.statusSnapshot() : { state: 'unconfigured', registered: false };
  return {
    ...base,
    browser_id: browserId,
    extension_version: EXTENSION_VERSION,
    tab_count: tabCount,
    ops: OP_NAMES,
    bridge_config_source: configFile ? 'config-file-available' : 'none',
  };
}

function broadcastStatusSoon() {
  if (uiBroadcastTimer) return;
  uiBroadcastTimer = setTimeout(() => {
    uiBroadcastTimer = null;
    chrome.runtime.sendMessage({ type: 'bridge.status', status: publicStatus() }).catch(() => {});
  }, 50);
}

function handleStatus(status) {
  lastStatus = status;
  if (testMode && client) {
    client.sendLog(status.registered ? 'info' : 'debug', 'bridge status changed', {
      state: status.state,
      registered: status.registered,
      reconnect_attempt: status.reconnect_attempt,
      last_error: status.last_error,
    });
  }
  broadcastStatusSoon();
}

function handleLog(level, message, data) {
  const line = `[dsh-bridge] ${message}`;
  if (level === 'warn') console.warn(line, data || '');
  else if (level === 'info') console.info(line, data || '');
  else console.debug(line, data || '');
  // In test mode forward diagnostics to the fake bridge so the E2E harness can
  // see service-worker behavior without a DevTools connection.
  if (testMode && client) client.sendLog(level, message, data);
}

// ---------------------------------------------------------------------------
// Config resolution
// ---------------------------------------------------------------------------

async function loadConfigFile() {
  try {
    const url = chrome.runtime.getURL(CONFIG_FILE_NAME);
    const response = await fetch(url, { cache: 'no-store' });
    if (!response || !response.ok) return null;
    const parsed = await response.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    // Missing file is the normal case in attach mode / store installs.
    return null;
  }
}

async function resolveAndApplyConfig() {
  const stored = await chrome.storage.local.get('bridge');
  const storedBridge = stored && stored.bridge;
  const resolved = resolveBridgeConfig(storedBridge, configFile);
  testMode = resolved.fileTestMode === true;
  if (client) {
    configureOps({
      browserId,
      browserName: detectBrowserInfo().browser_name,
      browserVersion: detectBrowserInfo().browser_version,
      extensionVersion: EXTENSION_VERSION,
    });
    client.configure(resolved.config, { source: resolved.source, testMode });
    handleLog('info', 'bridge config resolved', {
      source: resolved.source,
      host: resolved.config.host,
      port: resolved.config.port,
      has_token: !!resolved.config.token,
      test_mode: testMode,
    });
    if (testMode) {
      client.sendLog('info', 'extension config', {
        source: resolved.source,
        host: resolved.config.host,
        port: resolved.config.port,
        extension_version: EXTENSION_VERSION,
        browser_id: browserId,
        bridge_url: resolved.config.token ? redactBridgeUrl(bridgeUrl(resolved.config)) : '',
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Register payload / command handler
// ---------------------------------------------------------------------------

async function buildRegisterPayload() {
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({});
  } catch (err) {
    handleLog('warn', 'chrome.tabs.query failed while registering', { message: String((err && err.message) || err) });
  }
  tabCount = tabs.length;
  for (const tab of tabs) tabStateCache.set(tab.id, tabStateCache.get(tab.id) || tabPayload(tab));
  const info = detectBrowserInfo();
  return {
    browserId,
    browserName: info.browser_name,
    browserVersion: info.browser_version,
    extensionVersion: EXTENSION_VERSION,
    tabs: tabs.map((tab) => ({ tab_id: tab.id, title: tab.title || '', url: tab.url || tab.pendingUrl || '' })),
  };
}

async function commandHandler(op, params) {
  if (testMode && client) client.sendLog('debug', 'command', { op, tab_id: params && params.tab_id });
  const result = await executeOp(op, params);
  if (testMode && client) client.sendLog('debug', 'command done', { op, result_keys: Object.keys(result || {}) });
  return result;
}

// ---------------------------------------------------------------------------
// Tab lifecycle events (browser_event frames)
// ---------------------------------------------------------------------------

function emitBrowserEvent(event, payload) {
  if (!client || !client.registered) return;
  client.emitBrowserEvent(event, payload);
}

function sendTabEvent(event, tab, extra) {
  emitBrowserEvent(event, { ...eventTabPayload(tab), ...(extra || {}) });
}

function installTabListeners() {
  chrome.tabs.onCreated.addListener((tab) => {
    tabCount += 1;
    tabStateCache.set(tab.id, tabPayload(tab));
    sendTabEvent('tab_created', tab, { reason: 'created' });
  });

  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    const prev = tabStateCache.get(tabId);
    const next = {
      ...(prev || {}),
      ...tabPayload(tab),
    };
    const unchanged = prev && prev.title === next.title && prev.url === next.url && prev.status === next.status && prev.active === next.active;
    tabStateCache.set(tabId, next);
    if (unchanged) return;
    sendTabEvent('tab_updated', tab, {
      changed: Object.keys(changeInfo || {}),
      reason: changeInfo && changeInfo.status ? `status:${changeInfo.status}` : 'updated',
    });
  });

  chrome.tabs.onRemoved.addListener((tabId, removeInfo) => {
    tabCount = Math.max(0, tabCount - 1);
    tabStateCache.delete(tabId);
    emitBrowserEvent('tab_removed', { tab_id: tabId, window_id: removeInfo ? removeInfo.windowId : null });
  });

  chrome.tabs.onActivated.addListener((activeInfo) => {
    chrome.tabs.get(activeInfo.tabId).then(
      (tab) => {
        tabStateCache.set(tab.id, tabPayload(tab));
        sendTabEvent('tab_updated', tab, { reason: 'activated', active: true, window_id: activeInfo.windowId });
      },
      () => {
        /* tab already gone */
      },
    );
  });
}

// ---------------------------------------------------------------------------
// Keepalive (MV3 service worker)
// ---------------------------------------------------------------------------

function startKeepalive() {
  if (keepaliveTimer) return;
  // A WebSocket connection with traffic keeps an MV3 service worker alive
  // (Chrome 116+); during reconnect backoff a periodic chrome.* API call keeps
  // the idle timer from expiring so the retry loop is not suspended.
  keepaliveTimer = setInterval(() => {
    try {
      if (client) client.heartbeatTick();
    } catch {
      /* ignore */
    }
    try {
      chrome.runtime.getPlatformInfo().catch(() => {});
    } catch {
      /* ignore */
    }
  }, KEEPALIVE_MS);
}

// ---------------------------------------------------------------------------
// Messaging with options page / popup
// ---------------------------------------------------------------------------

async function ensureReady() {
  if (!initPromise) initPromise = init();
  await initPromise;
}

function respondAsync(handler) {
  return (message, sender, sendResponse) => {
    Promise.resolve()
      .then(() => handler(message || {}, sender))
      .then((result) => sendResponse(result))
      .catch((err) => {
        sendResponse({ ok: false, error: { code: 'internal', message: String((err && err.message) || err) } });
      });
    return true;
  };
}

function installMessageListener() {
  chrome.runtime.onMessage.addListener(
    respondAsync(async (message) => {
      switch (message.type) {
        case 'bridge.status': {
          await ensureReady();
          return { ok: true, status: publicStatus(), browser_id: browserId };
        }
        case 'bridge.reconnect':
        case 'bridge.testConnection': {
          await ensureReady();
          if (!client) return { ok: false, error: { code: 'internal', message: 'bridge client not initialized' } };
          client.forceReconnect();
          const waited = await client.waitUntil(() => client.registered, 6000);
          return { ok: waited.ok, status: publicStatus(), elapsed_ms: waited.elapsed_ms };
        }
        case 'settings.get': {
          await ensureReady();
          const stored = await chrome.storage.local.get('bridge');
          const resolved = resolveBridgeConfig(stored && stored.bridge, configFile);
          return {
            ok: true,
            config: resolved.config,
            source: resolved.source,
            has_config_file: !!configFile,
            browser_id: browserId,
            extension_version: EXTENSION_VERSION,
          };
        }
        case 'settings.save': {
          const validated = validateOptionsInput(message.config || {});
          if (!validated.ok) return { ok: false, error: { code: 'bad_request', message: validated.errors.join('; ') } };
          await chrome.storage.local.set({ bridge: validated.config });
          await ensureReady();
          return { ok: true, config: validated.config };
        }
        case 'settings.clear': {
          await chrome.storage.local.remove('bridge');
          await ensureReady();
          return { ok: true };
        }
        default:
          return { ok: false, error: { code: 'bad_request', message: `unknown message type: ${message.type}` } };
      }
    }),
  );
}

function installStorageListener() {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local' || !changes.bridge) return;
    void (async () => {
      await ensureReady();
      await resolveAndApplyConfig();
    })();
  });
}

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------

async function init() {
  const storedId = await chrome.storage.local.get('browser_id');
  browserId = (storedId && typeof storedId.browser_id === 'string' && storedId.browser_id) || randomBrowserId();
  if (!storedId || storedId.browser_id !== browserId) {
    await chrome.storage.local.set({ browser_id: browserId });
  }
  const info = detectBrowserInfo();
  configureOps({
    browserId,
    browserName: info.browser_name,
    browserVersion: info.browser_version,
    extensionVersion: EXTENSION_VERSION,
  });
  configFile = await loadConfigFile();
  client = new BridgeClient({
    getRegisterPayload: buildRegisterPayload,
    commandHandler,
    onStatus: handleStatus,
    log: handleLog,
  });
  client.setBrowserId(browserId);
  startKeepalive();
  try {
    tabCount = (await chrome.tabs.query({})).length;
  } catch {
    /* ignore */
  }
  await resolveAndApplyConfig();
  handleLog('info', 'service worker initialized', {
    extension_version: EXTENSION_VERSION,
    browser_id: browserId,
    config_source: client.statusSnapshot().config_source,
    has_config_file: !!configFile,
  });
  return client;
}

// Install synchronous listeners first so a service-worker wake-up event is not
// missed while async init() is still loading storage/config.
installTabListeners();
installMessageListener();
installStorageListener();

chrome.runtime.onStartup.addListener(() => {
  void (async () => {
    await ensureReady();
    if (client && !client.registered) client.forceReconnect();
  })();
});

chrome.runtime.onInstalled.addListener(() => {
  void ensureReady();
});

chrome.runtime.onSuspend.addListener(() => {
  if (client) {
    client.emitBrowserEvent('browser_closing', { reason: 'service_worker_suspend' });
  }
});

// Kick off initialization (no top-level await: service worker install must not
// be blocked on storage/network promises).
initPromise = init();
initPromise.catch((err) => {
  console.error('[dsh-bridge] initialization failed', err);
});
