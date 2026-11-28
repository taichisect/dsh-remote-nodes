/**
 * Node-app compatibility matrix.
 *
 * The Host supports a node by feature, not by "latest version only": the base
 * shell works on every node that speaks protocol v1, while newer features have
 * explicit minimum node app versions. A node that predates a feature stays
 * connected with the features it does support; the Host shows the gap.
 *
 * @module host-plugin/lib/compat
 */

/** Whether a value is a plain JSON object. */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Features this Host can use when the node also reports them. */
export const HOST_FEATURES = Object.freeze([
  'terminal.profiles.v1',
  'terminal.sidebar.v1',
])

/** Minimum node app version per feature. */
export const NODE_FEATURE_MIN_APP = Object.freeze({
  'terminal.profiles.v1': '1.2.0',
  'terminal.sidebar.v1': '1.3.0',
})

/** Oldest node app this Host still serves at all. */
export const MIN_NODE_APP = '1.0.0'

/** Parse `DshRemoteNode/1.2.3` or a bare `1.2.3`. */
export function parseAppVersion(app) {
  if (typeof app !== 'string') return null
  const match = /^(?:DshRemoteNode\/)?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(app.trim())
  if (match === null) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    version: `${Number(match[1])}.${Number(match[2])}.${Number(match[3])}`,
  }
}

/** Compare two parsed versions. */
export function compareVersions(left, right) {
  if (left.major !== right.major) return left.major - right.major
  if (left.minor !== right.minor) return left.minor - right.minor
  return left.patch - right.patch
}

/** Whether a node version satisfies `minimum` (a dotted string). */
export function versionAtLeast(version, minimum) {
  const parsed = typeof version === 'string' ? parseAppVersion(version) : version
  const floor = typeof minimum === 'string' ? parseAppVersion(minimum) : minimum
  if (parsed === null || floor === null) return false
  return compareVersions(parsed, floor) >= 0
}

/**
 * Compatibility summary for one node row.
 *
 * @param {object} node - registry/live node row with `app_version` and `features`
 * @returns {{
 *   app_version: string | null, app_name: string, supported: boolean,
 *   features: string[], supported_features: string[],
 *   unsupported_features: Array<{feature: string, min_app: string, reason: string}>,
 *   min_app: string
 * }}
 */
export function nodeCompatibility(node) {
  const app = isPlainObject(node) ? node.app_version : null
  const parsed = parseAppVersion(app)
  const reported = Array.isArray(node?.features) ? node.features : []
  const supportedFeatures = []
  const unsupported = []

  for (const [feature, minApp] of Object.entries(NODE_FEATURE_MIN_APP)) {
    if (!HOST_FEATURES.includes(feature)) {
      unsupported.push({ feature, min_app: minApp, reason: 'host_feature_unavailable' })
      continue
    }
    if (parsed === null || compareVersions(parsed, parseAppVersion(MIN_NODE_APP)) < 0) {
      unsupported.push({ feature, min_app: minApp, reason: 'node_version_unknown_or_too_old' })
      continue
    }
    if (compareVersions(parsed, parseAppVersion(minApp)) < 0) {
      unsupported.push({ feature, min_app: minApp, reason: 'node_too_old' })
      continue
    }
    if (!reported.includes(feature)) {
      unsupported.push({ feature, min_app: minApp, reason: 'feature_not_reported' })
      continue
    }
    supportedFeatures.push(feature)
  }

  const supported = parsed !== null && compareVersions(parsed, parseAppVersion(MIN_NODE_APP)) >= 0
  return {
    app_version: parsed?.version ?? null,
    app_name: typeof app === 'string' && app.startsWith('DshRemoteNode/') ? 'DshRemoteNode' : '',
    supported,
    features: [...reported],
    supported_features: supportedFeatures,
    unsupported_features: unsupported,
    min_app: MIN_NODE_APP,
  }
}
