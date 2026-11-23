// Node <-> extension bridge WebSocket client (docs/protocol.md §7).
//
// Responsibilities:
//  - connect to ws://<host>:<port>/extension?token=... (host/port/token from config)
//  - reconnect forever with exponential backoff 1 s -> 30 s
//  - heartbeat ping every 20 s, dead after 60 s of silence
//  - register / register_ok handshake (register is always the first frame)
//  - command routing with per-tab sequential queues and a hard 30 s reply timeout
//  - browser_event notifications and (test mode only) diagnostic log frames

import { Backoff } from './backoff.js';
import { bridgeUrl, redactBridgeUrl, sameBridgeConfig } from './config.js';
import {
  COMMAND_TIMEOUT_MS,
  DEAD_AFTER_MS,
  HEARTBEAT_INTERVAL_MS,
  REGISTER_TIMEOUT_MS,
  makeBrowserEvent,
  makeCommandResult,
  makeLogFrame,
  makePing,
  makePong,
  makeRegisterFrame,
  normalizeError,
  parseFrame,
  validateCommand,
} from './protocol.js';

export const STATE = Object.freeze({
  UNCONFIGURED: 'unconfigured',
  CONNECTING: 'connecting',
  CONNECTED: 'connected',
  REGISTERED: 'registered',
  RECONNECTING: 'reconnecting',
  DISCONNECTED: 'disconnected',
  STOPPED: 'stopped',
});

const WS_OPEN = 1;

export class BridgeClient {
  constructor(options = {}) {
    // Dependency injection points (also used by unit tests).
    this.getRegisterPayload = options.getRegisterPayload || (async () => ({}));
    this.commandHandler = options.commandHandler || (async (op) => {
      const err = new Error(`unknown op: ${op}`);
      err.code = 'unknown_op';
      throw err;
    });
    this.createSocket = options.createSocket || ((url) => new WebSocket(url));
    this.onStatus = options.onStatus || (() => {});
    this.log = options.log || (() => {});
    this.now = options.now || (() => Date.now());
    this.setTimer = options.setTimer || ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimer || ((id) => clearTimeout(id));
    this.setIntervalFn = options.setIntervalFn || ((fn, ms) => setInterval(fn, ms));
    this.clearIntervalFn = options.clearIntervalFn || ((id) => clearInterval(id));

    this.socket = null;
    this.config = null;
    this.configSource = 'defaults';
    this.testMode = false;
    this.browserId = 'br_unknown';

    this.state = STATE.UNCONFIGURED;
    this.registered = false;
    this.heartbeatMs = HEARTBEAT_INTERVAL_MS;

    this.backoff = new Backoff();
    this.reconnectTimer = null;
    this.registerTimer = null;
    this.heartbeatTimer = null;
    this.nextRetryAt = 0;

    this.lastRxAt = 0;
    this.lastPingAt = 0;
    this.connectedAt = 0;
    this.registeredAt = 0;
    this.lastError = null;
    this.lastErrorAt = 0;

    // Per-tab command serialization queues: key -> promise tail.
    this.queues = new Map();
    this.inflight = 0;
    this.stopped = false;
  }

  // -------------------------------------------------------------------------
  // Configuration / lifecycle
  // -------------------------------------------------------------------------

  /** Apply a resolved bridge config; reconnects when the effective URL changes. */
  configure(config, { source = 'defaults', testMode = false } = {}) {
    const previous = this.config;
    this.config = config || null;
    this.configSource = source;
    this.testMode = !!testMode;
    if (!config || !config.token) {
      this.setError('bridge token is not configured');
      this.disconnect();
      this.state = STATE.UNCONFIGURED;
      this.notifyStatus();
      this.log('warn', 'bridge not configured (missing token); waiting for options');
      return;
    }
    if (previous && sameBridgeConfig(previous, config) && !this.stopped) {
      // Same endpoint: only refresh derived fields / reconnect if actually down.
      if (!this.socket && !this.reconnectTimer) this.connect();
      else this.notifyStatus();
      return;
    }
    this.disconnect();
    this.backoff.reset();
    this.connect();
  }

  setBrowserId(browserId) {
    this.browserId = browserId || 'br_unknown';
  }

  /** Stop reconnecting (used by nothing in production; handy for tests). */
  stop() {
    this.stopped = true;
    this.disconnect();
    this.state = STATE.STOPPED;
    this.notifyStatus();
  }

  /** User/UI-requested reconnect: drop the socket and connect immediately. */
  forceReconnect() {
    this.stopped = false;
    this.disconnect();
    this.backoff.reset();
    this.connect();
  }

  /** Wait until predicate() is true or timeout; resolves to {ok, elapsed_ms}. */
  waitUntil(predicate, timeoutMs) {
    const start = this.now();
    return new Promise((resolve) => {
      const tick = () => {
        if (predicate()) {
          resolve({ ok: true, elapsed_ms: this.now() - start });
          return;
        }
        if (this.now() - start >= timeoutMs) {
          resolve({ ok: false, elapsed_ms: this.now() - start });
          return;
        }
        this.setTimer(tick, 50);
      };
      tick();
    });
  }

  get status() {
    return this.statusSnapshot();
  }

  statusSnapshot() {
    return {
      state: this.state,
      registered: this.registered,
      browser_id: this.browserId,
      bridge_host: this.config ? this.config.host : '',
      bridge_port: this.config ? this.config.port : 0,
      bridge_url: this.config && this.config.token ? redactBridgeUrl(bridgeUrl(this.config)) : '',
      config_source: this.configSource,
      heartbeat_ms: this.heartbeatMs,
      reconnect_attempt: this.backoff.attempt,
      next_retry_at_ms: this.nextRetryAt,
      connected_at_ms: this.connectedAt,
      registered_at_ms: this.registeredAt,
      last_error: this.lastError,
      last_error_at_ms: this.lastErrorAt,
      inflight_commands: this.inflight,
      queued_tab_keys: this.queues.size,
      test_mode: this.testMode,
    };
  }

  // -------------------------------------------------------------------------
  // Connect / reconnect
  // -------------------------------------------------------------------------

  connect() {
    if (this.stopped) return;
    if (!this.config || !this.config.token) {
      this.state = STATE.UNCONFIGURED;
      this.notifyStatus();
      return;
    }
    if (this.socket) return;
    if (this.reconnectTimer) {
      this.clearTimer(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.state = this.backoff.attempt > 0 ? STATE.RECONNECTING : STATE.CONNECTING;
    this.setError(null);
    this.notifyStatus();

    const url = bridgeUrl(this.config);
    this.log('info', 'bridge connecting', { url: redactBridgeUrl(url), attempt: this.backoff.attempt + 1 });
    let socket;
    try {
      socket = this.createSocket(url);
    } catch (err) {
      this.setError(`cannot open WebSocket: ${String((err && err.message) || err)}`);
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;

    socket.onopen = () => {
      if (this.socket !== socket) return;
      this.lastRxAt = this.now();
      this.lastPingAt = this.now();
      this.state = STATE.CONNECTED;
      this.connectedAt = this.now();
      this.notifyStatus();
      this.log('info', 'bridge socket open, sending register');
      void this.sendRegister(socket);
    };
    socket.onmessage = (event) => {
      if (this.socket !== socket) return;
      this.handleMessage(event && typeof event.data === 'string' ? event.data : '');
    };
    socket.onclose = (event) => {
      if (this.socket !== socket) return;
      this.handleSocketClosed(event ? event.code : undefined, event ? event.reason : '');
    };
    socket.onerror = (event) => {
      if (this.socket !== socket) return;
      const message = (event && (event.message || (event.error && event.error.message))) || 'websocket error';
      this.setError(String(message));
      this.log('warn', 'bridge socket error', { message: String(message) });
    };
  }

  disconnect() {
    if (this.reconnectTimer) {
      this.clearTimer(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.nextRetryAt = 0;
    this.clearRegisterTimer();
    this.stopHeartbeat();
    this.registered = false;
    this.inflight = 0;
    this.queues.clear();
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      try {
        socket.close(1000, 'extension closing');
      } catch {
        /* ignore */
      }
    }
  }

  handleSocketClosed(code, reason) {
    this.registered = false;
    this.socket = null;
    this.clearRegisterTimer();
    this.stopHeartbeat();
    const detail = `bridge disconnected${code ? ` (code ${code}${reason ? `: ${reason}` : ''})` : ''}`;
    this.setError(detail);
    this.state = STATE.RECONNECTING;
    this.log('warn', 'bridge socket closed', { code, reason: String(reason || '') });
    this.scheduleReconnect();
  }

  scheduleReconnect() {
    if (this.stopped) return;
    if (this.reconnectTimer) return;
    if (!this.config || !this.config.token) {
      this.state = STATE.UNCONFIGURED;
      this.notifyStatus();
      return;
    }
    const delayMs = this.backoff.next();
    this.nextRetryAt = this.now() + delayMs;
    this.state = STATE.RECONNECTING;
    this.notifyStatus();
    this.log('info', 'bridge reconnect scheduled', { delay_ms: delayMs, attempt: this.backoff.attempt });
    this.reconnectTimer = this.setTimer(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delayMs);
  }

  // -------------------------------------------------------------------------
  // Registration
  // -------------------------------------------------------------------------

  async sendRegister(socket) {
    let payload = {};
    try {
      payload = (await this.getRegisterPayload()) || {};
    } catch (err) {
      this.log('warn', 'failed to build register payload', { message: String((err && err.message) || err) });
    }
    if (this.socket !== socket || !this.isOpen()) return;
    if (payload.browserId) this.setBrowserId(payload.browserId);
    const frame = makeRegisterFrame({
      browserId: payload.browserId || this.browserId,
      browserName: payload.browserName || 'Chrome',
      browserVersion: payload.browserVersion || '',
      extensionVersion: payload.extensionVersion || '1.0.0',
      tabs: payload.tabs || [],
    });
    this.sendFrame(frame);
    this.clearRegisterTimer();
    this.registerTimer = this.setTimer(() => {
      this.registerTimer = null;
      if (this.registered || this.socket !== socket) return;
      this.setError('register_ok not received within 10 s');
      this.log('warn', 'register handshake timed out');
      this.socket = null;
      try {
        socket.close(4000, 'register timeout');
      } catch {
        /* ignore */
      }
      this.handleSocketClosed(4000, 'register timeout');
    }, REGISTER_TIMEOUT_MS);
  }

  clearRegisterTimer() {
    if (this.registerTimer) {
      this.clearTimer(this.registerTimer);
      this.registerTimer = null;
    }
  }

  // -------------------------------------------------------------------------
  // Incoming frames
  // -------------------------------------------------------------------------

  handleMessage(text) {
    this.lastRxAt = this.now();
    const parsed = parseFrame(text);
    if (!parsed.ok) {
      this.log('warn', 'dropped invalid frame from bridge', { reason: parsed.reason });
      return;
    }
    const msg = parsed.msg;
    switch (msg.type) {
      case 'register_ok': {
        this.registered = true;
        this.backoff.reset();
        this.registeredAt = this.now();
        this.clearRegisterTimer();
        if (Number.isFinite(msg.heartbeat_ms)) {
          this.heartbeatMs = Math.max(5000, Math.min(60000, Math.trunc(msg.heartbeat_ms)));
        }
        this.state = STATE.REGISTERED;
        this.setError(null);
        this.startHeartbeat();
        this.notifyStatus();
        this.log('info', 'bridge registered', { heartbeat_ms: this.heartbeatMs });
        break;
      }
      case 'command': {
        this.dispatchCommand(msg);
        break;
      }
      case 'ping': {
        this.sendFrame(makePong(msg.nonce));
        break;
      }
      case 'pong': {
        break;
      }
      case 'register_error': {
        this.setError(`bridge rejected registration: ${msg.code || 'unknown'} ${msg.message || ''}`.trim());
        this.log('warn', 'bridge register rejected', { code: msg.code, message: msg.message });
        break;
      }
      default: {
        // Forward compatibility: ignore unknown message types.
        this.log('debug', 'ignored bridge frame type', { type: msg.type });
      }
    }
  }

  // -------------------------------------------------------------------------
  // Commands
  // -------------------------------------------------------------------------

  dispatchCommand(msg) {
    const validated = validateCommand(msg);
    if (!validated.ok) {
      const commandId = validated.commandId || (msg && typeof msg.command_id === 'string' ? msg.command_id : '');
      if (commandId) this.sendFrame(makeCommandResult(commandId, false, validated.error));
      this.log('warn', 'invalid command frame', { message: validated.error.message });
      return;
    }
    const { command_id: commandId, op, params } = validated.command;
    // Sequential per tab, concurrent across tabs (enumeration ops share a
    // "global" key so they stay ordered but never block tab work for long).
    const key = Number.isInteger(params.tab_id) ? `tab:${params.tab_id}` : 'global';
    const previous = this.queues.get(key) || Promise.resolve();
    const task = previous.catch(() => {}).then(() => this.runCommand(commandId, op, params));
    const tail = task.catch(() => {});
    this.queues.set(key, tail);
    tail.then(() => {
      if (this.queues.get(key) === tail) this.queues.delete(key);
    });
  }

  /** Execute one command and always reply exactly once (or time out with an error). */
  runCommand(commandId, op, params) {
    this.inflight += 1;
    return new Promise((resolve) => {
      let replied = false;
      let timer = null;
      const finish = () => {
        replied = true;
        if (timer) this.clearTimer(timer);
        this.inflight = Math.max(0, this.inflight - 1);
        resolve();
      };
      const reply = (ok, payload) => {
        if (replied) return;
        this.sendFrame(makeCommandResult(commandId, ok, payload));
        finish();
      };
      timer = this.setTimer(() => {
        if (replied) return;
        this.log('warn', 'command timed out', { command_id: commandId, op });
        reply(false, { code: 'timeout', message: `command ${op} timed out after ${COMMAND_TIMEOUT_MS} ms` });
      }, COMMAND_TIMEOUT_MS);
      Promise.resolve()
        .then(() => this.commandHandler(op, params || {}))
        .then(
          (result) => reply(true, result === undefined ? {} : result),
          (err) => reply(false, normalizeError(err)),
        );
    });
  }

  // -------------------------------------------------------------------------
  // Heartbeat
  // -------------------------------------------------------------------------

  startHeartbeat() {
    this.stopHeartbeat();
    const period = Math.max(5000, this.heartbeatMs);
    this.heartbeatTimer = this.setIntervalFn(() => this.heartbeatTick(), period);
  }

  stopHeartbeat() {
    if (this.heartbeatTimer) {
      this.clearIntervalFn(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  heartbeatTick() {
    if (!this.registered || !this.isOpen()) return;
    const now = this.now();
    if (now - this.lastRxAt >= DEAD_AFTER_MS) {
      this.setError(`bridge silent for ${Math.round((now - this.lastRxAt) / 1000)} s`);
      this.log('warn', 'bridge considered dead (no traffic for 60 s)');
      const socket = this.socket;
      this.socket = null;
      if (socket) {
        try {
          socket.close(4001, 'heartbeat timeout');
        } catch {
          /* ignore */
        }
      }
      this.handleSocketClosed(4001, 'heartbeat timeout');
      return;
    }
    if (now - this.lastPingAt >= this.heartbeatMs) {
      this.lastPingAt = now;
      this.sendFrame(makePing(now));
    }
  }

  // -------------------------------------------------------------------------
  // Outgoing helpers
  // -------------------------------------------------------------------------

  isOpen() {
    return !!this.socket && this.socket.readyState === WS_OPEN;
  }

  sendFrame(frame) {
    if (!this.isOpen()) return false;
    try {
      this.socket.send(JSON.stringify(frame));
      return true;
    } catch (err) {
      this.setError(`failed to send frame: ${String((err && err.message) || err)}`);
      return false;
    }
  }

  /** Send a browser_event frame (tab lifecycle notifications). */
  emitBrowserEvent(event, payload = {}) {
    if (!this.registered) return false;
    return this.sendFrame(makeBrowserEvent(event, { browser_id: this.browserId, ...payload }));
  }

  /** Diagnostic frame; only sent when the config came from a test bridge-config.json. */
  sendLog(level, message, data) {
    if (!this.testMode || !this.isOpen()) return false;
    return this.sendFrame(makeLogFrame(level, message, data));
  }

  // -------------------------------------------------------------------------
  // Misc
  // -------------------------------------------------------------------------

  setError(message) {
    if (message === null) return;
    this.lastError = String(message);
    this.lastErrorAt = this.now();
  }

  notifyStatus() {
    try {
      this.onStatus(this.statusSnapshot());
    } catch (err) {
      this.log('warn', 'status callback failed', { message: String((err && err.message) || err) });
    }
  }
}
