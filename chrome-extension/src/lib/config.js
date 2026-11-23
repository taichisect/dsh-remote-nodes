// Bridge configuration helpers. Pure functions only (unit-testable with node:test).
//
// Configuration resolution order (agreed integration contract):
//   1. chrome.storage.local (`bridge` object saved from the options page, attach mode)
//   2. `bridge-config.json` at the extension root (node-managed browser copy, tests)
//   3. built-in defaults 127.0.0.1:47831 with an empty token
//
// `bridge-config.json` shape: { "host": "127.0.0.1", "port": 47831, "token": "..." }
// Test copies may add "test_mode": true to enable extra diagnostic frames.

export const CONFIG_FILE_NAME = 'bridge-config.json';
export const DEFAULT_BRIDGE = Object.freeze({ host: '127.0.0.1', port: 47831, token: '' });
export const MIN_PORT = 1;
export const MAX_PORT = 65535;

/** Coerce a raw port value; returns null when it is not a usable port. */
export function normalizePort(value) {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value.trim()) : value;
  if (typeof n !== 'number' || !Number.isFinite(n)) return null;
  const port = Math.trunc(n);
  if (port < MIN_PORT || port > MAX_PORT) return null;
  return port;
}

/** Normalize a bridge config object; returns null for non-objects. Never throws. */
export function normalizeBridge(raw, defaults = DEFAULT_BRIDGE) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const host = typeof raw.host === 'string' && raw.host.trim() ? raw.host.trim() : defaults.host;
  const port = normalizePort(raw.port) ?? defaults.port;
  const token = typeof raw.token === 'string' ? raw.token.trim() : defaults.token;
  return { host, port, token };
}

/** True when a stored/local config object should win over the node-provided file. */
export function isUsableStoredBridge(raw) {
  return !!raw && typeof raw === 'object' && !Array.isArray(raw);
}

/**
 * Pick the effective bridge config and remember where it came from.
 * `stored` is chrome.storage.local's `bridge` value (or null),
 * `file` is parsed bridge-config.json (or null).
 */
export function resolveBridgeConfig(stored, file) {
  if (isUsableStoredBridge(stored)) {
    return { config: normalizeBridge(stored), source: 'storage', fileTestMode: false };
  }
  if (file && typeof file === 'object' && !Array.isArray(file)) {
    return {
      config: normalizeBridge(file),
      source: 'config-file',
      fileTestMode: file.test_mode === true,
    };
  }
  return { config: { ...DEFAULT_BRIDGE }, source: 'defaults', fileTestMode: false };
}

/** Validate the user-editable options form values. Returns {ok, config|errors}. */
export function validateOptionsInput(input) {
  const errors = [];
  const host = typeof input?.host === 'string' ? input.host.trim() : '';
  if (!host) errors.push('host is required');
  else if (/\s/.test(host)) errors.push('host must not contain spaces');
  const port = normalizePort(input?.port);
  if (port === null) errors.push('port must be an integer between 1 and 65535');
  const token = typeof input?.token === 'string' ? input.token.trim() : '';
  if (!token) errors.push('token is required');
  else if (/\s/.test(token)) errors.push('token must not contain spaces (paste it exactly as copied)');
  if (errors.length) return { ok: false, errors };
  return { ok: true, config: { host, port, token } };
}

/** Build the bridge WebSocket URL. The token is always URL-encoded. */
export function bridgeUrl(config) {
  const cfg = normalizeBridge(config);
  const host = cfg.host.includes(':') && !cfg.host.startsWith('[') ? `[${cfg.host}]` : cfg.host;
  return `ws://${host}:${cfg.port}/extension?token=${encodeURIComponent(cfg.token)}`;
}

/** Mask the token for status displays / logs. */
export function redactBridgeUrl(url) {
  return String(url || '').replace(/([?&]token=)[^&]*/i, '$1***');
}

/** True when two configs would connect to the same bridge with the same secret. */
export function sameBridgeConfig(a, b) {
  if (!a || !b) return false;
  return a.host === b.host && a.port === b.port && a.token === b.token;
}
