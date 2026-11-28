/**
 * Remote terminal profile descriptors.
 *
 * A node reports one active terminal profile plus the profiles it can open.
 * `type` is the dialect key the Host uses for model guidance; `variant` and
 * `version` refine it. The Host never guesses a dialect from the OS alone.
 *
 * @module host-plugin/lib/terminal
 */

/** Dialects this Host can guide. MSYS2 is reserved for a later release. */
export const TERMINAL_TYPES = Object.freeze(['cmd', 'powershell'])

const TERMINAL_TYPE_SET = new Set(TERMINAL_TYPES)
const PROFILE_ID_MAX = 80
const LABEL_MAX = 80
const VERSION_MAX = 80
const VARIANT_MAX = 40
const DEGRADED_MAX = 128
const MAX_PROFILES = 8
const MAX_FEATURES = 16
const FEATURE_MAX = 64

/** Whether a value is a plain JSON object. */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Coerce to a bounded string. */
function text(value, maxLength) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  return trimmed.length > maxLength ? trimmed.slice(0, maxLength) : trimmed
}

/** Remove control characters from a display string. */
function display(value, maxLength) {
  // eslint-disable-next-line no-control-regex
  return text(value, maxLength).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()
}

/** Whether the Host has a dialect guide for this terminal type. */
export function isSupportedTerminalType(type) {
  return typeof type === 'string' && TERMINAL_TYPE_SET.has(type)
}

/** Default label for a dialect when the node omits one. */
export function defaultTerminalLabel(type) {
  if (type === 'cmd') return 'Command Prompt'
  if (type === 'powershell') return 'Windows PowerShell'
  return type || 'Terminal'
}

/**
 * Normalize one node-reported terminal descriptor.
 *
 * Unknown `type` values are preserved so the Host can show a clear
 * "unsupported terminal" error instead of silently treating them as cmd.
 *
 * @param {unknown} value
 * @returns {null | {
 *   profile_id: string, type: string, variant: string, label: string,
 *   version: string | null, degraded: string | null, assumed: boolean
 * }}
 */
export function normalizeTerminal(value) {
  if (!isPlainObject(value)) return null
  const type = text(value.type, 40).toLowerCase()
  if (type.length === 0) return null
  const variant = text(value.variant, VARIANT_MAX).toLowerCase() || type
  const profileId = text(value.profile_id, PROFILE_ID_MAX) || type
  const version = text(value.version, VERSION_MAX) || null
  return {
    profile_id: profileId,
    type,
    variant,
    label: display(value.label, LABEL_MAX) || defaultTerminalLabel(type),
    version,
    degraded: type === 'cmd' ? text(value.degraded, DEGRADED_MAX) || null : text(value.degraded, DEGRADED_MAX) || null,
    assumed: value.assumed === true,
  }
}

/** Normalize the optional list of profiles a node can open. */
export function normalizeTerminalList(value) {
  if (!Array.isArray(value)) return []
  const result = []
  for (const entry of value.slice(0, MAX_PROFILES)) {
    const terminal = normalizeTerminal(entry)
    if (terminal !== null) result.push(terminal)
  }
  return result
}

/** Normalize a node or Host feature list. */
export function normalizeFeatures(value) {
  if (!Array.isArray(value)) return []
  const result = []
  for (const entry of value.slice(0, MAX_FEATURES)) {
    if (typeof entry !== 'string') continue
    const feature = entry.trim().toLowerCase()
    if (feature.length > 0 && feature.length <= FEATURE_MAX && !result.includes(feature)) {
      result.push(feature)
    }
  }
  return result
}

/** The fallback descriptor for a node that predates terminal reporting. */
export function legacyTerminal() {
  return {
    profile_id: 'cmd',
    type: 'cmd',
    variant: 'cmd',
    label: 'Command Prompt (legacy node)',
    version: null,
    degraded: 'legacy_node',
    assumed: true,
  }
}

/** Short model/UI description of one descriptor. */
export function describeTerminal(terminal) {
  if (isPlainObject(terminal) !== true) return 'unknown'
  const type = typeof terminal.type === 'string' ? terminal.type : 'unknown'
  if (!isSupportedTerminalType(type)) return `${type} (unsupported)`
  const version = typeof terminal.version === 'string' && terminal.version.length > 0
    ? ` ${terminal.version}`
    : ''
  if (terminal.degraded === 'legacy_node') return 'cmd (legacy node, assumed)'
  if (typeof terminal.degraded === 'string' && terminal.degraded.length > 0) {
    return `${type}${version} (fallback: ${terminal.degraded})`
  }
  return `${type}${version}`
}
