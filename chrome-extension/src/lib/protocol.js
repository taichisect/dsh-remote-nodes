// Wire protocol v1 helpers for the node <-> extension bridge (docs/protocol.md §7).
// Pure functions; no chrome.* access so they can be unit-tested under node:test.

export const PROTOCOL_VERSION = 1;

export const MAX_FRAME_BYTES = 1024 * 1024;
export const HEARTBEAT_INTERVAL_MS = 20000;
export const DEAD_AFTER_MS = 60000;
export const COMMAND_TIMEOUT_MS = 30000;
export const REGISTER_TIMEOUT_MS = 10000;

/** Envelope base shared by every frame we send. */
export function envelope(type) {
  return { v: PROTOCOL_VERSION, type };
}

/**
 * Parse an incoming text frame.
 * Returns { ok:true, msg } | { ok:false, reason }.
 * Unknown types are still returned (callers ignore them for forward compatibility),
 * but malformed JSON / envelopes are rejected.
 */
export function parseFrame(raw) {
  if (typeof raw !== 'string') return { ok: false, reason: 'not_text' };
  if (raw.length > MAX_FRAME_BYTES) return { ok: false, reason: 'too_large' };
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    return { ok: false, reason: 'bad_json' };
  }
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    return { ok: false, reason: 'bad_envelope' };
  }
  if (typeof msg.v !== 'number') return { ok: false, reason: 'bad_version' };
  if (msg.v !== PROTOCOL_VERSION) return { ok: false, reason: 'unsupported_version', version: msg.v };
  if (typeof msg.type !== 'string' || !msg.type) return { ok: false, reason: 'bad_type' };
  return { ok: true, msg };
}

/** First frame sent by the extension after the WebSocket opens. */
export function makeRegisterFrame({ browserId, browserName, browserVersion, extensionVersion, tabs }) {
  return {
    ...envelope('register'),
    browser_id: browserId,
    browser_name: browserName,
    browser_version: browserVersion,
    extension_version: extensionVersion,
    tabs: (Array.isArray(tabs) ? tabs : []).map((tab) => ({
      tab_id: tab.tab_id,
      title: typeof tab.title === 'string' ? tab.title : '',
      url: typeof tab.url === 'string' ? tab.url : '',
    })),
  };
}

/** Validate a node -> extension command frame. */
export function validateCommand(msg) {
  if (!msg || msg.type !== 'command') {
    return { ok: false, error: { code: 'bad_request', message: 'not a command frame' } };
  }
  if (typeof msg.command_id !== 'string' || !msg.command_id.trim()) {
    return { ok: false, error: { code: 'bad_request', message: 'command_id is required' } };
  }
  if (typeof msg.op !== 'string' || !msg.op.trim()) {
    return {
      ok: false,
      commandId: msg.command_id,
      error: { code: 'bad_request', message: 'op is required' },
    };
  }
  if (msg.params !== undefined && (msg.params === null || typeof msg.params !== 'object' || Array.isArray(msg.params))) {
    return {
      ok: false,
      commandId: msg.command_id,
      error: { code: 'bad_request', message: 'params must be an object' },
    };
  }
  return {
    ok: true,
    command: { command_id: msg.command_id, op: msg.op.trim(), params: msg.params || {} },
  };
}

export function makeCommandResult(commandId, ok, payload) {
  const frame = { ...envelope('command_result'), command_id: commandId, ok: !!ok };
  if (ok) frame.result = payload === undefined ? {} : payload;
  else frame.error = normalizeError(payload);
  return frame;
}

export function makePing(nonce) {
  return { ...envelope('ping'), nonce: String(nonce) };
}

export function makePong(nonce) {
  return { ...envelope('pong'), nonce: String(nonce) };
}

export function makeBrowserEvent(event, payload = {}) {
  return { ...envelope('browser_event'), event, ts_ms: Date.now(), ...payload };
}

/** Diagnostic frame used only in test mode; real nodes ignore unknown types. */
export function makeLogFrame(level, message, data) {
  const frame = { ...envelope('log'), level, message: String(message), ts_ms: Date.now() };
  if (data !== undefined) frame.data = data;
  return frame;
}

export function normalizeError(err) {
  if (!err) return { code: 'internal', message: 'unknown error' };
  if (typeof err === 'string') return { code: 'internal', message: err };
  const message = typeof err.message === 'string' && err.message ? err.message : 'unknown error';
  return { code: typeof err.code === 'string' && err.code ? err.code : 'internal', message };
}

/**
 * Map a chrome.* API rejection/`lastError` onto a docs/protocol.md §4.6 error code.
 * Kept deliberately small: unknown errors become `internal`.
 */
export function mapChromeError(err) {
  const raw = typeof err === 'string' ? err : err && typeof err.message === 'string' ? err.message : String(err ?? '');
  const message = raw.replace(/^Error:\s*/i, '').trim() || 'chrome API call failed';
  const text = message.toLowerCase();
  if (text.includes('no tab with id') || text.includes('invalid tab id') || text.includes('no window with id')) {
    return { code: 'tab_not_found', message };
  }
  if (text.includes('no attached target') || text.includes('another debugger') || text.includes('devtools')) {
    return { code: 'access_denied', message };
  }
  if (
    text.includes('cannot access') ||
    text.includes('cannot be scripted') ||
    text.includes('extensions gallery') ||
    text.includes('missing host permission') ||
    text.includes('cannot access contents of') ||
    text.includes('cannot attach')
  ) {
    return { code: 'access_denied', message };
  }
  if (text.includes('no current window') || text.includes('cannot capture') || text.includes('active tab')) {
    return { code: 'browser_unavailable', message };
  }
  if (text.includes('was not found') || text.includes('no such')) {
    return { code: 'not_found', message };
  }
  if (text.includes('timeout') || text.includes('timed out')) {
    return { code: 'timeout', message };
  }
  return { code: 'internal', message };
}

/** Type label for a JSON-safe evaluated value. */
export function valueType(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}
