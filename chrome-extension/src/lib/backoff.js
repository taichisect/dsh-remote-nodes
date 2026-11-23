// Reconnect/backoff scheduling helpers (pure, unit-tested).
//
// The bridge reconnect loop uses exponential backoff from 1 s up to a 30 s cap,
// with no jitter (deterministic sequence 1s, 2s, 4s, 8s, 16s, 30s, 30s, ...).
// The attempt counter resets after a successful registration with the node.

export const MIN_BACKOFF_MS = 1000;
export const MAX_BACKOFF_MS = 30000;

/** Delay before reconnect attempt number `attempt` (1-based). */
export function backoffDelay(attempt, { min = MIN_BACKOFF_MS, max = MAX_BACKOFF_MS } = {}) {
  const n = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 1;
  const raw = min * 2 ** (n - 1);
  if (!Number.isFinite(raw) || raw > max) return max;
  return Math.max(min, raw);
}

/** Full deterministic backoff ladder, used by tests and documentation. */
export function backoffSequence(count, opts) {
  const out = [];
  for (let i = 1; i <= count; i += 1) out.push(backoffDelay(i, opts));
  return out;
}

/** Small state holder around the attempt counter. */
export class Backoff {
  constructor(options = {}) {
    this.options = options;
    this.attempt = 0;
  }

  reset() {
    this.attempt = 0;
  }

  /** Increment the failure counter and return the delay before the next try. */
  next() {
    this.attempt += 1;
    return backoffDelay(this.attempt, this.options);
  }

  get nextAttempt() {
    return this.attempt + 1;
  }
}
