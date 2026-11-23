// Browser operations exposed over the node <-> extension bridge (docs/protocol.md §7).
// All chrome.* access lives here (plus background.js for lifecycle wiring).
//
// Errors are thrown as OpError and always end up as {code, message} in a
// command_result frame using the docs/protocol.md §4.6 error codes.

import { pageSnapshot, pageClick, pageType, pageKey, pageWait } from './page-functions.js';
import { screenshotFromDataUrl } from './image-meta.js';
import { mapChromeError, valueType } from './protocol.js';

export class OpError extends Error {
  constructor(code, message) {
    super(String(message || 'operation failed'));
    this.name = 'OpError';
    this.code = code || 'internal';
  }
}

const MAX_EVAL_BYTES = 200000;
const DEBUGGER_PROTOCOL_VERSION = '1.3';

const RUNTIME = {
  browserId: 'br_unknown',
  browserName: 'Chrome',
  browserVersion: '',
  extensionVersion: '1.0.0',
};

/** Called once by background.js after storage/config load. */
export function configureOps(info) {
  Object.assign(RUNTIME, info || {});
}

export function getRuntimeInfo() {
  return { ...RUNTIME };
}

// ---------------------------------------------------------------------------
// chrome.* helpers
// ---------------------------------------------------------------------------

function clampInt(value, dflt, lo, hi) {
  const n = Number(value);
  if (!Number.isFinite(n)) return dflt;
  return Math.max(lo, Math.min(hi, Math.trunc(n)));
}

function toOpError(err) {
  if (err instanceof OpError) return err;
  const mapped = mapChromeError(err);
  return new OpError(mapped.code, mapped.message);
}

function badRequest(message) {
  return new OpError('bad_request', message);
}

function requireTabId(params) {
  const tabId = params && params.tab_id;
  if (!Number.isInteger(tabId) || tabId < 0) {
    throw badRequest('tab_id is required and must be an integer');
  }
  return tabId;
}

async function getTab(tabId) {
  try {
    return await chrome.tabs.get(tabId);
  } catch (err) {
    throw toOpError(err);
  }
}

function tabPayload(tab) {
  return {
    tab_id: tab.id,
    id: tab.id,
    windowId: tab.windowId,
    window_id: tab.windowId,
    url: tab.url || tab.pendingUrl || '',
    title: tab.title || '',
    active: !!tab.active,
    status: tab.status || '',
  };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function describeException(details) {
  const ex = (details && details.exception) || {};
  const text = ex.description || (details && details.text) || 'in-page script threw';
  return String(text).split('\n')[0].slice(0, 500);
}

function unwrapPageResult(result) {
  if (!result || typeof result !== 'object') {
    throw new OpError('internal', 'page script returned no result (the page may have navigated or the frame is gone)');
  }
  if (result.ok === false) {
    const error = result.error || {};
    throw new OpError(error.code || 'internal', error.message || 'page script failed');
  }
  return result;
}

/**
 * Execute one self-contained function in the page's main frame.
 * Uses chrome.scripting (ISOLATED world) and falls back to CDP
 * Runtime.evaluate when the page cannot be scripted programmatically
 * (some privileged/opaque-origin pages).
 */
async function runInPage(tabId, func, arg) {
  try {
    const frames = await chrome.scripting.executeScript({
      target: { tabId },
      func,
      args: [arg || {}],
    });
    const result = frames && frames[0] ? frames[0].result : undefined;
    if (result === undefined) return await runInPageViaDebugger(tabId, func, arg);
    return result;
  } catch (err) {
    const mapped = mapChromeError(err);
    if (mapped.code === 'access_denied') {
      return await runInPageViaDebugger(tabId, func, arg);
    }
    throw new OpError(mapped.code, mapped.message);
  }
}

async function runInPageViaDebugger(tabId, func, arg) {
  return withDebugger(tabId, async () => {
    const payload = JSON.stringify(arg || {});
    const source = `(${func.toString()})(${payload})`;
    const response = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
      expression: source,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (!response) throw new OpError('internal', 'debugger returned no result');
    if (response.exceptionDetails) {
      throw new OpError('internal', `in-page script failed: ${describeException(response.exceptionDetails)}`);
    }
    return response.result ? response.result.value : undefined;
  });
}

async function withDebugger(tabId, fn) {
  let attached = false;
  try {
    await chrome.debugger.attach({ tabId }, DEBUGGER_PROTOCOL_VERSION);
    attached = true;
  } catch (err) {
    const mapped = mapChromeError(err);
    const code = mapped.code === 'internal' ? 'access_denied' : mapped.code;
    throw new OpError(code, `could not attach the debugger: ${mapped.message}`);
  }
  try {
    return await fn();
  } finally {
    if (attached) {
      try {
        await chrome.debugger.detach({ tabId });
      } catch {
        /* the tab may be gone; nothing to clean up */
      }
    }
  }
}

async function debuggerRuntimeEvaluate(tabId, expression, awaitPromise) {
  return withDebugger(tabId, async () => {
    return chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
      expression,
      awaitPromise: !!awaitPromise,
      returnByValue: true,
      userGesture: true,
    });
  });
}

function boundEvalResult(remote) {
  const result = remote || {};
  let type = result.subtype || result.type || 'undefined';
  if (!Object.prototype.hasOwnProperty.call(result, 'value')) {
    const out = { value: null, type };
    if (typeof result.description === 'string') out.preview = result.description.slice(0, 500);
    return out;
  }
  const value = result.value;
  if (value === undefined) return { value: null, type: 'undefined' };
  let json;
  try {
    json = JSON.stringify(value);
  } catch {
    json = undefined;
  }
  if (json === undefined) return { value: null, type };
  if (json.length > MAX_EVAL_BYTES) {
    if (typeof value === 'string') {
      return { value: `${value.slice(0, 100000)}…[truncated]`, type, truncated: true };
    }
    return {
      value: { truncated: true, bytes: json.length, preview: json.slice(0, 4096) },
      type,
      truncated: true,
    };
  }
  return { value, type };
}

/** Poll a tab until it reports one of the wanted statuses. Returns true on success. */
async function waitForTabStatus(tabId, timeoutMs, wanted = ['complete']) {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  for (;;) {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (wanted.includes(tab.status) || tab.status === undefined) return true;
    } catch {
      return false;
    }
    if (Date.now() >= deadline) return false;
    await delay(100);
  }
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

async function opBrowserInfo() {
  const tabs = await chrome.tabs.query({});
  return {
    browser_id: RUNTIME.browserId,
    browser_name: RUNTIME.browserName,
    browser_version: RUNTIME.browserVersion,
    extension_version: RUNTIME.extensionVersion,
    tab_count: tabs.length,
  };
}

async function opTabList() {
  const tabs = await chrome.tabs.query({});
  return {
    tabs: tabs.map((tab) => ({
      tab_id: tab.id,
      id: tab.id,
      windowId: tab.windowId,
      window_id: tab.windowId,
      title: tab.title || '',
      url: tab.url || tab.pendingUrl || '',
      active: !!tab.active,
      status: tab.status || '',
    })),
  };
}

async function opTabOpen(params) {
  const url = typeof params.url === 'string' && params.url.trim() ? params.url.trim() : 'about:blank';
  const active = params.active !== false;
  let tab;
  try {
    tab = await chrome.tabs.create({ url, active });
  } catch (err) {
    throw toOpError(err);
  }
  if (params.wait_ms) {
    await waitForTabStatus(tab.id, clampInt(params.wait_ms, 10000, 0, 30000));
    tab = await chrome.tabs.get(tab.id).catch(() => tab);
  }
  return tabPayload(tab);
}

async function opTabClose(params) {
  const tabId = requireTabId(params);
  try {
    await chrome.tabs.remove(tabId);
  } catch (err) {
    const mapped = mapChromeError(err);
    if (mapped.code === 'tab_not_found') return { closed: true, existed: false };
    throw new OpError(mapped.code, mapped.message);
  }
  return { closed: true, existed: true };
}

async function opTabNavigate(params) {
  const tabId = requireTabId(params);
  const url = typeof params.url === 'string' ? params.url.trim() : '';
  if (!url) throw badRequest('url is required');
  const waitMs = clampInt(params.wait_ms, 15000, 0, 30000);
  try {
    await chrome.tabs.update(tabId, { url });
  } catch (err) {
    throw toOpError(err);
  }
  const completed = await waitForTabStatus(tabId, waitMs, ['complete']);
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  return {
    tab_id: tabId,
    url: (tab && tab.url) || url,
    status: (tab && tab.status) || (completed ? 'complete' : 'loading'),
    completed,
  };
}

async function opTabSnapshot(params) {
  const tabId = requireTabId(params);
  await getTab(tabId);
  const arg = {
    include_text: params.include_text !== false,
    max_chars: params.max_chars,
    max_elements: params.max_elements,
  };
  const result = unwrapPageResult(await runInPage(tabId, pageSnapshot, arg));
  const out = {
    tab_id: tabId,
    url: result.url || '',
    title: result.title || '',
    elements: Array.isArray(result.elements) ? result.elements : [],
    partial: !!result.partial,
  };
  if (arg.include_text && result.text !== undefined) out.text = result.text;
  return out;
}

async function opPageClick(params) {
  const tabId = requireTabId(params);
  await getTab(tabId);
  const arg = {
    ref: params.ref,
    selector: params.selector,
    x: params.x,
    y: params.y,
    button: params.button || 'left',
    click_count: params.click_count || 1,
  };
  const result = unwrapPageResult(await runInPage(tabId, pageClick, arg));
  return { clicked: result.clicked !== false, url_after: result.url_after };
}

async function opPageType(params) {
  const tabId = requireTabId(params);
  await getTab(tabId);
  const arg = {
    ref: params.ref,
    selector: params.selector,
    text: params.text == null ? '' : String(params.text),
    clear: params.clear === true,
    submit: params.submit === true,
  };
  const result = unwrapPageResult(await runInPage(tabId, pageType, arg));
  return { typed: result.typed || 0, submitted: !!result.submitted };
}

async function opPageKey(params) {
  const tabId = requireTabId(params);
  await getTab(tabId);
  const arg = {
    key: params.key,
    modifiers: Array.isArray(params.modifiers) ? params.modifiers : [],
  };
  const result = unwrapPageResult(await runInPage(tabId, pageKey, arg));
  return { dispatched: result.dispatched !== false, key: result.key };
}

async function opPageEval(params) {
  const tabId = requireTabId(params);
  const expression = typeof params.expression === 'string' ? params.expression : '';
  if (!expression.trim()) throw badRequest('expression is required');
  await getTab(tabId);
  const response = await debuggerRuntimeEvaluate(tabId, expression, params.await_promise === true);
  if (!response) throw new OpError('internal', 'debugger returned no result');
  if (response.exceptionDetails) {
    throw new OpError('internal', `page.eval failed: ${describeException(response.exceptionDetails)}`);
  }
  return boundEvalResult(response.result);
}

async function opTabScreenshot(params) {
  const tabId = requireTabId(params);
  const tab = await getTab(tabId);
  const format = params.format === 'jpeg' ? 'jpeg' : 'png';
  const quality = format === 'jpeg' ? clampInt(params.quality, 90, 1, 100) : undefined;
  // captureVisibleTab captures the active tab of a window, so make sure the
  // requested tab is the active one before capturing.
  try {
    await chrome.tabs.update(tabId, { active: true });
  } catch {
    /* tab may be closing; the capture call will report the real error */
  }
  await delay(80);
  let dataUrl;
  try {
    dataUrl = await chrome.tabs.captureVisibleTab(
      tab.windowId,
      format === 'jpeg' ? { format, quality } : { format },
    );
  } catch (err) {
    throw toOpError(err);
  }
  const shot = screenshotFromDataUrl(dataUrl);
  if (!shot) throw new OpError('internal', 'failed to decode the screenshot data URL');
  return {
    tab_id: tabId,
    data_b64: shot.data_b64,
    media_type: shot.media_type,
    width: shot.width,
    height: shot.height,
  };
}

async function opTabWait(params) {
  const tabId = requireTabId(params);
  await getTab(tabId);
  const arg = {
    for: params.for || 'load',
    selector: params.selector,
    text: params.text,
    url_pattern: params.url_pattern,
    timeout_ms: params.timeout_ms,
  };
  const result = unwrapPageResult(await runInPage(tabId, pageWait, arg));
  return { satisfied: !!result.satisfied, elapsed_ms: result.elapsed_ms || 0 };
}

const OPS = {
  'browser.info': opBrowserInfo,
  'tab.list': opTabList,
  'tab.open': opTabOpen,
  'tab.close': opTabClose,
  'tab.navigate': opTabNavigate,
  'tab.snapshot': opTabSnapshot,
  'page.click': opPageClick,
  'page.type': opPageType,
  'page.key': opPageKey,
  'page.eval': opPageEval,
  'tab.screenshot': opTabScreenshot,
  'tab.wait': opTabWait,
};

export const OP_NAMES = Object.keys(OPS);

/** Execute one bridge op. Always resolves to a JSON-safe result or throws OpError. */
export async function executeOp(op, params) {
  const handler = OPS[op];
  if (!handler) throw new OpError('unknown_op', `unknown op: ${op}`);
  return handler(params && typeof params === 'object' ? params : {});
}

/** Exposed for tests: pure-ish helpers that do not need a browser. */
export const _test = { boundEvalResult, clampInt, valueType };
